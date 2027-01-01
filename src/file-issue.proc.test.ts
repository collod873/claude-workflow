import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { filing, misshapenSpec, wellFormedBug, wellFormedTicket } from "./file-issue.part.ts";
import { filedAs, wellFormedNote, wellFormedSpec } from "./scenarios.ts";
import { why } from "./ticket-shape.ts";

const URL = "https://github.com/collod873/claude-workflow/issues/700";
const PAGE = "[sessions](https://github.com/collod873/transcripts/blob/main/issues/claude-workflow-700.md)";
const LOOKS = `case "$*" in\n  *"issue list"*) printf '[]\\n'; exit 0 ;;\n  *contents/*) printf 'gh: Not Found (HTTP 404)\\n' >&2; exit 1 ;;\nesac\n`;
const RECORDS = `${LOOKS}python3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@" >>"$PWD/gh-argv"\nprintf '%s\\n' ${URL}\n`;
const REFUSES = `${LOOKS}printf 'nothing filed\\n' >&2\nexit 1\n`;
const LACKS_TRIAL = (created: string) =>
  `case "$*" in\n  *"issue list"*"sonnet-builders"*) printf '0\\n'; exit 0 ;;\n  "label create sonnet-builders "*) ${created}; exit 0 ;;\n  "label create "*) exit 0 ;;\n  *"issue create"*"--label sonnet-builders"*) [ -e "$PWD/trial-label" ] || { printf "could not add label: 'sonnet-builders' not found\\n" >&2; exit 1; } ;;\nesac\n${RECORDS}`;
const UNSTAMPED = "file-issue: CLAUDE_CODE_SESSION_ID is empty, so the filing names no session\n";
const USAGE = "file-issue: usage: file-issue idea|look-into|build|bug|spec|owner --title <title> --body-file <path> [--new] [--repo <owner/name>] [--paused] [--blocked-by <[owner/name]#number>]...\n       file-issue add <number> --body-file <path> [--repo <owner/name>]";
const WAITS = "this repo is not enrolled: a build, bug or spec waits for a session to take it.\n";
const NOTE_CALL = ["idea", "--title", "What the audit found", "--body-file", "body.md"];
const SPEC_CALL = ["spec", "--title", "Leads and estimates", "--body-file", "body.md"];
const BUG_CALL = ["bug", "--title", "check-gate crashes on a contract with no steps", "--body-file", "body.md"];

const linked = (body: string, before = "") => (before === "" ? `${body.trimEnd()}\n\n${PAGE}\n\n` : body.replace(before, `${PAGE}\n\n${before}`));
const edit = (body: string) => ["issue", "edit", "700", "--body", body];

function ghSaw(repo: string): string[][] {
  if (!existsSync(join(repo, "gh-argv"))) return [];
  return readFileSync(join(repo, "gh-argv"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
}

function bodyOf(call: string[] | undefined, repo: string): string {
  const body = call?.[call.indexOf("--body") + 1];
  if (body === undefined) throw new Error(`no gh call with a --body in ${repo}`);
  return body;
}

const firstBody = (repo: string): string => bodyOf(ghSaw(repo)[0], repo);
const lastBody = (repo: string): string => bodyOf(ghSaw(repo).at(-1), repo);

describe("bin/file-issue files a ticket, or refuses it and files nothing (#662)", () => {
  it("files a well-formed ticket through src/post.ts and says where it landed", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedTicket, title: "Port the ticket shape into core/" });

    const result = run();

    expect(result).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: `${WAITS}${UNSTAMPED}` });
    expect(filedAs(ghSaw(repo))).toEqual({ title: "Port the ticket shape into core/", labels: ["ticket"], body: wellFormedTicket, then: [edit(linked(wellFormedTicket, "## Done when"))] });
  });

  it("files a bug labelled ticket and bug, so the machine builds it, and refuses one quoting no evidence as it refuses a ticket quoting no owner", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedBug });

    expect(run(BUG_CALL)).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: `${WAITS}${UNSTAMPED}` });
    expect(filedAs(ghSaw(repo))).toEqual({ title: "check-gate crashes on a contract with no steps", labels: ["ticket", "bug"], body: wellFormedBug, then: [edit(linked(wellFormedBug, "## Done when"))] });
    expect(filing({ gh: RECORDS, body: wellFormedNote }).run(BUG_CALL)).toMatchObject({
      status: 1,
      stderr: ["'## Why' quotes no evidence: it carries no \"...\" quote and no > quoted line from a log, a test or a Signal", "the body carries no '## Done when', so nothing says what done looks like", ""].join("\n"),
    });
  });

  it("files nothing for a misshapen body and names each defect on its own line", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedTicket.replace("## Why", "## Background") });

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("the body carries no '## Why', so nothing says what set this\n");
    expect(ghSaw(repo)).toEqual([]);
  });

  it("refuses a build whose '## Why' quotes nothing that set it", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedTicket.replace(/"[^"]+"/, "that a ticket is the only way in") });

    expect(run()).toMatchObject({ status: 1, stdout: "", stderr: "'## Why' quotes nothing that set this: it carries no \"...\" quote and no > quoted line\n" });
    expect(ghSaw(repo)).toEqual([]);
  });

  it("shows five lines of a body refused more ways than that, and keeps the rest and the count in a log it names", () => {
    const { repo, run } = filing({ gh: RECORDS, body: misshapenSpec });

    const result = run(["spec", "--title", "A spec", "--body-file", "body.md"]);

    expect(result.status).toBe(1);
    const said = result.stderr.trim().split("\n");
    expect(said).toHaveLength(5);
    expect(said[4]).toMatch(/^file-issue: \d+ refusals, 4 shown; nothing filed; log \S+\.log$/);
    const log = /log (\S+\.log)$/.exec(said[4] ?? "")?.[1] ?? "";
    const kept = readFileSync(join(repo, log), "utf8").trim().split("\n");
    expect(kept[0]).toMatch(/^\d+ refusals$/);
    expect(kept.length).toBeGreaterThan(5);
    expect(ghSaw(repo)).toEqual([]);
  });

  it("says what gh refused when the filing itself fails", () => {
    const { run } = filing({ gh: REFUSES, body: wellFormedTicket });

    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toBe("gh issue create failed: nothing filed\n");
  });

  it("refuses a kind it does not file, the machine's own ticket among them, and a call with no title, without reaching gh", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedTicket });

    expect(run(["judgement", "--title", "A judgement", "--body-file", "body.md"])).toMatchObject({
      status: 2,
      stderr: `${USAGE}\n`,
    });
    expect(run(["ticket", "--title", "A ticket", "--body-file", "body.md"])).toMatchObject({ status: 2, stderr: `${USAGE}\n` });
    expect(run(["build", "--body-file", "body.md"]).status).toBe(2);
    expect(ghSaw(repo)).toEqual([]);
  });

  it("files an idea as a note the same body could not file as a build, and labels it so nothing has to read it to know", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedNote });

    expect(run(NOTE_CALL)).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: UNSTAMPED });
    expect(filedAs(ghSaw(repo))).toEqual({ title: "What the audit found", labels: ["note"], body: wellFormedNote, then: [edit(linked(wellFormedNote))] });
    expect(run().stderr).toContain("the body carries no '## Done when'");
  });

  it("files a look-into as a note labelled research (#902)", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedNote });

    expect(run(["look-into", "--title", "What does the closer judge", "--body-file", "body.md"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(filedAs(ghSaw(repo))).toEqual({ title: "What does the closer judge", labels: ["note", "research"], body: wellFormedNote, then: [edit(linked(wellFormedNote))] });
  });

  it("files an owner step as a note labelled owner-step, so neither the builder nor the researcher picks it up (#1324)", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedNote });

    expect(run(["owner", "--title", "Set the Resend key on Railway", "--body-file", "body.md"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(filedAs(ghSaw(repo))).toMatchObject({ title: "Set the Resend key on Railway", labels: ["note", "owner-step"], body: wellFormedNote });
  });

  it("files a spec through src/post.ts and labels it spec (#965)", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedSpec });

    const result = run(["spec", "--title", "Give the slicer something to read", "--body-file", "body.md"]);

    expect(result).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: `${WAITS}${UNSTAMPED}` });
    expect(filedAs(ghSaw(repo))).toEqual({ title: "Give the slicer something to read", labels: ["spec"], body: wellFormedSpec, then: [edit(linked(wellFormedSpec, "## Solution"))] });
  });

  it("labels a repo's first spec since the Sonnet builders trial began sonnet-builders, and no later spec, so one spec judges Sonnet builders (#1647)", () => {
    const trialled = (count: number) => `case "$*" in\n  *"issue list"*"sonnet-builders"*) printf '${count}\\n'; exit 0 ;;\nesac\n${RECORDS}`;
    const first = filing({ gh: trialled(0), body: wellFormedSpec });
    const later = filing({ gh: trialled(1), body: wellFormedSpec });

    expect(first.run(["spec", "--title", "A spec", "--body-file", "body.md"]).status).toBe(0);
    expect(later.run(["spec", "--title", "A spec", "--body-file", "body.md"]).status).toBe(0);
    expect(filedAs(ghSaw(first.repo)).labels).toEqual(["spec", "sonnet-builders"]);
    expect(filedAs(ghSaw(later.repo)).labels).toEqual(["spec"]);
  });

  it("creates sonnet-builders in a repo that lacks it, its description inside GitHub's 100 characters, so a repo's first spec files (#1686)", () => {
    const { repo, run } = filing({ gh: LACKS_TRIAL(`[ \${#7} -le 100 ] || { printf 'HTTP 422: description is too long (maximum is 100 characters)\\n' >&2; exit 1; }; : >"$PWD/trial-label"`), body: wellFormedSpec });

    expect(run(["spec", "--title", "A spec", "--body-file", "body.md"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(filedAs(ghSaw(repo)).labels).toEqual(["spec", "sonnet-builders"]);
  });

  it("names GitHub's refusal of a missing label's creation, not only that the label is missing (#1686)", () => {
    const { run } = filing({ gh: LACKS_TRIAL(`printf 'HTTP 403: Resource not accessible by integration\\n' >&2; exit 1`), body: wellFormedSpec });

    expect(run(["spec", "--title", "A spec", "--body-file", "body.md"])).toMatchObject({ status: 1, stderr: expect.stringContaining("HTTP 403: Resource not accessible by integration") });
  });

  it("files a spec, stamping the session id under '## Problem Statement' as a ticket's is stamped under '## Why', and links its sessions page beside it", () => {
    const stamped = filing({ gh: RECORDS, body: wellFormedSpec, sessionId: "sess-abc" });

    const result = stamped.run(["spec", "--title", "A spec", "--body-file", "body.md"]);

    expect(result).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: WAITS });
    const problemStatement = (posted: string) => posted.slice(posted.indexOf("## Problem Statement"), posted.indexOf("## Solution"));
    expect(problemStatement(firstBody(stamped.repo)).trim().split("\n").at(-1)).toBe("Session: `sess-abc`");
    expect(problemStatement(lastBody(stamped.repo)).trim().split("\n").at(-1)).toBe(`Session: \`sess-abc\` · ${PAGE}`);
  });

  it("asks an idea for its '## Why' by name", () => {
    const { repo, run } = filing({ gh: RECORDS, body: "Four proposals, with no heading over them.\n" });

    expect(run(NOTE_CALL)).toMatchObject({ status: 1, stderr: "the body carries no '## Why', so nothing says why this was worth keeping\n" });
    expect(ghSaw(repo)).toEqual([]);
  });

  it("stamps the session id from CLAUDE_CODE_SESSION_ID as the last line of '## Why', links the sessions page beside it once the number is known, and adds nothing once both are there", () => {
    const stamped = filing({ gh: RECORDS, body: wellFormedTicket, sessionId: "sess-abc" });

    const result = stamped.run();

    expect(result).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: WAITS });
    expect(why(firstBody(stamped.repo)).split("\n").at(-1)).toBe("Session: `sess-abc`");
    const posted = lastBody(stamped.repo);
    expect(why(posted).split("\n").at(-1)).toBe(`Session: \`sess-abc\` · ${PAGE}`);

    const untouched = filing({ gh: RECORDS, body: posted, sessionId: "sess-abc" });
    untouched.run();

    expect(ghSaw(untouched.repo)).toHaveLength(1);
    expect(firstBody(untouched.repo)).toBe(posted);
  });

  it("names no session on stderr when CLAUDE_CODE_SESSION_ID is unset or empty, filing the body unchanged either way and linking the sessions page on its own line", () => {
    const unset = filing({ gh: RECORDS, body: wellFormedTicket });

    const unsetResult = unset.run();

    expect(unsetResult).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(unsetResult.stderr).toMatch(/names no session/);
    expect(filedAs(ghSaw(unset.repo))).toEqual({ title: "A ticket the machine can build", labels: ["ticket"], body: wellFormedTicket, then: [edit(linked(wellFormedTicket, "## Done when"))] });
    expect(why(lastBody(unset.repo)).split("\n").at(-1)).toBe(PAGE);

    const empty = filing({ gh: RECORDS, body: wellFormedTicket, sessionId: "" });

    const emptyResult = empty.run();

    expect(emptyResult).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(emptyResult.stderr).toMatch(/names no session/);
  });
});

const LISTED = `[{"number":412,"title":"Stop hook flags VALUES edits as leftovers","labels":[{"name":"ticket"},{"name":"stuck"}]},{"number":9,"title":"Unrelated chore","labels":[]}]`;
const MATCHING = `case "$*" in\n  *"issue list"*) printf '%s\\n' '${LISTED}'; exit 0 ;;\n  *"issue view"*) printf 'OPEN\\n'; exit 0 ;;\n  *contents/*) printf 'machine.yml\\n'; exit 0 ;;\nesac\n${RECORDS}`;
const SAME_JOB = ["bug", "--title", "Stop hook keeps flagging VALUES edits", "--body-file", "body.md"];

describe("bin/file-issue reads the open issues first, so the same job is not filed twice", () => {
  it("files nothing on a title that may be the same job, lists it with its held label, and says how to go on", () => {
    const { repo, run } = filing({ gh: MATCHING, body: wellFormedBug });

    const result = run(SAME_JOB);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('#412 ticket [stuck] "Stop hook flags VALUES edits as leftovers"');
    expect(result.stderr).not.toContain("#9");
    expect(result.stderr).toContain("file-issue add <number>");
    expect(ghSaw(repo)).toEqual([]);
  });

  it("files a different job with --new and says the enrolled repo builds it now", () => {
    const { repo, run } = filing({ gh: MATCHING, body: wellFormedBug, sessionId: "sess-abc" });

    const result = run([...SAME_JOB, "--new"]);

    expect(result).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: "this repo is enrolled: a build, bug or spec starts the moment it is filed.\n" });
    expect(filedAs(ghSaw(repo)).labels).toEqual(["ticket", "bug"]);
  });

  it("puts new evidence on an open issue as a comment with add", () => {
    const { repo, run } = filing({ gh: MATCHING, body: "Seen again on agent-hooks.\n" });

    expect(run(["add", "412", "--body-file", "body.md"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(ghSaw(repo)).toEqual([["issue", "comment", "412", "--body", "Seen again on agent-hooks.\n"]]);
  });

});

const RECORDS_REPO = `printf '%s\\n' "\${GH_REPO:-}" >>"$PWD/gh-repo"\ncase "$*" in *"issue view"*) printf 'OPEN\\n'; exit 0 ;; esac\n${RECORDS}`;
const reposSaw = (repo: string) => [...new Set(readFileSync(join(repo, "gh-repo"), "utf8").trim().split("\n"))];

describe("bin/file-issue files on the repo it is run in, not the one GH_REPO names (#1628)", () => {
  it("files in the clone's own repo when the runner's GH_REPO names another", () => {
    const { repo, run } = filing({ gh: RECORDS_REPO, body: wellFormedTicket, origin: "https://github.com/collod873/design-kit.git", ghRepo: "collod873/Mezzanine" });

    expect(run()).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(reposSaw(repo)).toEqual(["collod873/design-kit"]);
  });

  it("files where --repo says, over both GH_REPO and the clone's remote, add included", () => {
    const { repo, run } = filing({ gh: RECORDS_REPO, body: wellFormedTicket, origin: "git@github.com:collod873/design-kit.git", ghRepo: "collod873/Mezzanine" });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--repo", "collod873/agent-skills"])).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: `agent-skills is not enrolled: a build, bug or spec waits for a session to take it.\n${UNSTAMPED}` });
    expect(run(["add", "412", "--repo", "collod873/agent-skills", "--body-file", "body.md"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(reposSaw(repo)).toEqual(["collod873/agent-skills"]);
  });

  it("refuses a --repo that is not owner/name without reaching gh", () => {
    const { repo, run } = filing({ gh: RECORDS_REPO, body: wellFormedTicket });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--repo", "design-kit"])).toMatchObject({ status: 2, stderr: `${USAGE}\n` });
    expect(existsSync(join(repo, "gh-repo"))).toBe(false);
  });
});

describe("bin/file-issue --repo files from a folder outside any git repo (#1883)", () => {
  it("files on the named repo, and add comments on it", () => {
    const { repo, run } = filing({ gh: RECORDS_REPO, body: wellFormedTicket, cloned: false });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--repo", "collod873/agent-skills"])).toMatchObject({ status: 0, stdout: `${URL}\n`, stderr: `agent-skills is not enrolled: a build, bug or spec waits for a session to take it.\n${UNSTAMPED}` });
    expect(run(["add", "412", "--repo", "collod873/agent-skills", "--body-file", "body.md"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(ghSaw(repo).at(-1)).toEqual(["issue", "comment", "412", "--body", wellFormedTicket]);
    expect(reposSaw(repo)).toEqual(["collod873/agent-skills"]);
  });

  it("prints a refused filing's refusals and names the log that keeps the rest", () => {
    const { repo, run } = filing({ gh: RECORDS, body: misshapenSpec, cloned: false });

    const { status, stderr } = run([...SPEC_CALL, "--repo", "collod873/agent-skills"]);

    expect(status).toBe(1);
    expect(stderr).toContain("the body carries no '## Problem Statement'");
    const log = /nothing filed; log (\/\S+\.log)$/.exec(stderr.trim())?.[1] ?? "";
    expect(readFileSync(log, "utf8").trim().split("\n").length).toBeGreaterThan(5);
    expect(ghSaw(repo)).toEqual([]);
  });

  it("files nothing without --repo and says to pass it, even when GH_REPO names a repo", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedTicket, ghRepo: "collod873/Mezzanine", cloned: false });

    expect(run()).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("file-issue: nothing filed; no git repo here names where to file, so pass --repo <owner/name>\n") });
    expect(ghSaw(repo)).toEqual([]);
  });
});

describe("bin/file-issue --help runs no gh, since gh writes its state under HOME on a first run and --help writes nothing (#1581)", () => {
  it("prints its help without calling gh", () => {
    const { repo, run } = filing({ gh: `printf 'called\\n' >>"$PWD/gh-argv"\nexit 0\n`, body: wellFormedTicket });

    const result = run(["--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(USAGE);
    expect(existsSync(join(repo, "gh-argv"))).toBe(false);
  });

  it("opens on what it does, since tools shows each tool by its help's first prose line (#1620)", () => {
    const { run } = filing({ gh: "exit 1\n", body: wellFormedTicket });

    const [opening, usage] = run(["--help"]).stdout.split("\n");

    expect(opening).toBe("file-issue: file a GitHub issue of one kind (idea, look-into, build, bug, spec, owner) on the repo you're in.");
    expect(usage).toBe(USAGE.split("\n")[0]);
  });

  it("says --repo files on the named repo over the clone's remote and GH_REPO", () => {
    const { run } = filing({ gh: "exit 1\n", body: wellFormedTicket });

    expect(run(["--help"]).stdout).toMatch(/^--repo <owner\/name>: /m);
  });
});

const BLOCKERS = `case "$*" in\n  "api repos/collod873/Mezzanine/issues/2419 "*) printf '901 open\\n'; exit 0 ;;\n  "api repos/collod873/claude-workflow/issues/12 "*) printf '902 closed\\n'; exit 0 ;;\n  "api repos/collod873/claude-workflow/issues/13 "*) printf 'gh: Not Found (HTTP 404)\\n' >&2; exit 1 ;;\nesac\n${RECORDS}`;
const CLAUDE_WORKFLOW = "https://github.com/collod873/claude-workflow.git";
const blockedBy = (id: string) => ["api", "--method", "POST", "repos/collod873/claude-workflow/issues/700/dependencies/blocked_by", "-F", `issue_id=${id}`];

describe("bin/file-issue spec --blocked-by files a spec that waits in line behind other issues, in any repo (#1675)", () => {
  it("files it labelled waiting, links it blocked by each, and only then labels it spec, so the wake sees waiting and starts nothing", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    expect(run([...SPEC_CALL, "--blocked-by", "collod873/Mezzanine#2419", "--blocked-by", "#12"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["waiting"]);
    expect(then.slice(1)).toEqual([blockedBy("901"), blockedBy("902"), ["issue", "edit", "700", "--add-label", "spec"]]);
  });

  it("files it labelled spec at once, still linked, when every blocker is already closed", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    expect(run([...SPEC_CALL, "--blocked-by", "12"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["spec"]);
    expect(then.slice(1)).toEqual([blockedBy("902")]);
  });

  it("creates the spec label in a repo that lacks it, since gh issue edit refuses an unknown label, and labels the parked spec again", () => {
    const lacksSpec = `case "$*" in\n  "issue edit 700 --add-label spec") [ -e "$PWD/spec-label" ] || { printf "failed to update ${URL}: 'spec' not found\\n" >&2; exit 1; } ;;\n  "label create spec "*) : >"$PWD/spec-label" ;;\nesac\n${BLOCKERS}`;
    const { repo, run } = filing({ gh: lacksSpec, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    expect(run([...SPEC_CALL, "--blocked-by", "collod873/Mezzanine#2419"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    expect(filedAs(ghSaw(repo)).then.slice(2).map((call) => call.slice(0, 4))).toEqual([["label", "create", "spec", "--color"], ["issue", "edit", "700", "--add-label"]]);
  });

  it("files nothing when a blocker cannot be read", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    expect(run([...SPEC_CALL, "--blocked-by", "#12", "--blocked-by", "#13"])).toMatchObject({ status: 1, stdout: "", stderr: "collod873/claude-workflow#13 could not be read, so nothing is filed\n" });
    expect(ghSaw(repo)).toEqual([]);
  });

  it("refuses a blocker that names no issue, filing nothing", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    expect(run([...SPEC_CALL, "--blocked-by", "collod873/Mezzanine2419"])).toMatchObject({ status: 2, stderr: `${USAGE}\n` });
    expect(ghSaw(repo)).toEqual([]);
  });
});

const TRIAL_OPEN = `case "$*" in\n  *"issue list"*"sonnet-builders"*) printf '0\\n'; exit 0 ;;\nesac\n${BLOCKERS}`;

describe("bin/file-issue build and bug --blocked-by file a ticket that waits in line behind other issues, so a batch filed at once starts in order (#1722)", () => {
  it("files a build labelled waiting, links it blocked by each, and only then labels it ticket, never sonnet-builders, so the wake sees waiting and starts nothing", () => {
    const { repo, run } = filing({ gh: TRIAL_OPEN, body: wellFormedTicket, origin: CLAUDE_WORKFLOW });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--blocked-by", "collod873/Mezzanine#2419", "--blocked-by", "#12"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["waiting"]);
    expect(then.slice(1)).toEqual([blockedBy("901"), blockedBy("902"), ["issue", "edit", "700", "--add-label", "ticket"]]);
  });

  it("files a bug labelled bug and waiting, then labels it ticket once linked", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedBug, origin: CLAUDE_WORKFLOW });

    expect(run([...BUG_CALL, "--blocked-by", "collod873/Mezzanine#2419"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["bug", "waiting"]);
    expect(then.slice(1)).toEqual([blockedBy("901"), ["issue", "edit", "700", "--add-label", "ticket"]]);
  });

  it("files a build labelled ticket at once, still linked, when every blocker is already closed", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedTicket, origin: CLAUDE_WORKFLOW });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--blocked-by", "#12"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["ticket"]);
    expect(then.slice(1)).toEqual([blockedBy("902")]);
  });
});

const ENROLLED_BLOCKERS = `case "$*" in\n  *contents/*) printf 'machine.yml\\n'; exit 0 ;;\nesac\n${BLOCKERS}`;

describe("bin/file-issue --paused files a build, bug or spec already paused, so no wake queued by its opening starts it", () => {
  it("files a spec labelled spec and paused in the one create, labelling nothing after", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    expect(run([...SPEC_CALL, "--paused"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["spec", "paused"]);
    expect(then.slice(1)).toEqual([]);
  });

  it("files a parked build labelled waiting and paused, still labelling it ticket once linked", () => {
    const { repo, run } = filing({ gh: BLOCKERS, body: wellFormedTicket, origin: CLAUDE_WORKFLOW });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--paused", "--blocked-by", "collod873/Mezzanine#2419"])).toMatchObject({ status: 0, stdout: `${URL}\n` });
    const { labels, then } = filedAs(ghSaw(repo));
    expect(labels).toEqual(["waiting", "paused"]);
    expect(then.slice(1)).toEqual([blockedBy("901"), ["issue", "edit", "700", "--add-label", "ticket"]]);
  });

  it("says a paused filing in an enrolled repo waits until paused is taken off, never that it starts now (#1808)", () => {
    const { run } = filing({ gh: ENROLLED_BLOCKERS, body: wellFormedSpec, origin: CLAUDE_WORKFLOW });

    const { stderr } = run([...SPEC_CALL, "--paused"]);

    expect(stderr).toContain("claude-workflow: filed `paused`, so it waits until `paused` is taken off.\n");
    expect(stderr).not.toContain("starts the moment");
  });

  it("says a filing behind an open blocker waits for its blockers, and one behind only closed blockers starts now (#1808)", () => {
    const { run } = filing({ gh: ENROLLED_BLOCKERS, body: wellFormedTicket, origin: CLAUDE_WORKFLOW });

    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--blocked-by", "collod873/Mezzanine#2419"]).stderr).toContain("claude-workflow: filed `waiting`, so it waits for its blockers to close.\n");
    expect(run(["build", "--title", "A ticket", "--body-file", "body.md", "--blocked-by", "#12"]).stderr).toContain("claude-workflow is enrolled: a build, bug or spec starts the moment it is filed.\n");
  });

  it("refuses --paused on an idea, filing nothing", () => {
    const { repo, run } = filing({ gh: RECORDS, body: wellFormedNote });

    expect(run([...NOTE_CALL, "--paused"])).toMatchObject({ status: 1, stderr: "--paused holds only a build, bug or spec, so this note is not filed\n" });
    expect(ghSaw(repo)).toEqual([]);
  });
});
