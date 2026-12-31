import { createVerify, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILDER_SESSION, fixing, FIXED_TICKET_NAMING, FIXES, REVIEWER_FIXES } from "./builder.part.ts";
import { git, scratch, TAKEN_STEP } from "./scenarios.ts";

const APP_CLIENT_ID = "Iv23liAppClient";
const appKeyed = () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const file = join(scratch("app-key-"), "app-key.json");
  writeFileSync(file, JSON.stringify({ clientId: APP_CLIENT_ID, key: privateKey }));
  return { file, privateKey, publicKey };
};
const envOf = (dump: string | undefined, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(dump ?? "")?.[1];
const githubHeaders = (dump: string | undefined) => {
  const held = (dump ?? "").split("--- github headers\n")[1]?.trimEnd().split("\n").filter((line) => line.startsWith("AUTHORIZATION") || line === "") ?? [];
  return held.slice(held.lastIndexOf("") + 1);
};
const claimsSignedBy = (jwt: string, publicKey: string) => {
  const [head = "", claims = "", signature = ""] = jwt.split(".");
  return createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url") ? (JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { iss?: string }) : undefined;
};

describe("a fresh reviewer reads each green build, fixes or approves it, and bin/land lands it in the same run (ADR-0012)", () => {
  const LAND_REFUSES_ONCE = "[ -f ../land-refused ] || { touch ../land-refused; printf 'land: the commit subject carries an em dash\\n' >&2; exit 1; }\n";
  const STEP = { title: "Set the Stripe key in the dashboard", why: "Payments run only once the live key is set.", needs: "STRIPE_KEY", ...TAKEN_STEP };

  it("hires a second session on Opus that resumes nothing, handed the ticket, its commits and its diff from main", () => {
    const { run, handed, hired, body } = fixing({ claude: FIXES });

    expect(run().status).toBe(0);
    const review = handed()[1] ?? "";
    expect(review).toMatch(/^# Review #811 before it lands/);
    expect(review).toContain(body.trim());
    expect(review).toContain("- Build #811 as its builder");
    expect(review).toContain("+export const shaped = 2;");
    const argv = hired()[1] ?? [];
    expect(argv[argv.indexOf("--model") + 1]).toBe("opus");
    expect(argv).not.toContain("--resume");
  });

  it("tells the reviewer to load coding-standards beside testing and leaves the full check to bin/land, where 0 of 15 reviewers loaded it and 5 ran a check bin/land repeated (#1484)", () => {
    const { run, handed } = fixing({ claude: FIXES });

    expect(run().status).toBe(0);
    const review = handed()[1] ?? "";
    expect(review).toContain("call the Skill tool with `coding-standards` for the code standard and `testing` for the test standard");
    expect(review).toContain("`bin/land` then runs the full check and merges it, and anything it refuses comes back to you");
    expect(review).not.toContain("check --full");
    expect(review).not.toContain("Two rounds in a row");
  });

  it("names to the reviewer the open tickets on the same files the builder was handed, where #1464's reviewer let through a cost #1462 owned (#1484)", () => {
    const body = FIXED_TICKET_NAMING("`src/reviewer.ts`");
    const openTickets = [
      { number: 1462, title: "Slice and research wait for one quick gate", body: "The cost sits in `src/reviewer.ts`." },
      { number: 1455, title: "Something apart", body: "Only `src/closer.ts`." },
    ];
    const { run, handed } = fixing({ claude: FIXES, body, openTickets });

    expect(run().status).toBe(0);
    const review = handed()[1] ?? "";
    expect(review).toContain("## Open tickets on the same files");
    expect(review).toContain("- #1462 Slice and research wait for one quick gate");
    expect(review).not.toContain("#1455");
  });

  it("hands a diff over DIFF_CAP as its stat and every changed file, with no part of the diff, where 6 of 7 cut diffs were read again (#1484)", () => {
    const { run, handed } = fixing({ claude: `${FIXES}seq 1 9000 | sed 's/^/oversized /' >src/oversized.ts\n` });

    expect(run().status).toBe(0);
    const review = handed()[1] ?? "";
    expect(review).toMatch(/src\/oversized\.ts +\| 9000 \+{3,}/);
    expect(review).toContain("Every file changed:\n\n- src/oversized.ts\n- src/ticket-shape.test.ts\n- src/ticket-shape.ts\n");
    expect(review).not.toContain("+oversized 1\n");
    expect(review).not.toContain("+export const shaped = 2;");
  });

  it("commits what the reviewer fixes as a review, and lands that head", () => {
    const { run, log, landed } = fixing({ claude: FIXES, reviewer: REVIEWER_FIXES });

    expect(run().status).toBe(0);
    expect(log("-2", "--format=%s").split("\n")).toEqual(["Review #811 as its reviewer", "Build #811 as its builder"]);
    expect(landed()).toEqual([`${log("-1", "--format=%H")} --ticket 811 --approved it builds the Why`]);
  });

  it("calls the owner by name when the reviewer answers stuck, and lands nothing", () => {
    const { run, marked, ticketComments, landed } = fixing({ claude: FIXES, review: { outcome: "stuck", reason: "the diff builds a different Why" } });

    expect(run().status).toBe(1);
    expect(marked()).toEqual(["811 building", "811 checking", "811 stuck"]);
    expect(ticketComments().at(-1)).toBe("@collod873 the reviewer of #811 stopped and needs you: the diff builds a different Why");
    expect(landed()).toEqual([]);
  });

  it("hands what bin/land refuses back to the reviewer's own session, never the builder, and lands once it passes", () => {
    const { run, handed, hired, landed } = fixing({ claude: FIXES, reviewer: REVIEWER_FIXES, land: LAND_REFUSES_ONCE });

    expect(run().status).toBe(0);
    expect(handed()).toHaveLength(3);
    expect(handed()[2]).toContain("`bin/land` refused to land it");
    expect(handed()[2]).toContain("the commit subject carries an em dash");
    expect(hired()[2]?.join(" ")).toContain('"approve"');
    expect(hired()[2]).toContain(BUILDER_SESSION);
    expect(landed()).toHaveLength(2);
  });

  it("lands on an App token minted before each bin/land, signed by a key the builder took off disk before any model ran, where Lumaria#1332's push failed on credentials past its job's first hour (#1504)", () => {
    const { file, privateKey } = appKeyed();
    const { run, session, ranWith } = fixing({ claude: FIXES, reviewer: REVIEWER_FIXES, land: LAND_REFUSES_ONCE, appKeyFile: file });
    git(session, "config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic job-token");

    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const [refused, landed] = ranWith("land");
    const token = envOf(landed, "GH_TOKEN");
    expect(token).toMatch(/^minted-\d+$/);
    expect(envOf(refused, "GH_TOKEN")).toMatch(/^minted-\d+$/);
    expect(envOf(refused, "GH_TOKEN")).not.toBe(token);
    expect(githubHeaders(landed)).toEqual([`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`]);
    const models = ranWith("claude");
    expect(models).toHaveLength(3);
    for (const model of models) {
      expect(model).not.toContain(privateKey.split("\n")[1]);
      expect(model).not.toContain(APP_CLIENT_ID);
    }
  });

  it("mints with an App JWT no process list shows, since ps on the PC would print a key to every repo the App is installed on (#1862)", () => {
    const { file, publicKey } = appKeyed();
    const { run, signedAsApp } = fixing({ claude: FIXES, appKeyFile: file });

    expect(run().status).toBe(0);
    expect(signedAsApp().length).toBeGreaterThan(0);
    for (const { jwt, listed } of signedAsApp()) {
      expect(claimsSignedBy(jwt, publicKey)?.iss).toBe(APP_CLIENT_ID);
      expect(listed).toContain("--app-signed");
      expect(listed.includes(jwt)).toBe(false);
    }
  });

  it("marks checking and calls the owner on an App token minted after the model that ran before each, so a reviewer answering stuck past the job's first hour still reaches the owner (#1504)", () => {
    const { run, ranWith, marked } = fixing({ claude: FIXES, review: { outcome: "stuck", reason: "the diff builds a different Why" }, appKeyFile: appKeyed().file });

    const result = run();

    expect(marked()).toEqual(["811 building", "811 checking", "811 stuck"]);
    const [building, checking, stuck] = ranWith("mark").map((dump) => envOf(dump, "GH_TOKEN"));
    expect(building).toBe("job-token");
    expect(checking).toMatch(/^minted-\d+$/);
    expect(stuck).toMatch(/^minted-\d+$/);
    expect(stuck, result.stderr).not.toBe(checking);
  });

  it("ends red at unread, landing nothing, when no fresh App token can be minted after the builder ran (#1504)", () => {
    const { run, landed } = fixing({ claude: FIXES, appKeyFile: appKeyed().file, mintRefused: true });

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a fresh App token could not be minted, so the build of #811 is not acted on");
    expect(landed()).toEqual([]);
  });

  it("calls the owner when bin/land refuses twice in a row and the reviewer changes nothing", () => {
    const { run, marked, ticketComments } = fixing({ claude: FIXES, land: "printf 'land: the full check is red\\n' >&2\nexit 1\n" });

    expect(run().status).toBe(1);
    expect(marked().at(-1)).toBe("811 stuck");
    expect(ticketComments().at(-1)).toMatch(/^@collod873 the reviewer of #811 stopped and needs you: two rounds in a row changed nothing: .*the full check is red/);
  });

  it("counts a round its reviewer changed nothing in as idle though bin/land rebased the branch onto a main that moved", () => {
    const REBASES_THEN_REFUSES = [
      "moved=$(cat ../main-moves 2>/dev/null || echo 0); echo $((moved + 1)) >../main-moves",
      'if [ "$moved" -lt 2 ]; then git update-ref refs/remotes/origin/main "$(git commit-tree -p origin/main -m "another ticket landed" "origin/main^{tree}")"; git rebase --quiet origin/main; fi',
      "printf 'land: the full check is red\\n' >&2; exit 1",
      "",
    ].join("\n");
    const { run, handed, ticketComments } = fixing({ claude: FIXES, land: REBASES_THEN_REFUSES });

    expect(run().status).toBe(1);
    expect(handed(), "the builder's round and the reviewer's two").toHaveLength(3);
    expect(ticketComments().at(-1)).toContain("two rounds in a row changed nothing");
  });

  it("leaves a ticket whose reviewer's model call fails twice unmarked and the owner uncalled, and ends red so the machine re-runs it", () => {
    const { run, marked, ticketComments, landed } = fixing({ claude: FIXES, reviewer: "printf 'the model overloaded\\n' >&2\nexit 1\n" });

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the model overloaded");
    expect(marked()).not.toContain("811 stuck");
    expect(ticketComments().filter((said) => said?.includes("needs you"))).toEqual([]);
    expect(landed()).toEqual([]);
  });

  it("gives the reviewer's next round its whole cap however long bin/land's full check took", () => {
    const LAND_CHECKS_PAST_THE_CAP_THEN_REFUSES = "[ -f ../land-refused ] || { touch ../land-refused; sleep 4; printf 'land: the full check is red\\n' >&2; exit 1; }\n";
    const { run, capped, landed } = fixing({ claude: FIXES, land: LAND_CHECKS_PAST_THE_CAP_THEN_REFUSES, stageMinutes: "0.05" });

    expect(run().status).toBe(0);
    expect(landed()).toHaveLength(2);
    expect(capped(), "the builder's round and the reviewer's two, in seconds").toEqual(["3", "3", "3"]);
  });

  it("files each step the reviewer names as an owner-step note once it lands, never asking the builder for one, where #1441 and #1442 filed one step twice (ADR-0005, #1453)", () => {
    const { run, filed, calls, hired } = fixing({ claude: FIXES, review: { outcome: "approve", reason: "it builds the Why", steps: [STEP] } });

    expect(run().status).toBe(0);
    const builder = hired()[0] ?? [];
    expect(builder).toContain("--json-schema");
    expect(builder[builder.indexOf("--json-schema") + 1]).not.toContain('"steps"');
    expect(filed()).toHaveLength(1);
    expect(filed()[0]).toContain(STEP.why);
    expect(filed()[0]).toContain("Left to the owner by the run that built #811, which closed.");
    expect(calls().find((args) => args[1] === "create")).toEqual(expect.arrayContaining(["owner-step", STEP.title]));
  });

  it("hands an owner step that would be refused back to the reviewer before anything lands, and files it once answered whole, so a step missing its handover is never dropped into a comment on a closed ticket (#1619)", () => {
    const answeredWhole = [{ type: "system", session_id: BUILDER_SESSION }, { type: "result", subtype: "success", is_error: false, session_id: BUILDER_SESSION, structured_output: { outcome: "approve", reason: "it builds the Why", steps: [STEP] } }].map((line) => `'${JSON.stringify(line)}'`).join(" ");
    const { run, handed, landed, filed } = fixing({
      claude: FIXES,
      review: { outcome: "approve", reason: "it builds the Why", steps: [{ ...STEP, handover: "" }] },
      reviewer: `if [ -f ../step-refused ]; then printf '%s\\n' ${answeredWhole} >../review.jsonl; else touch ../step-refused; fi\n`,
    });

    expect(run().status).toBe(0);
    expect(handed()[2]).toContain(`"${STEP.title}": it makes a secret, but no last step says how to hand it over without pasting it into a chat`);
    expect(landed()).toHaveLength(1);
    expect(filed()).toHaveLength(1);
    expect(filed()[0]).toContain(`3. ${TAKEN_STEP.handover}`);
  });

  it("lands nothing, and ends green keeping the branch, when the ticket is held by the time its review ends", () => {
    const { run, landed } = fixing({ claude: FIXES, reviewer: "printf 'paused\\n' >>../labels\n" });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("review: #811 is marked paused, so it does not land");
    expect(landed()).toEqual([]);
  });

  it("lands nothing, and ends green, when the ticket was closed by the time its review ends (#1626)", () => {
    const { run, landed } = fixing({ claude: FIXES, reviewer: "printf 'CLOSED' >../labels.state\n" });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("review: #811 is closed, so it does not land");
    expect(landed()).toEqual([]);
  });

  it("ends red at unread, landing nothing, when the ticket's labels cannot be read at review", () => {
    const { run, landed } = fixing({ claude: FIXES, unreadable: '*"--json labels,state"*' });

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the labels of #811 could not be read");
    expect(landed()).toEqual([]);
  });
});
