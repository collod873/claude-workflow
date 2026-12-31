import { describe, expect, it } from "vitest";
import { bare, ci, ENROLLED as REPO, enrolling, caller, ENROLLED_REVIEW, HELD_FOR_CHECK, OFFER, stale } from "./enrol.part.ts";
import { asRuled, RELEASE_RULED, releaseRefusals } from "./rulesets.ts";

const CALLER = caller();
const STALE = stale();

describe("bin/enrol keeps an enrolled repo current with the owner's own login (#1155)", () => {
  it("unpins check from GitHub Actions in the ruleset main already has, so the status a pre-push posts satisfies it, drops the retired review from it, and adds no second ruleset (#1344, ADR-0012)", () => {
    const pinned = [
      { type: "pull_request", ruleset_id: 7 },
      { type: "required_status_checks", ruleset_id: 7, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "check", integration_id: 15368 }, { context: ENROLLED_REVIEW, integration_id: 15368 }] } },
    ];
    const { run, held } = enrolling(bare({ rules: pinned, allow_auto_merge: true, files: { ".github/workflows/ci.yml": ci().replace("name: Gate", "name: CI"), ".github/workflows/machine.yml": CALLER } }));

    const result = run();

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const after = held();
    expect(JSON.stringify(after.rules)).not.toContain("integration_id");
    expect(JSON.stringify(after.rules)).not.toContain(ENROLLED_REVIEW);
    expect(after.rules.filter(({ type }) => type === "required_status_checks")).toHaveLength(1);
    expect(new Set(after.writes.filter((args) => args.includes("ruleset")).map((args) => args.slice(0, 4).join(" ")))).toEqual(new Set([`api -X PUT repos/${REPO}/rulesets/7`]));
  });

  it("adds the PR-only rules to the ruleset main already holds for check, so the caller file then goes through a PR and not a refused write to main (workout-tracker, 2026-10-20)", () => {
    const checkOnly = [{ type: "required_status_checks", ruleset_id: 7, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "check", integration_id: 15368 }] } }];
    const { run, held } = enrolling(bare({ rules: checkOnly, allow_auto_merge: true, files: { ".github/workflows/ci.yml": ci().replace("name: Gate", "name: CI"), ".github/workflows/machine.yml": STALE } }));

    run();

    const after = held();
    expect(after.rules.filter(({ ruleset_id }) => ruleset_id === 7).map(({ type }) => type).sort()).toEqual(["deletion", "non_fast_forward", "pull_request", "required_status_checks"]);
    expect(JSON.stringify(after.rules)).not.toContain("integration_id");
    expect(after.files[".github/workflows/machine.yml"]).toBe(CALLER);
    expect(after.writes.find((args) => args[0] === "pr" && args[1] === "merge")).toEqual(expect.arrayContaining(["--auto"]));
  });

  it("brings a stale caller file up to date through a PR that merges on its own once check passes, where main takes changes only through a PR", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, files: { ".github/workflows/ci.yml": ci().replace("name: Gate", "name: CI"), ".github/workflows/machine.yml": STALE } }));

    const result = run();

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(held().files[".github/workflows/machine.yml"]).toBe(CALLER);
    const merged = held().writes.find((args) => args[0] === "pr" && args[1] === "merge") ?? [];
    expect(merged).toEqual(expect.arrayContaining(["--auto"]));
  });

  it("brings only the caller file current under --caller, as the machine's own token can from a push to its main, leaving the owner's secrets, labels and rules alone (#1297)", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, files: { ".github/workflows/ci.yml": ci().replace("name: Gate", "name: CI"), ".github/workflows/machine.yml": STALE } }), {});

    const result = run(REPO, "--caller");

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(held().files[".github/workflows/machine.yml"]).toBe(CALLER);
    expect(held().variables).toEqual([]);
    expect(held().secrets).toEqual([]);
    expect(held().labels).not.toContain("ticket");
    expect(JSON.stringify(held().rules)).not.toContain(ENROLLED_REVIEW);
    expect(result.stdout).toBe(`enrol: ${REPO} enrolled, 1 settings set\n`);
  });

  it("takes off the queued, resolving and landing labels under --caller, since nothing marks them since one run builds, reviews and lands a ticket (ADR-0012, #1447)", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, labels: ["bug", "queued", "resolving", "landing", "stuck"], files: { ".github/workflows/ci.yml": ci().replace("name: Gate", "name: CI"), ".github/workflows/machine.yml": CALLER } }), {});

    const result = run(REPO, "--caller");

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(held().labels).toEqual(["bug", "stuck"]);
    expect(run(REPO, "--caller").stdout).toBe(`enrol: ${REPO} was already enrolled, nothing changed\n`);
  });

  it("opens the PR afresh from main when a branch is left from an earlier enrolment", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, branches: { "enrol/caller": { "old.txt": "old" } } }));

    expect(run().status).toBe(0);
    expect(held().files[".github/workflows/machine.yml"]).toBeDefined();
    expect(held().files["old.txt"]).toBeUndefined();
  });

  it("refuses the App's access, naming the key, when no CORE_APP_PRIVATE_KEY is in the environment to read it with", () => {
    const { run } = enrolling(bare(), { CLAUDE_CODE_OAUTH_TOKEN: "sk-token", HOME: "/nonexistent" });

    expect(run().stderr).toContain("- the App's access: no CORE_APP_PRIVATE_KEY in the environment to read the App's access with");
  });

  it("writes the caller file straight to main where main still takes direct pushes, opening no PR", () => {
    const { run, held } = enrolling(bare({ files: { ".github/workflows/ci.yml": ci().replace("name: Gate", "name: CI") }, refused: { "/rulesets": "gh: Upgrade to GitHub Pro to enable this feature (HTTP 403)" } }));

    run();

    expect(held().files[".github/workflows/machine.yml"]).toBe(CALLER);
    expect(held().writes.filter((args) => args[0] === "pr")).toEqual([]);
  });

  it("refuses the caller file before opening anything when auto-merge is off, since its PR would never merge on its own", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, refused: { "allow_auto_merge=true": "gh: Must have admin rights to Repository. (HTTP 403)" } }));

    expect(run().stderr).toContain("- the caller file, check-job rule and pre-push: auto-merge is off, so a PR for it would never merge on its own");
    expect(held().prs).toEqual([]);
    expect(held().branches).toEqual({});
  });

  it("closes its PR and deletes its branch when GitHub refuses to merge the PR on its own", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, refused: { "pr merge": "GraphQL: Pull request Protected branch rules not configured for this branch (enablePullRequestAutoMerge)" } }));

    expect(run().stderr).toContain("- the caller file, check-job rule and pre-push: GraphQL: Pull request Protected branch rules not configured");
    expect(held().prs).toEqual([]);
    expect(held().branches).toEqual({});
  });

  it("names the merge refusal and the failed cleanup when cleaning up its PR fails too", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, refused: { "pr merge": "GraphQL: Protected branch rules not configured", "pr close": "gh: Resource not accessible (HTTP 403)" } }));

    expect(run().stderr).toContain("- the caller file, check-job rule and pre-push: GraphQL: Protected branch rules not configured, and cleaning up its PR and branch failed too: gh: Resource not accessible (HTTP 403)");
    expect(held().prs).toHaveLength(1);
  });

  it("deletes its branch, leaving no PR, when GitHub refuses to open the PR (#1157)", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, refused: { "pr create": "pull request create failed: GraphQL: Resource not accessible by integration (createPullRequest)" } }));

    expect(run().stderr).toContain("- the caller file, check-job rule and pre-push: pull request create failed: GraphQL: Resource not accessible by integration");
    expect(held().prs).toEqual([]);
    expect(held().branches).toEqual({});
  });

  it("deletes its branch when GitHub refuses the caller file written to it (#1157)", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, refused: { "branch=enrol/caller": "gh: Resource not accessible by integration (HTTP 403)" } }));

    expect(run().stderr).toContain("- the caller file, check-job rule and pre-push: gh: Resource not accessible by integration (HTTP 403)");
    expect(held().prs).toEqual([]);
    expect(held().branches).toEqual({});
  });

  it("holds main with rulesets that take a branch behind main, since land rebases before it checks and a strict rule reruns the full check each time main moves (agent-hooks#176)", () => {
    const { run, held } = enrolling(bare());

    expect(run().status).toBe(0);
    const required = held().rules.filter(({ type }) => type === "required_status_checks");
    expect(required.map(({ parameters }) => (parameters as { strict_required_status_checks_policy?: boolean }).strict_required_status_checks_policy)).toEqual([false]);
  });

  it("sets only the release rules under --release, bringing one weakened by hand back, and touches an app already ruled no more (#1857)", () => {
    const [checked] = RELEASE_RULED.map(([name, ruled]) => asRuled(name, ruled));
    if (checked === undefined) throw new Error("no release ruleset in RULED");
    const { run, held } = enrolling(bare({ releaseBranch: true, releaseRulesets: [{ ...checked, enforcement: "disabled" }] }));

    expect(run(REPO, "--release")).toMatchObject({ status: 0, stderr: "" });
    expect(releaseRefusals(held().releaseRulesets)).toEqual([]);
    expect(held().releaseRulesets).toHaveLength(RELEASE_RULED.length);
    expect(held().rules).toEqual([]);

    const writes = held().writes.length;
    expect(run(REPO, "--release").status).toBe(0);
    expect(held().writes).toHaveLength(writes);
  });

  it("sets no release rule on a repo with no release branch (#1857)", () => {
    const { run, held } = enrolling(bare());

    expect(run(REPO, "--release").status).toBe(0);
    expect(held().releaseRulesets).toEqual([]);
  });

  it("names the caller PR still waiting on check, and leaves it alone on a re-run (#1285)", () => {
    const { run, held } = enrolling(bare({ rules: HELD_FOR_CHECK, allow_auto_merge: true, pending: true, files: { ".github/workflows/ci.yml": ci(), ".github/workflows/machine.yml": STALE } }));
    const pr = `https://github.com/${REPO}/pull/900 merges on its own once check passes`;
    const waiting = `- the caller file, check-job rule and pre-push: ${pr}`;

    expect(run().stdout).toBe(`enrol: ${REPO} is enrolled once its PR merges, 8 settings set:\n${waiting}\n${OFFER}`);
    const before = held().writes.length;

    expect(run()).toEqual({ status: 0, stdout: `enrol: ${REPO} is enrolled once its PR merges, 0 settings set:\n${waiting}\n${OFFER}`, stderr: "" });
    expect(held().writes).toHaveLength(before);
    expect(held().prs.map(({ auto }) => auto)).toEqual([true]);
  });
});
