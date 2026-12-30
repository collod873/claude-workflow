import { fromOf } from "./post.ts";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILDER_SESSION, CHECK_PASSES, CHECK_RED, FULL_CHECK_RED_ONCE, fixing, SPENT_BY_THE_THIRD_ROUND } from "./builder.part.ts";
import { checkedBy } from "./builder.ts";
import { git, scratch, TAKEN_STEP, wellFormedSpec } from "./scenarios.ts";
import { why } from "./ticket-shape.ts";
import { HELD } from "./spelled.ts";

const asSpec = (body: string) => wellFormedSpec.replace(/## Problem Statement\n\n.*\n/, `## Problem Statement\n\n${why(body).trim()}\n`);

const FIXES = "printf 'export const shaped = 2;\\n' >src/ticket-shape.ts\n";
const REVIEWER_FIXES = "printf 'export const shaped = 3;\\n' >src/ticket-shape.ts\n";
const RED_FOUR_TIMES = ["n=$(cat ../reds 2>/dev/null || echo 0)", `[ "$n" -ge 4 ] && { ${CHECK_PASSES.trim()}; exit 0; }`, "echo $((n + 1)) >../reds", CHECK_RED].join("\n");
const FIXES_EACH_ROUND = "printf 'export const shaped = %s;\\n' \"$((CALL + 1))\" >src/ticket-shape.ts\n";
const MOVES_MAIN = 'git update-ref refs/heads/main "$(git commit-tree -p main -m "Land the reviewer fix #811 needed" "$(git rev-parse "main^{tree}")")"\n';
const FILED_IN_SESSION = "## Why\n\nThe owner: \"read what I said\".\n\nSession: `ca2517b0-5e2d-46e7-a894-7fc3a4b978b2` · [sessions](https://github.com/collod873/transcripts/blob/main/issues/claude-workflow-811.md)\n\n## Done when\n\n- The builder reads it.\n";
const FIXED_TICKET_NAMING = (files: string) => `## Why\n\nThe owner: "the fault sits in ${files}".\n\n## Done when\n\n- The builder clears a red ticket.\n`;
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
const untouched = ({ marked, handed, calls }: ReturnType<typeof fixing>) => {
  expect(marked()).toEqual([]);
  expect(handed()).toEqual([]);
  expect(calls().filter((args) => ["comment", "edit", "create", "close"].includes(args[1] ?? ""))).toEqual([]);
};

describe("the builder owns its ticket from build to land in one run (#898, ADR-0012)", () => {
  it("starts on a tree a red stage left dirty, and commits what is there with its fix, where #894 refused before any model", () => {
    const { run, handed, landed, log } = fixing({ leftover: { "src/builder-turn.test.ts": "import { it } from \"vitest\";\n" }, claude: FIXES });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(handed()).toHaveLength(2);
    expect(log("-1", "--name-only", "--format=%s").split("\n").filter((line) => line !== "")).toEqual(["Build #811 as its builder", "src/builder-turn.test.ts", "src/ticket-shape.ts"]);
    expect(landed()).toEqual([`${log("-1", "--format=%H")} --ticket 811 --approved it builds the Why`]);
  });

  it("tells the builder each key the repo's contract names that its secrets lack, so it proves that code against a stand-in and names the key for the owner (#1626)", () => {
    const told = fixing({ claude: FIXES, unsetKeys: "STRIPE_SECRET_KEY,RESEND_API_KEY" });
    const plain = fixing({ claude: FIXES });

    expect(told.run("811").status).toBe(0);
    expect(plain.run("811").status).toBe(0);
    expect(told.handed()[0]).toContain("This job lacks `STRIPE_SECRET_KEY` and `RESEND_API_KEY`, which the repo's contract asks for");
    expect(plain.handed()[0]).not.toContain("This job lacks");
  });

  it("builds a ticket marked building, commits it as a build, and once green hands it to review and lands it (#931)", () => {
    const { run, handed, marked, landed, log } = fixing({ claude: FIXES });

    const result = run("811");

    expect(result.status, result.stderr).toBe(0);
    expect(handed()[0]).toContain("## Build it");
    expect(handed()[0]).toContain("never the owner");
    expect(marked()).toEqual(["811 building", "811 checking"]);
    expect(log("-1", "--format=%s")).toBe("Build #811 as its builder");
    expect(landed()).toEqual([`${log("-1", "--format=%H")} --ticket 811 --approved it builds the Why`]);
  });

  it("opens a build pointing at `tdd`, leaving `check --full` to the machine outside its cap, carrying no build loop of its own, none of the contract's steps and none of the lines that never fired (#1477, Lumaria#1283)", () => {
    const contract = '{\n  "steps": {\n    "only-this-tree": { "run": "node src/gate.ts", "fast": true }\n  }\n}\n';
    const { run, handed } = fixing({ claude: FIXES, contract });

    expect(run("811").status).toBe(0);
    const opening = handed()[0] ?? "";
    expect(opening).toContain("Call the Skill tool with `tdd` and follow it to the end");
    expect(opening).not.toContain("Run `check --full` last");
    expect(opening).toContain("the machine commits whatever you left");
    expect(opening).not.toContain("only-this-tree");
    expect(opening).not.toMatch(/red before green|failing test/i);
    for (const dead of ["Read its Why first", "`gh` reads any run", "Test count drop", "Two rounds in a row", "`ticket`:"]) expect(opening).not.toContain(dead);
  });

  it("answers a move into the kit of a name this tree already declares as `code`, built here with kit-land from `~/Claude Projects/design-kit`, never `owned`, since design-kit's apps step fails the app still declaring it (#1754)", () => {
    const { run, handed } = fixing({ claude: FIXES });

    expect(run("811").status).toBe(0);
    const ownedLine = (handed()[0] ?? "").split("\n").find((line) => line.startsWith("- `owned`:")) ?? "";
    expect(ownedLine).toMatch(/name this tree already declares/);
    expect(ownedLine).toContain("`kit-land`");
    expect(ownedLine).toContain("`~/Claude Projects/design-kit`");
    expect(ownedLine).toMatch(/answer `code`/);
  });

  it("names, by number and title, the open tickets whose body names a file its own body names, where #1464's builder never saw #1462 (#1477)", () => {
    const body = FIXED_TICKET_NAMING("`src/builder.ts:111` and `specs.yml`");
    const openTickets = [
      { number: 1462, title: "Slice and research wait for one quick gate", body: "In `.github/workflows/specs.yml`, slice and research run on the build lane." },
      { number: 1459, title: "Evaluate the reviewer", body: "Its prompt sits in `src/builder.ts` beside the builder's." },
      { number: 1455, title: "Something apart", body: "Only `src/closer.ts` and builder.tsx." },
      { number: 811, title: "Build what the ticket asks", body },
    ];
    const { run, handed } = fixing({ claude: FIXES, body, openTickets });

    expect(run("811").status).toBe(0);
    const opening = handed()[0] ?? "";
    expect(opening).toContain("- #1462 Slice and research wait for one quick gate");
    expect(opening).toContain("- #1459 Evaluate the reviewer");
    expect(opening).not.toContain("#1455");
    expect(opening).not.toContain("- #811 ");
  });

  it("names no other tickets when none shares a file with its own", () => {
    const { run, handed } = fixing({ claude: FIXES, openTickets: [{ number: 1455, title: "Something apart", body: "Only `src/closer.ts`." }] });

    expect(run("811").status).toBe(0);
    expect(handed()[0]).not.toContain("#1455");
    expect(handed()[0]).not.toContain("Open tickets");
  });

  it("says where it cut a ticket longer than its cap (#1477)", () => {
    const { body } = fixing();
    const { run, handed } = fixing({ claude: FIXES, body: `${body}\n${"A further sentence the ticket goes on with.\n".repeat(400)}` });

    expect(run("811").status).toBe(0);
    expect(handed()[0]).toContain("[cut here, at its cap of 8192 bytes]");
    expect(handed()[0]?.indexOf("[cut here")).toBeLessThan(handed()[0]?.indexOf("## Build it") ?? 0);
  });



  it("runs the full check and publishes its receipts in the tree it builds in, reading only the verdict's last line", () => {
    const { run, landed, session } = fixing({ claude: SPENT_BY_THE_THIRD_ROUND + FIXES, stageMinutes: "1", check: `printf '%s %s\\n' "$(pwd -P)" "$*" >../ran\n${CHECK_PASSES}${CHECK_RED}` });

    expect(run().status).toBe(1);
    expect(readFileSync(join(session, "..", "ran"), "utf8").split("\n")[0]).toBe(`${realpathSync(session)} --full --publish`);
    expect(landed()).toEqual([]);
  });

  it("opens a build with the path of the capture of the session that filed its ticket, when the job holds it (#992)", () => {
    const captures = { "2026-09-27-ca2517b0.md": "the owner ruled out a second hook\n", "2026-09-27-deadbeef.md": "another session\n" };
    const building = fixing({ claude: FIXES, body: FILED_IN_SESSION, captures });

    expect(building.run("811").status).toBe(0);
    expect(building.handed()[0]).toContain(building.captured("2026-09-27-ca2517b0.md"));
    expect(building.handed()[0]).not.toContain("deadbeef");
  });

  it("names no capture when its ticket names no session, or the job does not hold the one it names (#992)", () => {
    const unnamed = fixing({ claude: FIXES, captures: { "2026-09-27-ca2517b0.md": "a capture\n" } });
    const unheld = fixing({ claude: FIXES, body: FILED_IN_SESSION, captures: { "2026-09-27-deadbeef.md": "another session\n" } });

    expect(unnamed.run("811").status).toBe(0);
    expect(unheld.run("811").status).toBe(0);
    expect(unnamed.handed()[0]).not.toContain(unnamed.captured(""));
    expect(unheld.handed()[0]).not.toContain(unheld.captured(""));
  });

  it("runs on Opus with no fence, every command in the foreground under a ten minute default, with nothing it could leave running after it answers, under the owner's own settings beside the repo's that no repo setting can switch his hooks off in", () => {
    const { run, hired } = fixing({ claude: FIXES });

    expect(run().status).toBe(0);
    const [argv] = hired();
    if (argv === undefined) throw new Error("no claude hired");
    expect(argv[argv.indexOf("--model") + 1]).toBe("opus");
    expect(argv).not.toContain("--tools");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("user,project");
    expect(argv[argv.indexOf("--settings") + 1]).not.toContain("node");
    const { env, permissions, disableAllHooks } = JSON.parse(argv[argv.indexOf("--settings") + 1] ?? "{}") as { env: Record<string, string>; permissions: { deny: string[] }; disableAllHooks: boolean };
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(env.BASH_DEFAULT_TIMEOUT_MS).toBe("600000");
    expect(permissions.deny).toEqual(expect.arrayContaining(["Agent", "Monitor", "Workflow", "ScheduleWakeup", "CronCreate", "RemoteTrigger"]));
    expect(disableAllHooks).toBe(false);
  });

  it("hands a red check back to the same session with the red step's part of the log its verdict names and that log's path, never the steps that passed beside it, then marks the ticket checking and lands it", () => {
    const { run, handed, hired, landed, marked } = fixing({ claude: FIXES_EACH_ROUND, check: FULL_CHECK_RED_ONCE });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(handed()).toHaveLength(3);
    expect(handed()[1]).toContain("OTHER-TEST-BROKE in src/stops.test.ts");
    expect(handed()[1]).toContain(".git/check/logs/check-full-red.log");
    expect(handed()[1]).not.toContain("PASSING-STEP-LINE");
    expect(handed()[1]).not.toContain("TYPECHECK-FINE");
    expect(hired()[1]).toContain(BUILDER_SESSION);
    expect(landed()).toHaveLength(1);
    expect(marked()).toEqual(["811 building", "811 checking"]);
  });

  it("reports a red whose every step the machine starved of memory as the machine's fault to the owner, never handing it back, since no code change fixes it (#1573)", () => {
    const starved = "printf 'check: red build killed for memory (the machine ran short; next at 5120 MiB), lint killed for memory (the machine ran short; eslint at 900 MiB); log .git/check/logs/full.log\\n'; exit 1";
    const { run, handed, landed, marked, ticketComments } = fixing({ claude: SPENT_BY_THE_THIRD_ROUND, check: starved, stageMinutes: "1" });

    const result = run();

    expect(result.status).toBe(1);
    expect(handed()).toHaveLength(1);
    expect(landed()).toEqual([]);
    expect(marked()).toContain("811 stuck");
    expect(ticketComments().at(-1)).toContain("the machine ran short");
  });

  const ENDED = "printf 'check: ended by SIGTERM from systemd (pid 1) while no step ran; kept receipts for lint, test; running it again picks up where it stopped\\n'; exit 143";

  it("reruns a full check SIGTERM ended, since it resumes from its receipts, and lands without handing the builder a red (#1688)", () => {
    const endedTwice = ["n=$(cat ../ended 2>/dev/null || echo 0)", `[ "$n" -ge 2 ] && { ${CHECK_PASSES.trim()}; exit 0; }`, "echo $((n + 1)) >../ended", ENDED].join("\n");
    const { run, handed, landed } = fixing({ claude: FIXES, check: endedTwice });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(handed()).toHaveLength(2);
    expect(handed()[1]).not.toContain("ended by SIGTERM");
    expect(landed()).toHaveLength(1);
  });

  it("calls the owner, naming the check's sender, when SIGTERM ends every rerun, never handing it back (#1688)", () => {
    const { run, handed, landed, marked, ticketComments } = fixing({ claude: SPENT_BY_THE_THIRD_ROUND, check: ENDED, stageMinutes: "1" });

    const result = run();

    expect(result.status).toBe(1);
    expect(handed()).toHaveLength(1);
    expect(landed()).toEqual([]);
    expect(marked()).toContain("811 stuck");
    expect(ticketComments().at(-1)).toContain("from systemd (pid 1)");
  });

  it("hands back a red where one step failed on its own beside a step the machine starved", () => {
    const mixed = "printf 'check: red build killed for memory (the machine ran short; next at 5120 MiB), test src/stops.test.ts:4; log .git/check/logs/full.log\\n'; exit 1";
    const { run, handed } = fixing({ claude: SPENT_BY_THE_THIRD_ROUND, check: mixed, stageMinutes: "1" });

    run();

    expect(handed()[1]).toContain("test src/stops.test.ts:4");
  });

  it("keeps going past three rounds while every round changes something", () => {
    const { run, handed, landed } = fixing({ claude: FIXES_EACH_ROUND, check: RED_FOUR_TIMES });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(handed()).toHaveLength(6);
    expect(landed()).toHaveLength(1);
  });

  it("hands a check that stays red back round after round, changed or not, until the stage's time cap ends it, then calls the owner by name and lands nothing (#1477)", () => {
    const { run, handed, landed, marked, ticketComments } = fixing({ check: CHECK_RED, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    const result = run();

    expect(result.status).toBe(1);
    expect(handed()[2]).toContain("check: red test src/stops.test.ts:4");
    expect(landed()).toEqual([]);
    expect(marked()).toContain("811 stuck");
    expect(ticketComments().at(-1)).toMatch(/^@collod873 /);
    expect(ticketComments().at(-1)).toContain("ran past its 1 minute cap");
  });

  it("resumes the session saved under `.claude/builder` from the builder's last job on this ticket, and saves the one it ends on there alone", () => {
    const { run, hired, keptSession } = fixing({ claude: FIXES, savedSession: "sess-earlier" });

    expect(run().status).toBe(0);
    const [argv] = hired();
    if (argv === undefined) throw new Error("no claude hired");
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-earlier");
    expect(hired()[1], "the reviewer is a fresh session, never the builder's").not.toContain("--resume");
    expect(keptSession()).toBe(BUILDER_SESSION);
    expect(keptSession("fixer")).toBeUndefined();
  });


  it("refuses a rewrite that changes one byte of the Why, and posts one that changes only what done looks like, then checks, reviews and lands it as rewritten in the same round, never parked on the owner, where Lumaria #1015 and #1286 waited on him against ADR-0005 and 3 of 16 rewrites cost a round (#1477)", () => {
    const { body } = fixing();
    const refused = fixing({ answer: { outcome: "code", reason: "the Why reads better this way", body: body.replace("never the owner", "never The owner") }, claude: SPENT_BY_THE_THIRD_ROUND + FIXES, stageMinutes: "1" });

    expect(refused.run().status).toBe(1);
    expect(refused.edits()).toEqual([]);
    expect(refused.handed()[1]).toContain("Your rewrite of the ticket was refused");
    expect(refused.landed()).toEqual([]);

    const redone = body.replace("The builder clears a red ticket", "The builder clears a ticket red at any stage");
    const written = fixing({ answer: { outcome: "code", reason: "Done when named one stage where the Why means every stage", body: redone }, claude: FIXES });

    const result = written.run();

    expect(result.status, result.stderr).toBe(0);
    expect(written.edits()).toEqual([redone]);
    expect(written.ticketComments()[0]).toContain("The builder clears a ticket red at any stage");
    expect(written.ticketComments()[0]).toContain("where the Why means every stage");
    expect(written.marked()).not.toContain("811 waiting");
    expect(written.handed()).toHaveLength(2);
    expect(written.handed()[1], "the reviewer reads the ticket as rewritten").toContain("The builder clears a ticket red at any stage");
    expect(written.landed()).toHaveLength(1);
  });

  it("posts nothing for a `code` answer whose `body` is the ticket unchanged, and lands it", () => {
    const { body } = fixing();
    const { run, edits, landed } = fixing({ answer: { outcome: "code", reason: "it reads fine", body }, claude: FIXES });

    expect(run().status).toBe(0);
    expect(edits()).toEqual([]);
    expect(landed()).toHaveLength(1);
  });

  it("marks `stuck` with its reason a ticket a machine fault stops its builder on, and lands nothing", () => {
    const { run, marked, ticketComments, landed } = fixing({ answer: { outcome: "stuck", reason: "the Why needs a runner this repo cannot reach" } });

    expect(run().status).toBe(1);
    expect(marked().at(-1)).toBe("811 stuck");
    expect(ticketComments().at(-1)).toContain("the Why needs a runner this repo cannot reach");
    expect(landed()).toEqual([]);
  });

  const CALLER = "collod873/Lumaria/.github/workflows/machine.yml@refs/heads/main";

  it("parks `waiting` on an open ticket it depends on, not `stuck`, and says so, where Mezzanine #1596 sat stuck six hours after #1592 merged (#1546)", () => {
    const { run, marked, ticketComments, landed, calls } = fixing({ calledFrom: CALLER, answer: { outcome: "waits", on: [1592], reason: "it builds on the parser #1592 adds" } });

    expect(run().status).toBe(0);
    expect(marked().at(-1)).toBe("811 waiting");
    expect(calls()).toContainEqual(["api", "--method", "POST", "repos/collod873/Lumaria/issues/811/dependencies/blocked_by", "-F", "issue_id=4242"]);
    expect(calls()).toContainEqual(["api", "repos/collod873/Lumaria/issues/1592", "--jq", ".id"]);
    expect(ticketComments().at(-1)).toBe("The builder of #811 parked it, blocked by collod873/Lumaria#1592: it builds on the parser #1592 adds");
    expect(landed()).toEqual([]);
  });

  const MEASURES = { repo: "collod873/Mezzanine", count: 10, after: "collod873/agent-hooks@da77e6c" };

  it("parks `waiting` on full checks another repo has yet to run, written into the ticket for reconcile to count, where agent-hooks#401 was built before its data existed (#1648)", () => {
    const { run, marked, ticketComments, edits, landed } = fixing({ calledFrom: CALLER, checksRan: [41], answer: { outcome: "waits", checks: MEASURES, reason: "it measures Mezzanine's checks after #397" } });

    expect(run().status).toBe(0);
    expect(edits().at(-1)).toMatch(/\n\nWaits on 10 full checks of collod873\/Mezzanine after collod873\/agent-hooks@da77e6c\.\n$/);
    expect(marked().at(-1)).toBe("811 waiting");
    expect(ticketComments().at(-1)).toBe("The builder of #811 parked it, blocked by 10 full checks of collod873/Mezzanine after collod873/agent-hooks@da77e6c: it measures Mezzanine's checks after #397");
    expect(landed()).toEqual([]);
  });

  it("refuses a `waits` answer on full checks that have all run already, so it builds on them", () => {
    const { run, marked, handed } = fixing({ checksRan: [41, 42], answer: { outcome: "waits", checks: { ...MEASURES, count: 2 }, reason: "it measures" }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    run();
    expect(marked()).not.toContain("811 waiting");
    expect(handed().join("\n")).toContain("runs 41, 42");
  });

  it("refuses a `waits` answer on a ticket already closed, so it never waits for good", () => {
    const { run, marked, handed } = fixing({ answer: { outcome: "waits", on: [1590], reason: "it builds on #1590" }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    run();
    expect(marked()).not.toContain("811 waiting");
    expect(handed().join("\n")).toContain("#1590 is closed already");
  });

  it("refuses a `waits` answer on a pull request, which no issue can be blocked by, where Mezzanine#2808 went stuck waiting on kit-sync PR #2807", () => {
    const { run, marked, handed } = fixing({ answer: { outcome: "waits", on: [2807], reason: "it needs the kit sync in PR #2807" }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    run();
    expect(marked()).not.toContain("811 waiting");
    expect(handed().join("\n")).toContain("#2807 is a pull request");
  });

  it("hands a `code` answer on a branch with no commits past main back as nothing to land (#1195)", () => {
    const { run, landed, handed } = fixing({ claude: `${SPENT_BY_THE_THIRD_ROUND}git reset --quiet --hard main\n`, stageMinutes: "1" });

    expect(run().status).toBe(1);
    expect(landed()).toEqual([]);
    expect(handed()[1]).toContain("no commits past main");
  });

  it("hands a `code` answer whose only commit past main is main's merge commit amended back red, naming it, and never reviews it, where #1467's would have landed without its work (#1493)", () => {
    const mergedMain = [
      "side=$(git commit-tree -p main -m \"Land #1473\" \"$(git rev-parse 'main^{tree}')\")",
      "git update-ref refs/heads/main \"$(git commit-tree -p main -p \"$side\" -m \"Merge pull request #1473\" \"$(git rev-parse 'main^{tree}')\")\"",
      "git reset --quiet --hard main",
    ].join("\n");
    const amended = `if [ "$CALL" = 1 ]; then\n${mergedMain}\n${FIXES}git commit --quiet --amend -am "Merge pull request #1473"\nfi\n`;
    const { run, landed, handed, log } = fixing({ claude: `${SPENT_BY_THE_THIRD_ROUND}${amended}`, stageMinutes: "1" });

    expect(run().status).toBe(1);
    expect(landed()).toEqual([]);
    expect(handed().filter((prompt) => prompt.includes("## Fix it or approve it"))).toEqual([]);
    expect(handed()[1]).toContain(`${log("-1", "--format=%h")} Merge pull request #1473`);
    expect(handed()[1]).toContain("add its work as plain commits on top of main");
  });

  it("rewrites past `## Done when` when a builder corrects the body around it, and posts why (#942)", () => {
    const { body } = fixing();
    const corrected = `${body.replace("The builder clears a red ticket", "The builder clears a ticket red at any stage")}\n## Out of scope\n\n- The post door.\n`;
    const { run, edits, ticketComments } = fixing({ answer: { outcome: "code", reason: "the ticket named the shape rules, but the fault it names sits in src/post.ts", body: corrected }, claude: FIXES });

    expect(run().status).toBe(0);
    expect(edits()).toEqual([corrected]);
    expect(ticketComments()[0]).toContain("the fault it names sits in src/post.ts");
  });


  it("closes the ticket unbuilt with the reason, calling the owner by name, and runs no check and lands nothing", () => {
    const reason = "the ticket asks for a stage the ruling has since dropped";
    const { run, closes, ticketComments, labelled, landed, handed } = fixing({ answer: { outcome: "close", reason }, check: "touch ../checked\nexit 1\n" });

    expect(run().status).toBe(0);
    expect(closes()).toEqual([["issue", "close", "811", "--reason", "not planned"]]);
    expect(ticketComments().at(-1)).toMatch(new RegExp(`^@collod873 .*${reason}`));
    expect(labelled(), "leaves its labels to the close handler").toEqual([]);
    expect(landed()).toEqual([]);
    expect(handed()).toHaveLength(1);
  });

  it("closes a ticket whose work it finds already on main as completed, calling no one, where a landed ticket whose close failed was rebuilt and closed not planned (#1453)", () => {
    const reason = "PR #1431 landed this on main before its close failed";
    const { run, closes, ticketComments, marked, landed } = fixing({ answer: { outcome: "done", reason }, check: "touch ../checked\nexit 1\n" });

    expect(run().status).toBe(0);
    expect(closes()).toEqual([["issue", "close", "811", "--reason", "completed"]]);
    expect(ticketComments().at(-1)).toContain(reason);
    expect(ticketComments().join("\n")).not.toContain("@collod873");
    expect(marked()).not.toContain("stuck");
    expect(landed()).toEqual([]);
  });

  it("rewrites a ticket too big for one build as a spec, its Why byte-identical in the Problem Statement, and swaps `ticket` for `spec` so the slicer cuts it", () => {
    const { body } = fixing();
    const spec = asSpec(body);
    const reason = "about 27 fields across 18 files do not fit one build";
    const { run, filed, edits, labelled, closes, ticketComments, landed, handed } = fixing({ answer: { outcome: "spec", reason, body: spec }, check: "touch ../checked\nexit 1\n" });

    expect(run().status).toBe(0);
    expect(filed()).toEqual([]);
    expect(edits()).toEqual([spec]);
    expect(labelled()).toEqual(["811 --remove-label ticket --remove-label building --add-label spec"]);
    expect(ticketComments().at(-1)).toMatch(new RegExp(`^The builder of #811 rewrote it as a spec, which the slicer cuts: ${reason}`));
    expect(closes()).toEqual([]);
    expect(landed()).toEqual([]);
    expect(handed()).toHaveLength(1);
  });

  it("hands the spec back and changes nothing when its Problem Statement drops the Why or its shape is refused", () => {
    const { body } = fixing();
    const reworded = fixing({ answer: { outcome: "spec", reason: "too big", body: wellFormedSpec }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });
    const unshaped = fixing({ answer: { outcome: "spec", reason: "too big", body: asSpec(body).replace("## Out of Scope", "## Elsewhere") }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    expect(reworded.run().status).toBe(1);
    expect(reworded.edits()).toEqual([]);
    expect(reworded.labelled()).toEqual([]);
    expect(reworded.handed()[1]).toContain("its Problem Statement does not carry the ticket's Why byte-identical");
    expect(unshaped.run().status).toBe(1);
    expect(unshaped.edits()).toEqual([]);
    expect(unshaped.handed()[1]).toContain("the body carries no '## Out of Scope'");
  });

  it("merges a machine fix it landed on main into the ticket, tells the owner, and hands the build back, landing nothing until it answers `code` (#1195)", () => {
    const reason = "the reviewer read a renamed export as drift";
    const answers = [{ outcome: "machine", reason }, { outcome: "code", reason: "built on the fix" }];
    const claude = `if [ "$CALL" = 1 ]; then ${MOVES_MAIN.trim()}; else ${FIXES.trim()}; printf '%s\\n' '${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess-fix", structured_output: answers[1] })}'; exit 0; fi\n`;
    const { run, ticketComments, landed, log, handed } = fixing({ answer: answers[0], claude });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(ticketComments()).toEqual([expect.stringMatching(new RegExp(`^@collod873 .*changed the machine: ${reason}`))]);
    expect(log("--format=%s")).toContain("Land the reviewer fix #811 needed");
    expect(handed()[1]).toContain("main now carries your machine fix");
    expect(landed()).toHaveLength(1);
  });


  it("will not take `machine` for an answer when main has not moved", () => {
    const { run, handed, landed } = fixing({ answer: { outcome: "machine", reason: "the reviewer is wrong" }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    expect(run().status).toBe(1);
    expect(handed()[1]).toContain("main has not moved");
    expect(landed()).toEqual([]);
  });

  const FAULT = { title: "Give the machine's check the database a tree's integration step needs", why: "The machine's check runs a tree's integration step with no database, so it is red whatever the code.", done: ["A tree's integration step runs against a database on the machine."] };

  it("files a machine fault found in a foreign tree as a ticket in the machine's repo, and parks its own ticket waiting on it, where Lumaria #828 landed a fix into Lumaria's main (#1143)", () => {
    const reason = "the machine's check has no database";
    const { run, createdIn, filed, ticketComments, marked, landed, closes, handed, calls } = fixing({ calledFrom: CALLER, answer: { outcome: "machine", reason, tickets: [FAULT] }, claude: FIXES });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(createdIn()).toEqual(["collod873/claude-workflow"]);
    expect(filed()).toHaveLength(1);
    expect(fromOf(filed()[0] ?? "")).toEqual({ repo: "collod873/Lumaria", number: "811", kind: "fault" });
    expect(filed()[0]).toContain(`> ${FAULT.why}`);
    expect(filed()[0]).toContain(`## Done when\n\n- ${FAULT.done[0]}`);
    expect(calls()).toContainEqual(["api", "--method", "POST", "repos/collod873/Lumaria/issues/811/dependencies/blocked_by", "-F", "issue_id=4242"]);
    expect(ticketComments().at(-1)).toBe(`The builder of #811 parked it, blocked by collod873/claude-workflow#901: ${reason}`);
    expect(marked()).toEqual(["811 building", "811 waiting"]);
    expect(landed()).toEqual([]);
    expect(closes()).toEqual([]);
    expect(handed()).toHaveLength(1);
  });

  const KIT_STEP = { title: "Draw the address map from the place ID alone", why: "The kit's address map needs coordinates, so Lumaria cannot stop storing them.", done: ["The address map draws from a place ID with no coordinates."] };

  it("hands a first step another repo owns to that repo as a ticket, and parks its own ticket waiting on it, where Lumaria#1382 and #1393 sat stuck until the owner filed design-kit#191 and #193", () => {
    const reason = "the kit's map needs coordinates, so the fix starts in design-kit";
    const { run, createdIn, filed, ticketComments, marked, landed, handed, calls } = fixing({ calledFrom: CALLER, answer: { outcome: "owned", repo: "collod873/design-kit", reason, tickets: [KIT_STEP] }, claude: FIXES });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(createdIn()).toEqual(["collod873/design-kit"]);
    expect(fromOf(filed()[0] ?? "")).toEqual({ repo: "collod873/Lumaria", number: "811", kind: "first-step" });
    expect(filed()[0]).toContain("> The kit's address map");
    expect(calls()).toContainEqual(["api", "repos/collod873/design-kit/issues/901", "--jq", ".id"]);
    expect(calls()).toContainEqual(["api", "--method", "POST", "repos/collod873/Lumaria/issues/811/dependencies/blocked_by", "-F", "issue_id=4242"]);
    expect(calls()).toContainEqual(["api", "--method", "POST", "repos/collod873/Lumaria/issues/811/sub_issues", "-F", "sub_issue_id=4242"]);
    expect(ticketComments().at(-1)).toBe(`The builder of #811 parked it, blocked by collod873/design-kit#901: ${reason}`);
    expect(marked()).toEqual(["811 building", "811 waiting"]);
    expect(landed()).toEqual([]);
    expect(handed()).toHaveLength(1);
  });

  it("builds on when every first step it filed closed before it was parked, where Mezzanine#2022 sat waiting on design-kit#328, closed nine minutes earlier (#1602)", () => {
    const { run, ticketComments, marked, handed } = fixing({ calledFrom: CALLER, answer: { outcome: "owned", repo: "collod873/design-kit", reason: "the fix starts in design-kit", tickets: [KIT_STEP] }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1", filedState: "CLOSED" });

    run();
    expect(marked().slice(0, 3)).toEqual(["811 building", "811 waiting", "811 building"]);
    expect(ticketComments()).toContainEqual(expect.stringMatching(/^Every ticket the builder of #811 filed and waits on has closed: .*#811 builds now/));
    expect(handed().join("\n")).toContain("https://github.com/collod873/design-kit/issues/901 is closed already");
  });

  it("hands back a first step named for its own repo, or for no repo, filing nothing", () => {
    const own = fixing({ calledFrom: CALLER, answer: { outcome: "owned", repo: "collod873/Lumaria", reason: "the fix starts here", tickets: [KIT_STEP] }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });
    const none = fixing({ calledFrom: CALLER, answer: { outcome: "owned", reason: "the fix starts elsewhere", tickets: [KIT_STEP] }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    expect(own.run().status).toBe(1);
    expect(own.filed()).toEqual([]);
    expect(own.handed()[1]).toContain("collod873/Lumaria is this ticket's own repo");
    expect(none.run().status).toBe(1);
    expect(none.filed()).toEqual([]);
    expect(none.handed()[1]).toContain("names the repo that owns its first step as `repo`");
  });

  it("hands back a first step named for an archived repo, filing nothing, where #501 of agent-skills stopped on the owner with filed 0 of 1 tickets in the archived dotfiles", () => {
    const { run, filed, handed, ticketComments } = fixing({ calledFrom: CALLER, answer: { outcome: "owned", repo: "collod873/dotfiles", reason: "the alias lives in dotfiles", tickets: [KIT_STEP] }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1", archived: ["collod873/dotfiles"] });

    expect(run().status).toBe(1);
    expect(filed()).toEqual([]);
    expect(handed()[1]).toContain("collod873/dotfiles is archived");
    expect(ticketComments().join("\n")).not.toContain("to wait on");
  });

  it("tells a builder in a foreign tree to file a machine fault here, not to land it on the tree's main (#1143)", () => {
    const { run, handed } = fixing({ calledFrom: CALLER, claude: FIXES });

    expect(run().status).toBe(0);
    expect(handed()[0]).not.toContain("`bin/land` it first");
    expect(handed()[0]).toContain("file the fault as `tickets`");
    expect(handed()[0]).toContain("name the machine tickets already open for it as `on`");
  });

  const HOME_CALLER = "collod873/claude-workflow/.github/workflows/machine.yml@refs/heads/main";

  it("lands a `machine` answer on main when its caller file is in the machine's own repo, filing nothing, as this repo's own workflows do (#1215)", () => {
    const answers = [{ outcome: "machine", reason: "the reviewer read a renamed export as drift" }, { outcome: "code", reason: "built on the fix" }];
    const claude = `if [ "$CALL" = 1 ]; then ${MOVES_MAIN.trim()}; else ${FIXES.trim()}; printf '%s\\n' '${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess-fix", structured_output: answers[1] })}'; exit 0; fi\n`;
    const { run, filed, log, handed, landed } = fixing({ calledFrom: HOME_CALLER, repo: "collod873/claude-workflow", answer: answers[0], claude });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(handed()[0]).toContain("`bin/land`");
    expect(filed()).toEqual([]);
    expect(log("--format=%s")).toContain("Land the reviewer fix #811 needed");
    expect(landed()).toHaveLength(1);
  });


  it("parks a foreign tree's ticket on the open machine tickets its builder names as `on`, filing none, where agent-skills#408's second builder had to file #1633 to answer (#1633)", () => {
    const reason = "#1631 and #1632 are still open";
    const { run, filed, ticketComments, marked, calls } = fixing({ calledFrom: CALLER, answer: { outcome: "machine", reason, on: [1631, 1632] }, claude: FIXES });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(filed()).toEqual([]);
    expect(calls()).toContainEqual(["issue", "view", "https://github.com/collod873/claude-workflow/issues/1631", "--json", "state", "--jq", ".state"]);
    expect(calls()).toContainEqual(["api", "repos/collod873/claude-workflow/issues/1631", "--jq", ".id"]);
    expect(calls()).toContainEqual(["api", "repos/collod873/claude-workflow/issues/1632", "--jq", ".id"]);
    expect(ticketComments().at(-1)).toBe(`The builder of #811 parked it, blocked by collod873/claude-workflow#1631, collod873/claude-workflow#1632: ${reason}`);
    expect(marked()).toEqual(["811 building", "811 waiting"]);
  });

  it("hands back a foreign tree's `machine` answer naming a machine ticket that has closed, parking nothing (#1633)", () => {
    const { run, filed, marked, handed } = fixing({ calledFrom: CALLER, answer: { outcome: "machine", reason: "#1631 is still open", on: [1631] }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1", filedState: "CLOSED" });

    expect(run().status).toBe(1);
    expect(filed()).toEqual([]);
    expect(marked()).not.toContain("811 waiting");
    expect(handed()[1]).toContain("collod873/claude-workflow#1631 is closed already");
  });

  it("hands back a `machine` answer from a foreign tree that files no ticket (#1143)", () => {
    const { run, filed, handed, marked } = fixing({ calledFrom: CALLER, answer: { outcome: "machine", reason: "the check has no database" }, claude: SPENT_BY_THE_THIRD_ROUND, stageMinutes: "1" });

    expect(run().status).toBe(1);
    expect(filed()).toEqual([]);
    expect(marked()).not.toContain("811 waiting");
    expect(handed()[1]).toContain("files the machine's fault as one ticket or more in `tickets`");
  });


  it("hands a fresh session the ticket again with the red when resuming its own session fails", () => {
    const resumeFails = 'if printf \'%s\\n\' "$@" | grep -qx -- --resume; then printf \'No conversation found\\n\' >&2; exit 1; fi\n';
    const { run, handed } = fixing({ claude: resumeFails + FIXES_EACH_ROUND, check: FULL_CHECK_RED_ONCE });

    expect(run().status).toBe(0);
    expect(handed().at(-2)).toContain("never the owner");
    expect(handed().at(-2)).toContain("OTHER-TEST-BROKE in src/stops.test.ts");
  });

  it("names in its log why the session of its last run was refused before it starts fresh (#1180)", () => {
    const resumeFails = 'if printf \'%s\\n\' "$@" | grep -qx -- --resume; then printf \'No conversation found with session ID: sess-built\\n\' >&2; exit 1; fi\n';
    const { run } = fixing({ claude: resumeFails + FIXES, savedSession: "sess-built" });

    const result = run();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("fix: #811 could not resume its builder's session sess-built, so it starts fresh: the builder ended 1: No conversation found with session ID: sess-built");
  });


  it("calls the owner and closes nothing when its own model call fails twice (#862)", () => {
    const { run, closes, ticketComments, marked } = fixing({ claude: "printf 'the model overloaded\\n' >&2\nexit 1\n" });

    expect(run().status).toBe(1);
    expect(closes()).toEqual([]);
    expect(marked()).toContain("811 stuck");
    expect(ticketComments().at(-1)).toContain("the model overloaded");
  });

});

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

describe("the builder builds an App-opened ticket only as a follow-up a stage wrote, never for its spec alone (#1022, #1509)", () => {
  const APP = "collod873-machine[bot]";

  it("stops a ticket the App opened with no parent link or marker line, before its builder runs anything", () => {
    const scenario = fixing({ claude: FIXES, opener: APP });

    const result = scenario.run("811");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("#811");
    expect(result.stderr).toContain("as no follow-up the machine builds");
    expect(scenario.handed()).toEqual([]);
    expect(scenario.marked()).toEqual([]);
  });

  it("builds the owner's own ticket under no spec, as before", () => {
    const { run, handed } = fixing({ claude: FIXES });

    expect(run("811").status).toBe(0);
    expect(handed()).toHaveLength(2);
  });
});

describe("bin/fix stops at a mark GitHub refused, so it hires no model on a ticket whose labels lag (#1107)", () => {
  it("ends red at the building mark, naming the stage, the label and the ticket, and hires, posts and marks nothing after it", () => {
    const { run, marked, handed, calls } = fixing({ claude: FIXES, markRefusal: "mark: #811 not labelled building: HTTP 403: Resource not accessible by integration" });

    const { status, stderr } = run("811");

    expect(status).toBe(1);
    expect(stderr).toContain("fix: bin/mark #811 building ended non-zero, so nothing after it is posted, closed, marked or hired\n");
    expect(marked()).toEqual(["811 building"]);
    expect(handed()).toEqual([]);
    expect(calls().filter((args) => args[0] === "issue" && args[1] !== "view")).toEqual([]);
  });
});

describe("bin/fix reads its ticket, its labels and its comments before it marks anything, and ends red at a read that fails (#1112)", () => {
  const READS = [
    { read: "its ticket", unreadable: '*"issue view"*', line: "#811 could not be read, so no label changed and no model was hired" },
    { read: "the log directory", gitUnreadable: '*"--git-common-dir"*', line: "the log directory could not be named by git, so no model was hired" },
    { read: "its ticket's comments", unreadable: '*"issues/811/comments"*', line: "the comments on #811 could not be read, so nothing is marked" },
  ];

  it.each(READS)("ends red at unread naming $read, marking, posting and hiring nothing", ({ line, ...reads }) => {
    const unread = fixing({ claude: FIXES, ...reads });

    expect(unread.run()).toMatchObject({ status: 1, stderr: `fix: ${line}\n` });
    untouched(unread);
  });

});

describe("bin/fix opens through the one stage opening (#1117)", () => {
  for (const held of HELD) {
    it(`ends green in one line on a ticket marked ${held}, and changes no label and hires no model (#1166)`, () => {
      const stopped = fixing({ claude: FIXES, labels: ["ticket", held] });

      expect(stopped.run("811")).toEqual({ status: 0, stdout: `fix: #811 is marked ${held}, so no label changed and no model was hired\n`, stderr: "" });
      untouched(stopped);
    });
  }

  it("refuses an unadmitted ticket after the stuck rule, so a stopped ticket stays green", () => {
    const { run, marked } = fixing({ claude: FIXES, opener: "collod873-machine[bot]", labels: ["ticket", "stuck"] });

    expect(run("811")).toMatchObject({ status: 0, stderr: "" });
    expect(marked()).toEqual([]);
  });
});

describe("the builder builds another repo's checkout from this repo's bin/ (#1134)", () => {
  const READIED = '{ "setup": "touch ../readied", "steps": {} }\n';
  const SEES_READIED = "[ -e ../readied ] && printf 'readied\\n' >>../hired-readied\n";
  const COMMITLINTED = { "commitlint.config.js": "export default { extends: ['@commitlint/config-conventional'] };\n" };

  it("readies the tree with its contract's setup before the hire, and judges it and calls gh from that tree", () => {
    const { run, session, ranIn, landed, marked } = fixing({ contract: READIED, claude: `${SEES_READIED}${FIXES}` });

    const result = run("811");

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(session, "..", "hired-readied"), "utf8")).toBe("readied\n");
    expect(ranIn()).toEqual(expect.arrayContaining([`gh ${realpathSync(session)}`, `check ${realpathSync(session)}`, `claude ${realpathSync(session)}`]));
    expect(ranIn().every((line) => line.endsWith(realpathSync(session)))).toBe(true);
    expect(marked()).toEqual(["811 building", "811 checking"]);
    expect(landed()).toHaveLength(1);
  });

  it("runs the tree's setup, its check and its builder's commands on the Node and package manager the tree pins, and itself and the builder's node launcher on the machine's own Node (#1138)", () => {
    const pinned = { node: "printf 'v20.0.0\\n'\n", pnpm: "printf 'pnpm %s\\n' \"$*\" >>../pinned-ran\n" };
    const sees = (who: string) => `printf '${who} %s %s\\n' "$(node --version)" "$(command -v pnpm >/dev/null && echo pnpm)" >>../pinned-ran\n`;
    const { run, session } = fixing({ contract: '{ "setup": "pnpm install --frozen-lockfile && node --version >>../pinned-ran", "steps": {} }\n', claude: `${sees("builder")}${FIXES}`, check: `${sees("check")}${CHECK_PASSES}`, treePath: pinned, nodeLauncher: true });

    const result = run("811");

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(session, "..", "pinned-ran"), "utf8").trim().split("\n")).toEqual(["pnpm install --frozen-lockfile", "v20.0.0", `launcher ${process.version}`, "builder v20.0.0 pnpm", "check v20.0.0 pnpm", `launcher ${process.version}`]);
  });

  it("calls the owner and hires no one when its contract's setup fails", () => {
    const { run, handed, marked, ticketComments } = fixing({ contract: '{ "setup": "echo no lockfile >&2; exit 3", "steps": {} }\n', claude: FIXES });

    expect(run("811").status).toBe(1);
    expect(handed()).toEqual([]);
    expect(marked()).toEqual(["811 building", "811 stuck"]);
    expect(ticketComments()).toEqual([expect.stringContaining("its tree's setup failed: no lockfile")]);
  });

  it("writes a build commit the repo's commitlint accepts when the repo carries one", () => {
    const { run, log, handed } = fixing({ onMain: COMMITLINTED, claude: FIXES });

    expect(run("811").status).toBe(0);
    expect(log("-1", "--format=%s")).toBe("feat: build #811 as its builder");
    expect(handed()[0]).toContain("commitlint");
  });

  it("writes a review commit the repo's commitlint accepts when the repo carries one", () => {
    const { run, log } = fixing({ onMain: COMMITLINTED, claude: FIXES, reviewer: REVIEWER_FIXES });

    expect(run().status).toBe(0);
    expect(log("-1", "--format=%s")).toBe("fix: review #811 as its reviewer");
  });

  it("keeps this repo's messages, and tells its builder nothing of commitlint, when the repo carries none", () => {
    const { run, log, handed } = fixing({ claude: FIXES });

    expect(run("811").status).toBe(0);
    expect(log("-1", "--format=%s")).toBe("Build #811 as its builder");
    expect(handed()[0]).not.toContain("commitlint");
  });
});

describe("the builder's check still tells hooks it runs on GitHub, without vitest's annotation reporter (#1587)", () => {
  it("keeps GITHUB_ACTIONS set, but not to the true that turns vitest's annotations on", async () => {
    const was = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = "true";
    try {
      const red = await checkedBy(`echo "$GITHUB_ACTIONS"`);
      expect(red?.verdict).not.toBe("");
      expect(red?.verdict).not.toBe("true");
    } finally {
      if (was === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = was;
    }
  });
});
