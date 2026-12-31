import { describe, expect, it } from "vitest";
import { MACHINE } from "./spelled.ts";
import { bare, checkJobRule, ci, CI_ON_EVERY_PR, DEPLOY, ENROLLED as REPO, enrolling, home, HOME, caller, ENROLLED_REVIEW, HELD_FOR_CHECK, OFFER, stale } from "./enrol.part.ts";
import { PC_RUNS_ON } from "./scenarios.ts";

const CALLER = caller();
const STALE = stale();

describe("bin/enrol drops the review main required, since the reviewer lands what it reviews in the run that built it (ADR-0012)", () => {
  const CHECK_RULES = [
    { type: "pull_request", ruleset_id: 7 },
    { type: "required_status_checks", ruleset_id: 7, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "check" }] } },
  ];
  const REVIEW_RULESET = { type: "required_status_checks", ruleset_id: 8, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: ENROLLED_REVIEW }] } };
  const SHARED = [{ type: "pull_request", ruleset_id: 7 }, { type: "required_status_checks", ruleset_id: 7, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "check" }, { context: ENROLLED_REVIEW }] } }];
  const enrolled = (rules: ReturnType<typeof bare>["rules"]) => bare({ rules, allow_auto_merge: true, files: { ".github/workflows/ci.yml": ci(), ".github/workflows/machine.yml": CALLER.replace("workflows: [CI]\n", "workflows: [Gate]\n") } });

  it.each([
    ["deletes the review's own ruleset", [...CHECK_RULES, REVIEW_RULESET]],
    ["drops the review from the ruleset it shares with check", SHARED],
  ])("%s, keeping main held for check through a PR", (_, rules) => {
    const { run, held } = enrolling(enrolled(rules));

    expect(run()).toMatchObject({ status: 0, stderr: "" });
    const after = held();
    expect(JSON.stringify(after.rules)).not.toContain(ENROLLED_REVIEW);
    expect(after.rules.filter(({ ruleset_id }) => ruleset_id === 7).map(({ type }) => type).sort()).toEqual(["pull_request", "required_status_checks"]);
    expect(JSON.stringify(after.rules)).toContain('"context":"check"');
  });
});

const HELD_OFF_THE_PC = [
  "name: Gate",
  "on:",
  "  pull_request:",
  "jobs:",
  "  check:",
  `    if: \${{ !(github.event.sender.login == '${MACHINE}') }}`,
  "    runs-on: ubuntu-latest",
  "    services:",
  "      postgres:",
  "        image: postgres:16",
  "        ports:",
  '          - "5432:5432"',
  "          - 6379",
  "    steps:",
  "      - run: pnpm check",
  "  machine:",
  "    uses: collod873/claude-workflow/.github/workflows/tickets.yml@main",
  "",
].join("\n");

describe("bin/enrol says what a repo needs before its jobs suit this PC's runners, and how to move them (#1270)", () => {

  it("names each job left on GitHub's runners, a check that skips check's slots and a pinned host port, then offers bin/runner", () => {
    const { run } = enrolling(bare({ files: { ".github/workflows/ci.yml": HELD_OFF_THE_PC, ".github/workflows/deploy.yml": DEPLOY } }));

    const result = run();

    expect(result.status).toBe(0);
    expect(result.stdout.split("\n").slice(1)).toEqual([
      `enrol: ${REPO} needs 3 changes for PC runners:`,
      `- ci.yml's check job runs on ubuntu-latest, not ${PC_RUNS_ON}, so it stays on GitHub's runners`,
      "- ci.yml's check job runs its check without check, so it skips the PC's check slots",
      "- ci.yml's check job pins host port 5432 for postgres, which two PC runners cannot share",
      ...OFFER.split("\n"),
    ]);
  });

});

const LANDED = { rules: HELD_FOR_CHECK, allow_auto_merge: true };
const TWO_JOBS = CI_ON_EVERY_PR.replace("jobs:\n", "jobs:\n  lint: # kept as written\n    runs-on: 'ubuntu-latest'\n    steps:\n      - run: npm run lint\n");
const RULED_TWO_JOBS = TWO_JOBS.replace("  check:\n", ["  check:", ...checkJobRule(), ""].join("\n"));
const SHIP_GATED_RULE = [
  `    name: "\${{ github.event_name == 'push' && vars.CI_SHIP_GATED == 'true' && 'not run on a push: this repo ships through a gate, which runs the whole check (CI_SHIP_GATED)' || startsWith(github.head_ref, 'land/') && 'judged on the owner PC before the push (ADR-0008)' || github.event.sender.login == 'collod873-machine[bot]' && !startsWith(github.head_ref, 'enrol/') && 'judged by the machine before its push (#1345)' || 'check' }}"`,
  `    if: \${{ !startsWith(github.head_ref, 'land/') && !(github.event.sender.login == 'collod873-machine[bot]' && !startsWith(github.head_ref, 'enrol/')) && !(github.event_name == 'push' && vars.CI_SHIP_GATED == 'true') }}`,
];
const EARLIER_RULE = checkJobRule().map((line) => line.replaceAll(" && !startsWith(github.head_ref, 'enrol/')", ""));
const EARLIER_TWO_JOBS = TWO_JOBS.replace("  check:\n", ["  check:", ...EARLIER_RULE, ""].join("\n"));

describe("bin/enrol brings an enrolled repo's CI check job to this repo's and takes out its pre-push, in the one PR its caller file goes through, so a change lands once here and land is the one gate (#1368, agent-hooks#176)", () => {
  const STALE_MAIN = { ".github/workflows/ci.yml": TWO_JOBS, ".github/workflows/machine.yml": STALE, ".husky/pre-push": "pnpm check\n" };
  const CALLER_ONLY_BRANCH = { ...STALE_MAIN, ".github/workflows/machine.yml": CALLER.replace("[CI]", "[Gate]") };

  it.each([
    ["opens one PR", {}],
    ["updates the open PR that carries only the caller file", { branches: { "enrol/caller": CALLER_ONLY_BRANCH }, prs: [{ number: 900, head: "enrol/caller", auto: true }] }],
    ["rewrites the open PR whose rule is an earlier one, so a change to the rule reaches it (#1386)", { branches: { "enrol/caller": { ...CALLER_ONLY_BRANCH, ".github/workflows/ci.yml": EARLIER_TWO_JOBS } }, prs: [{ number: 900, head: "enrol/caller", auto: true }] }],
  ])("%s adding the check-job rule to the check job alone, keeping every other byte, and deleting the pre-push", (_, open) => {
    const { run, held } = enrolling(bare({ ...LANDED, pending: true, files: STALE_MAIN, ...open }), {});

    const result = run(REPO, "--caller");

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const after = held();
    expect(after.prs).toHaveLength(1);
    expect(after.branches["enrol/caller"]?.[".github/workflows/ci.yml"]).toBe(RULED_TWO_JOBS);
    expect(after.branches["enrol/caller"]?.[".husky/pre-push"]).toBeUndefined();
    expect(after.files[".husky/pre-push"]).toBe("pnpm check\n");
  });

  it("commits onto a stale enrol/caller under its open PR and sets that PR to auto-merge, since resetting the branch to main makes GitHub close the PR (#1710)", () => {
    const { run, held } = enrolling(bare({ ...LANDED, pending: true, files: STALE_MAIN, branches: { "enrol/caller": CALLER_ONLY_BRANCH }, prs: [{ number: 900, head: "enrol/caller", auto: false }] }), {});

    const result = run(REPO, "--caller");

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(held().prs).toEqual([{ number: 900, head: "enrol/caller", auto: true }]);
  });

  it("leaves a repo alone whose main already carries the caller file and the rule, and no pre-push", () => {
    const { run, held } = enrolling(bare({ ...LANDED, files: { ".github/workflows/ci.yml": RULED_TWO_JOBS, ".github/workflows/machine.yml": CALLER.replace("[CI]", "[Gate]") } }), {});

    expect(run(REPO, "--caller")).toEqual({ status: 0, stdout: `enrol: ${REPO} was already enrolled, nothing changed\n`, stderr: "" });
    expect(held().writes).toEqual([]);
  });

  it("leaves alone a CI whose check job carries agent-hooks shared/ci.yml's CI_SHIP_GATED gate, so enrol and lint-sync stop undoing each other (Mezzanine#2825)", () => {
    const shipGated = TWO_JOBS.replace("  check:\n", ["  check:", ...SHIP_GATED_RULE, ""].join("\n"));
    const { run, held } = enrolling(bare({ ...LANDED, files: { ".github/workflows/ci.yml": shipGated, ".github/workflows/machine.yml": CALLER.replace("[CI]", "[Gate]") } }), {});

    expect(run(REPO, "--caller")).toEqual({ status: 0, stdout: `enrol: ${REPO} was already enrolled, nothing changed\n`, stderr: "" });
    expect(held().writes).toEqual([]);
  });

  it("writes no pre-push in a repo with a package.json, since land judges every landing (agent-hooks#176)", () => {
    const { run, held } = enrolling(bare({ files: { ...bare().files, "package.json": "{}\n" } }));

    const result = run();

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(held().files[".github/workflows/machine.yml"]).toBeDefined();
    expect(held().files[".husky/pre-push"]).toBeUndefined();
  });

  it("finds a check job by its id when its name is an earlier rule's text, and brings it to the rule (#1386)", () => {
    expect(EARLIER_RULE).not.toEqual(checkJobRule());
    const { run, held } = enrolling(bare({ ...LANDED, pending: true, files: { ...STALE_MAIN, ".github/workflows/ci.yml": EARLIER_TWO_JOBS } }), {});

    const result = run(REPO, "--caller");

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(held().branches["enrol/caller"]?.[".github/workflows/ci.yml"]).toBe(RULED_TWO_JOBS);
  });

  it("refuses by name a CI with two check jobs on pull requests, writing nothing", () => {
    const twice = CI_ON_EVERY_PR + "  other:\n    name: check\n    runs-on: ubuntu-latest\n    steps:\n      - run: check\n";
    const { run, held } = enrolling(bare({ ...LANDED, files: { ".github/workflows/ci.yml": twice } }), {});

    const result = run(REPO, "--caller");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ci.yml runs more than one `check` job on pull requests: check, other");
    expect(held().branches).toEqual({});
  });
});

describe("bin/enrol on this repo drops the plain review main required, under --caller as the machine's own token runs it (ADR-0012)", () => {
  it("keeps check alone in main's required checks, keeping every other rule", () => {
    const { run, held } = enrolling(home(), {});

    const result = run(HOME, "--caller");

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const checks = held().rules.flatMap(({ parameters }) => (parameters as { required_status_checks?: { context: string }[] } | undefined)?.required_status_checks ?? []).map(({ context }) => context);
    expect(checks).toEqual(["check"]);
    expect(held().rules.map(({ type }) => type).sort()).toEqual(["pull_request", "required_status_checks"]);
    expect(held().prs).toEqual([]);
  });

  it.each([
    ["waits on bin/enrol run on the owner's token, ending green on one line, when GitHub refuses the App's token the ruleset write (#1389)", "gh: Resource not accessible by integration (HTTP 403)", 0],
    ["still ends red on any other refusal of the ruleset write", "gh: Validation Failed (HTTP 422)", 1],
  ])("%s", (_, refusal, status) => {
    const { run, held } = enrolling({ ...home(), refused: { "rulesets/3 --input": refusal } }, {});

    const result = run(HOME, "--caller");

    expect(result.status).toBe(status);
    if (status === 0) expect(result).toMatchObject({ stderr: "", stdout: `enrol: ${HOME} was already enrolled, nothing changed\nenrol: ${HOME}: dropping ${ENROLLED_REVIEW} and review from main's required checks waits on bin/enrol run on the owner's token\n` });
    else expect(result.stderr).toContain(refusal);
    expect(JSON.stringify(held().rules)).toContain('"context":"review"');
  });
});
