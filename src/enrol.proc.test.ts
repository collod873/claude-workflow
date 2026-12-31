import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LABELS, OWNER } from "./spelled.ts";
import { bare, DEPLOY, ENROLLED as REPO, enrolling, caller, ENROLLED_REVIEW, OFFER } from "./enrol.part.ts";
import { key } from "./scenarios.ts";

const CALLER = caller();

const ENROL_USAGE = `enrol: usage: enrol <owner/repo> [--caller | --release]\nenrol: with no step from Collin: CORE_APP_PRIVATE_KEY comes from ${process.env.HOME ?? ""}/.config/claude-workflow/core-app.pem when unset; for CLAUDE_CODE_OAUTH_TOKEN, gh workflow run enrol.yml -R ${OWNER}/claude-workflow -f repo=<owner/repo> sets it from the secret this repo holds, then run enrol here for the rest\n`;

describe("bin/enrol leaves a repo with everything Lumaria was given by hand (#1152)", () => {
  it("writes the caller file, reaches it with the App, sets every secret, label and auto-merge, and holds main for check alone, since the reviewer lands what it reviews (ADR-0012)", () => {
    const { run, held } = enrolling(bare());

    const result = run();

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const after = held();
    expect(after.reached).toContain(REPO);
    expect(after.variables).toEqual(["CORE_APP_CLIENT_ID"]);
    expect(after.secrets.sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_2", "CORE_APP_PRIVATE_KEY"]);
    expect(after.dependabot).toEqual(["CORE_APP_PRIVATE_KEY"]);
    expect(after.labels).toEqual(expect.arrayContaining(["bug", "ticket", "spec", "note", "research", "building", "checking", "waiting", "stuck"]));
    expect(after.labels).not.toContain("try-");
    expect(after.allow_auto_merge).toBe(true);
    expect(after.rules.map(({ type }) => type)).toEqual(expect.arrayContaining(["pull_request", "required_status_checks"]));
    expect(JSON.stringify(after.rules)).toContain('"context":"check"');
    expect(JSON.stringify(after.rules)).not.toContain(ENROLLED_REVIEW);
    expect(result.stdout).toBe(`enrol: ${REPO} enrolled, 10 settings set\n${OFFER}`);
  });

  it("writes .github/caller.yml as it stands, since it hears no CI run (#1447)", () => {
    const { run, held } = enrolling(bare());

    run();

    expect(held().files[".github/workflows/machine.yml"]).toBe(CALLER);
  });

  it("commits the caller file and titles its PR as a conventional commit, which a commitlinted repo like Lumaria checks (#1251)", () => {
    for (const held of [bare(), bare({ rules: [{ type: "pull_request" }] })]) {
      const { run, held: after } = enrolling(held);

      run();

      const said = after().writes.flatMap((args) => args.flatMap((arg, at) => (args[at - 1] === "--title" ? [arg] : args[at - 1] === "-f" && arg.startsWith("message=") ? [arg.slice("message=".length)] : [])));
      expect(said.length).toBeGreaterThan(0);
      for (const message of said) expect(message).toMatch(/^ci: [a-z]/);
    }
  });

  it("sets each secret from the value in its own environment variable", () => {
    const { run, held } = enrolling(bare());

    run();

    expect(held().writes.filter((args) => args[0] === "secret").map((args) => `${args[2]} ${args.includes("dependabot") ? "dependabot " : ""}${args.at(-1)}`).sort()).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN value sk-token",
      "CLAUDE_CODE_OAUTH_TOKEN_2 value sk-token-2",
      `CORE_APP_PRIVATE_KEY dependabot value ${key()}`,
      `CORE_APP_PRIVATE_KEY value ${key()}`,
    ]);
  });

  it("changes nothing on a repo it already enrolled, and says so", () => {
    const { run, held } = enrolling(bare());
    run();
    const before = held().writes.length;

    const again = run();

    expect(again).toEqual({ status: 0, stdout: `enrol: ${REPO} was already enrolled, nothing changed\n${OFFER}`, stderr: "" });
    expect(held().writes).toHaveLength(before);
  });

  it("edits a machine label whose description or colour drifted from bin/spelled labels, leaving the owner's labels alone (#1665)", () => {
    const enrolled = enrolling(bare());
    enrolled.run();
    const drifted = { ...enrolled.held(), labels: [...enrolled.held().labels, "help wanted"], looks: { ...enrolled.held().looks, checking: { color: "1D76DB", description: "Reviewers read a green ticket" }, "help wanted": { color: "008672", description: "Extra attention" } } };
    const { run, held } = enrolling(drifted);
    const before = held().writes.length;

    const result = run();

    expect(result.stderr).toBe("");
    expect(held().writes.slice(before).map((args) => args.slice(0, 3).join(" "))).toEqual(["label edit checking"]);
    const checking = LABELS.find(({ name }) => name === "checking");
    expect(held().looks.checking).toEqual({ color: checking?.colour, description: checking?.description });
    expect(held().looks["help wanted"]).toEqual({ color: "008672", description: "Extra attention" });
    expect(run().stdout).toBe(`enrol: ${REPO} was already enrolled, nothing changed\n${OFFER}`);
  });

  it("refuses and names what it could not set, setting the rest", () => {
    const { run, held } = enrolling(bare({ refused: { "allow_auto_merge=true": "gh: Must have admin rights to Repository. (HTTP 403)" } }), { CORE_APP_PRIVATE_KEY: key() });

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr.trimEnd().split("\n")).toEqual([
      `enrol: ${REPO} is not enrolled, 4 could not be set and 6 were:`,
      "- CLAUDE_CODE_OAUTH_TOKEN: no CLAUDE_CODE_OAUTH_TOKEN in the environment to set it from",
      "- CLAUDE_CODE_OAUTH_TOKEN_2: no CLAUDE_CODE_OAUTH_TOKEN_2 in the environment to set it from",
      "- auto-merge: gh: Must have admin rights to Repository. (HTTP 403)",
      "- the caller file, check-job rule and pre-push: auto-merge is off, so a PR for it would never merge on its own",
    ]);
    expect(held().labels).toContain("ticket");
    expect(held().dependabot).toEqual(["CORE_APP_PRIVATE_KEY"]);
  });

  it("shows four of its refusals and counts the rest when GitHub refuses every call", () => {
    const { run } = enrolling(bare({ refused: { "": "gh: Bad credentials (HTTP 401)" } }));

    const result = run();

    expect(result.status).toBe(1);
    const [headline, ...shown] = result.stderr.trimEnd().split("\n");
    expect(headline).toBe(`enrol: ${REPO} is not enrolled, 13 could not be set and 0 were:`);
    expect(shown).toHaveLength(5);
    for (const line of shown.slice(0, 4)) expect(line).toMatch(/^- .+: gh: Bad credentials \(HTTP 401\)$/);
    expect(shown[4]).toBe("- and 9 more");
  });

  it("refuses the caller file when no one workflow runs a check job on pull requests, naming them", () => {
    const { run, held } = enrolling(bare({ files: { ".github/workflows/deploy.yml": DEPLOY } }));

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("- the caller file, check-job rule and pre-push: no workflow in .github/workflows runs a `check` job on pull requests, so there is no CI to name");
    expect(held().files[".github/workflows/machine.yml"]).toBeUndefined();
    expect(held().rules).toEqual([]);
  });

  it("leaves the App's access alone where it reaches every repo", () => {
    const { run, writes } = enrolling(bare({ selection: "all" }));

    expect(run().status).toBe(0);
    expect(writes().filter((call) => call.includes("installations"))).toEqual([]);
  });

  it("reads the App's installation with a JWT no process list shows (#1862)", () => {
    const { run, signedAsApp } = enrolling(bare());

    expect(run().status).toBe(0);
    expect(signedAsApp().length).toBeGreaterThan(0);
    for (const { jwt, listed } of signedAsApp()) {
      expect(jwt).not.toBe("");
      expect(listed).toContain("--app-signed");
      expect(listed.includes(jwt)).toBe(false);
    }
  });

  it("names GitHub's own refusal when it does not take the App's signature", () => {
    const { run } = enrolling(bare({ appKey: generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).publicKey }));

    expect(run().stderr).toContain("- the App's access: gh: A JSON web token could not be decoded (HTTP 401)\n");
  });

  it("refuses anything but one owner/name", () => {
    const { run, writes } = enrolling(bare());

    expect(run("Next")).toEqual({ status: 2, stdout: "", stderr: ENROL_USAGE });
    expect(run(REPO, "--labels")).toEqual({ status: 2, stdout: "", stderr: ENROL_USAGE });
    expect(writes()).toEqual([]);
  });
});
