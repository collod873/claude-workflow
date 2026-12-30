import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cloned, copyMark, gateOf, git, holds, scratch, skippedAll, script, starts as startsJob, type IssueEvent, type StepOutcome } from "./scenarios.ts";
import * as spelledKeys from "./spelled.ts";
import { HELD, MACHINE, OWNER, OWNER_CALL } from "./spelled.ts";

const REPO = join(import.meta.dirname, "..");
const WORKFLOWS = join(REPO, ".github", "workflows");
const WORKFLOW = join(WORKFLOWS, "tickets.yml");
const CALLER_FILE = join(WORKFLOWS, "machine.yml");
const FEED = join(REPO, ".github", "actions", "stage", "feed.jq");
const STAGES = ["start", "fix"] as const;
type Stage = (typeof STAGES)[number];

interface Step {
  id?: string;
  if?: string | undefined;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
}

interface Job {
  if?: string | undefined;
  concurrency?: { group?: string };
  outputs?: Record<string, string>;
  needs?: string | string[];
  env?: Record<string, unknown>;
  permissions?: Record<string, string>;
  "cache-mode"?: string;
  steps: Step[];
}

interface Workflow {
  on: { issues?: { types?: string[] } };
  jobs: Record<string, Job>;
}

const RUNS_FIX = /(^|\s|\/)bin\/fix"?(\s|$)/;

function workflow(): { on: Workflow["on"]; job: Job } {
  const { on } = parse(readFileSync(CALLER_FILE, "utf8")) as Workflow;
  return { on, job: namedJob(ticketsJobs(), "build", WORKFLOW) };
}

const ticketsJobs = () => (parse(readFileSync(WORKFLOW, "utf8")) as Workflow).jobs;

function stageStep(job: Job, stage: Stage): Step {
  const step = job.steps.find((candidate) => candidate.id === stage);
  expect(step, `a step with the id ${stage}`).toBeDefined();
  return step as Step;
}

function stagesRun(job: Job, failing: Stage | undefined, given: Record<string, Record<string, string>> = {}): Stage[] {
  const outputs: Record<string, Record<string, string>> = { admit: { admitted: "true" }, ...given };
  const outcomes: Record<string, StepOutcome> = {};
  for (const step of job.steps) if (step.id !== undefined) outcomes[step.id] = { outcome: "skipped", conclusion: "skipped", outputs: {} };
  const red = failing === undefined ? undefined : stageStep(job, failing);
  const ran: Step[] = [];
  let failed = false;
  for (const step of job.steps) {
    if (!holds(step.if ?? "success()", { steps: outcomes, failed })) continue;
    ran.push(step);
    const broke = step === red;
    const stops = broke && step["continue-on-error"] !== true;
    if (step.id !== undefined) outcomes[step.id] = { outcome: broke ? "failure" : "success", conclusion: stops ? "failure" : "success", outputs: outputs[step.id] ?? {} };
    failed = failed || stops;
  }
  return STAGES.filter((stage) => ran.includes(stageStep(job, stage)));
}

describe("tickets.yml builds a ticket the moment ticket is added, so filing with it builds once (#826, #1464)", () => {
  const starts = ({ labels = ["ticket"], action = "labeled", label = "ticket", ...event }: IssueEvent) => startsJob("tickets.yml", "build", { ...event, action, label, labels });

  it("an issue not labelled ticket, or labelled note, starts no build (collod873/agent-hooks#38)", () => {
    const { on } = workflow();

    expect(on.issues?.types).toContain("labeled");
    expect(starts({ labels: [] })).toBe(false);
    expect(starts({ labels: ["ticket"] })).toBe(true);
    expect(starts({ labels: ["note"] })).toBe(false);
    expect(starts({ labels: ["ticket", "note"] })).toBe(false);
  });

  it("an issue labelled spec starts no build", () => {
    expect(starts({ labels: ["spec"] })).toBe(false);
    expect(starts({ labels: ["ticket", "spec"] })).toBe(false);
  });

  it("ticket added by a stranger starts no build, since its checks run as shell with the App's token", () => {
    expect(starts({ sender: "collod873" })).toBe(true);
    expect(starts({ sender: "stranger" })).toBe(false);
  });

  it("builds on ticket added by the App, and on nothing opened or reopened, so filing with the label builds once", () => {
    expect(starts({ sender: "collod873-machine[bot]" })).toBe(true);
    for (const sender of ["collod873", "collod873-machine[bot]"]) {
      for (const action of ["opened", "reopened"]) expect(starts({ sender, action }), `${sender} ${action}`).toBe(false);
    }
    expect(starts({ state: "closed" }), "ticket added to a closed issue").toBe(false);
    expect(starts({ sender: "collod873-machine[bot]", action: "unlabeled", label: "waiting" })).toBe(true);
  });

  it("a ticket split by its builder builds what waited once `waiting` comes off, and no other label change but paused or stuck coming off starts a build (#910, #1174)", () => {
    const unlabeled = (sender: string, label: string) => starts({ sender, action: "unlabeled", label });

    expect(workflow().on.issues?.types).toContain("unlabeled");
    expect(unlabeled("collod873-machine[bot]", "waiting")).toBe(true);
    expect(unlabeled("collod873", "waiting")).toBe(true);
    expect(unlabeled("collod873-machine[bot]", "building")).toBe(false);
    for (const held of HELD) expect(unlabeled("collod873", held), held).toBe(true);
    expect(unlabeled("stranger", "waiting")).toBe(false);
    expect(starts({ sender: "collod873-machine[bot]", action: "unlabeled", label: "waiting", labels: ["note"] })).toBe(false);
  });

  it("the job holding the build-<issue> group runs on no label change the build makes itself, so none cancels an unpause queued behind a running build (#1445)", () => {
    const [grouped = "", job] = Object.entries(ticketsJobs()).find(([, one]) => String(one.concurrency?.group ?? "").startsWith("build-")) ?? [];
    const queued = ({ labels = ["ticket"], ...event }: IssueEvent) => (gateOf("tickets.yml", grouped) === grouped ? holds(job?.if ?? "success()", event) : startsJob("tickets.yml", grouped, { ...event, labels }));

    expect(grouped).toBe("build");
    for (const label of ["building", "checking", "try-2"]) expect(queued({ sender: MACHINE, action: "unlabeled", label, labels: ["ticket", label === "building" ? "checking" : "building"] }), label).toBe(false);
    expect(queued({ sender: OWNER, action: "labeled", label: "paused", labels: ["ticket", "building", "paused"] })).toBe(false);
    expect(queued({ sender: OWNER, action: "unlabeled", label: "paused", labels: ["ticket", "building"] })).toBe(true);
    expect(queued({ sender: MACHINE, action: "unlabeled", label: "waiting" })).toBe(true);
  });

  it("a ticket the App files labelled `waiting` starts no build when opened, only once `waiting` comes off (#1033)", () => {
    expect(starts({ sender: "collod873-machine[bot]", action: "opened", labels: ["ticket", "waiting"] })).toBe(false);
    expect(starts({ sender: "collod873-machine[bot]", action: "unlabeled", label: "waiting" })).toBe(true);
  });

  it("admits the ticket before start marks it, and a refused ticket runs neither start nor its builder, ending green so no Fix starts (#1022)", () => {
    const { job } = workflow();
    const admit = job.steps.find((step) => step.id === "admit");

    expect(admit?.run).toMatch(/\bbin\/admit\b/);
    expect(String(admit?.env?.GH_TOKEN)).toMatch(/steps\.app\.outputs\.token/);
    expect(job.steps.indexOf(admit as Step)).toBeLessThan(job.steps.indexOf(stageStep(job, "start")));
    expect(stagesRun(job, undefined, { admit: { admitted: "false" } })).toEqual([]);
  });

  it("admits and builds with an App token that reaches every repo the owner enrolled, so a machine fault can read the ticket it was filed from (#1203)", () => {
    const fixing = Object.values(ticketsJobs()).filter(({ steps }) => steps.some((step) => RUNS_FIX.test(step.run ?? "")));

    for (const { steps } of fixing) expect(steps.find((step) => step.id === "app")?.with?.owner).toBe("${{ github.repository_owner }}");
    expect(fixing.length).toBeGreaterThan(0);
  });

  it("hands the ticket to its builder after start, and nothing runs after start fails", () => {
    const { job } = workflow();

    expect(stagesRun(job, "start")).toEqual(["start"]);
    expect(stagesRun(job, "fix")).toEqual(["start", "fix"]);
    expect(stagesRun(job, undefined)).toEqual(["start", "fix"]);
    const at = STAGES.map((stage) => job.steps.indexOf(stageStep(job, stage)));
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("builds with the builder alone, acting as the App under its own time cap (#931)", () => {
    const { job } = workflow();
    const minting = job.steps.find((step) => step.uses?.startsWith("actions/create-github-app-token@") === true);

    expect(minting?.id, "an App token step with an id").toBeDefined();
    expect(JSON.stringify(minting?.with)).toContain("CORE_APP_CLIENT_ID");
    expect(JSON.stringify(minting?.with)).toContain("CORE_APP_PRIVATE_KEY");
    const token = new RegExp(`steps\\.${minting?.id}\\.outputs\\.token`);

    for (const stage of STAGES) {
      const step = stageStep(job, stage);
      expect(job.steps.indexOf(minting as Step)).toBeLessThan(job.steps.indexOf(step));
      expect(step["timeout-minutes"], `${stage} time cap`).toBeGreaterThan(0);
      expect(String({ ...job.env, ...step.env }.GH_TOKEN), `${stage} token`).toMatch(token);
    }
  });

  it("keeps the App's token in the checkout, since the builder pushes from its own loop and a push by the job's token starts no Check (#931)", () => {
    const { job } = workflow();
    const token = /steps\.app\.outputs\.token/;
    const checkouts = job.steps.filter((step) => step.uses?.startsWith("actions/checkout@") === true && step.id === "checkout");

    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) {
      expect(String(checkout.with?.token)).toMatch(token);
      expect(checkout.with?.["persist-credentials"]).not.toBe(false);
    }
  });

  describe("pushes the ticket's branch and calls the owner after fix on an App token minted once fix ends, since GitHub ends the job's first token after an hour (#1511)", () => {
    const afterFix = (job: Job, step: Step | undefined, token: unknown) => {
      const minted = /^\$\{\{ steps\.([\w-]+)\.outputs\.token\b/.exec(String(token))?.[1];
      const minting = job.steps.find(({ id }) => id === minted);
      const ended = (fixed: string) => ({ steps: { ...allSkipped(job.steps), start: outcome("success"), fix: outcome(fixed) }, failed: fixed === "failure", cancelled: fixed === "cancelled" });

      expect(minting?.uses, `${String(token)} is an App token`).toMatch(/^actions\/create-github-app-token@/);
      expect(job.steps.indexOf(minting ?? {})).toBeGreaterThan(job.steps.indexOf(stageStep(job, "fix")));
      expect(job.steps.indexOf(minting ?? {})).toBeLessThan(job.steps.indexOf(step ?? {}));
      for (const fixed of ["success", "failure", "cancelled"]) {
        if (holds(step?.if ?? "success()", ended(fixed))) expect(holds(minting?.if ?? "success()", ended(fixed)), `minted when fix ended ${fixed}`).toBe(true);
      }
    };

    it("pushes an unlanded branch with the fresh token's header alone, never the one the checkout stored", () => {
      const { job } = workflow();
      const push = job.steps.find((step) => /\bapp-git" push\b/.test(step.run ?? ""));
      afterFix(job, push, push?.env?.APP_TOKEN);

      const root = scratch("pushed-");
      const seen = join(root, "headers");
      const { remote, session: tree } = cloned(root, "Start main");
      git(tree, "commit", "--quiet", "--allow-empty", "-m", "Build #9 against its failing tests");
      git(tree, "config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic job-start");
      const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
      script(join(root, "stub", "git"), `[[ $1 == push ]] && "${real}" config --get-all http.https://github.com/.extraheader >"${seen}"\nexec "${real}" "$@"\n`);
      const ran = ranStep(push ?? {}, tree, { PATH: `${join(root, "stub")}:${process.env.PATH}`, BRANCH: "ticket/9", APP_TOKEN: "after-fix", GITHUB_WORKSPACE: REPO });

      expect(ran.status, ran.stderr).toBe(0);
      expect(git(remote, "rev-parse", "ticket/9")).toBe(git(tree, "rev-parse", "HEAD"));
      const headers = readFileSync(seen, "utf8").replace(/\n$/, "").split("\n");
      expect(headers.slice(headers.lastIndexOf("") + 1)).toEqual([`AUTHORIZATION: basic ${Buffer.from("x-access-token:after-fix").toString("base64")}`]);
    });

    it("calls the owner with the fresh token", () => {
      const { job } = workflow();
      const calling = job.steps.find(callsOwner);
      afterFix(job, calling, calling?.with?.token);
    });
  });

  it("keeps the session the builder built in, whatever ended it, so its next run resumes it (#931)", () => {
    const { job } = workflow();
    const saved = job.steps.find((step) => step.uses?.startsWith("actions/cache/save@") === true);
    const restored = job.steps.find((step) => step.uses?.startsWith("actions/cache/restore@") === true);
    const key = String(saved?.with?.key).replace("${{ steps.start.outputs.branch }}", "ticket/9");
    const resumedFrom = String(restored?.with?.["restore-keys"]).replace("${{ steps.start.outputs.branch }}", "ticket/9");
    const ended = (fixed: string) => holds(saved?.if ?? "success()", { steps: { ...allSkipped(job.steps), fix: outcome(fixed) }, failed: fixed === "failure" });

    expect(job["cache-mode"]).toBe("write");
    expect(job.steps.indexOf(restored as Step)).toBeLessThan(job.steps.indexOf(stageStep(job, "fix")));
    expect(saved?.with?.path).toBe(restored?.with?.path);
    expect(key.startsWith(resumedFrom), `${key} resumes from ${resumedFrom}`).toBe(true);
    expect(ended("success")).toBe(true);
    expect(ended("failure")).toBe(true);
    expect(ended("skipped")).toBe(false);
  });
});

describe("tickets.yml builds from main as it is when the job runs, not the SHA of the issue event (#860)", () => {
  it("every checkout of the build job pins a ref, so a rerun after a merge starts from fresh main as it is when the job runs, not the stale SHA the issue event carried", () => {
    const checkouts = workflow().job.steps.filter((step) => step.uses?.startsWith("actions/checkout@") === true);

    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) expect(checkout.with?.ref, JSON.stringify(checkout)).toBe("main");
  });
});

function expanded(steps: Step[]): Step[] {
  return steps.flatMap((step) => {
    if (step.uses?.startsWith("./") !== true) return [step];
    const action = parse(readFileSync(join(REPO, step.uses, "action.yml"), "utf8")) as { runs: { steps: Step[] } };
    return expanded(action.runs.steps.map((inner) => ({ ...inner, if: inner.if ?? step.if })));
  });
}

const everyJob = (): Job[] =>
  readdirSync(WORKFLOWS)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => Object.values((parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { jobs: Record<string, Partial<Job>> }).jobs))
    .flatMap(({ steps, ...job }) => (steps === undefined ? [] : [{ ...job, steps: expanded(steps) }]));
const spendsModel = (step: Step) => step.env?.CLAUDE_CODE_OAUTH_TOKEN !== undefined;
const FIRST_HIRED: Record<string, string> = { schedule: "slice" };
const transcriptOf = (run: string) => {
  const bin = /(^|\s|\/)bin\/([\w-]+)/.exec(run.split("\n").slice(1).join("\n"))?.[2] ?? "fix";
  return FIRST_HIRED[bin] ?? bin;
};
const SAID = { type: "assistant", message: { content: [{ type: "text", text: "reading the brief" }] } };

const modelJobs = () => everyJob().filter(({ steps }) => steps.some(spendsModel));

describe("every job that spends a model is watched as it goes, read after it ends, and stopped at its cap, in every workflow (#835, #840)", () => {
  it("every step that spends a model stops it before the step's own cap, which kills only the step's shell", () => {
    const steps = modelJobs().flatMap(({ steps }) => steps.filter(spendsModel));

    expect(steps.some((step) => RUNS_FIX.test(step.run ?? ""))).toBe(true);
    for (const step of steps) {
      expect(Number(step.env?.STAGE_MINUTES)).toBeGreaterThan(0);
      expect(Number(step.env?.STAGE_MINUTES)).toBeLessThan(step["timeout-minutes"] ?? 0);
    }
  });

  it("every job runs its stages under the owner's claude-config, with his hooks from agent-hooks' main registered at the runner's paths, each read with a token that can only read its repo (ADR-0011)", () => {
    for (const { steps } of modelJobs()) {
      const hooks = steps.findIndex((step) => step.with?.repositories === "agent-hooks");
      const minted = steps.findIndex((step) => step.with?.repositories === "claude-config");
      const handed = steps.findIndex((step) => /CLAUDE_CONFIG_DIR=.*GITHUB_ENV/.test(step.run ?? ""));
      for (const at of [hooks, minted]) expect(steps[at]?.with).toMatchObject({ owner: "${{ github.repository_owner }}", "permission-contents": "read" });
      expect(minted).toBeGreaterThan(hooks);
      expect(handed).toBeGreaterThan(minted);
      expect(handed).toBeLessThan(steps.findIndex(spendsModel));
      expect(steps[handed]?.run).toContain("--emit-settings");
    }
  });

  it("a stage's Claude keeps its temp files in the runner's own TMPDIR, its tools inherit the TMPDIR the job or slice builder hands them, and its tools reach the job's own claude-workflow checkout, whatever folders the owner's claude-config names, since the runner's user cannot reach his home (Lumaria#1535, Lumaria#1661, #1833)", () => {
    const fetching = modelJobs()
      .flatMap(({ steps }) => steps)
      .find((step) => /CLAUDE_CONFIG_DIR=.*GITHUB_ENV/.test(step.run ?? ""));
    const runnerTemp = scratch("runner-temp-");
    const ownTemp = scratch("own-temp-");
    const workspace = scratch("workspace-");
    symlinkSync(join(REPO, ".github"), join(workspace, ".github"));
    const bin = join(runnerTemp, "bin");
    mkdirSync(bin);
    mkdirSync(join(runnerTemp, "agent-hooks"));
    writeFileSync(join(runnerTemp, "agent-hooks", "hookcheck.py"), `print('{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "stop-hook"}]}]}}')`);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nfor last; do :; done\nmkdir -p "$last"\nprintf '%s' '{"env":{"CLAUDE_CODE_TMPDIR":"/home/collin/.cache/claude-tmp","TMPDIR":"/home/collin/.cache/tmp","CLAUDE_WORKFLOW_ROOT":"/home/collin/Claude Projects/Workflow","EFFORT":"low"},"hooks":{}}' >"$last/settings.json"\n`,
      { mode: 0o755 },
    );

    const fetched = ranStep(fetching ?? {}, runnerTemp, { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp, TMPDIR: ownTemp, APP_TOKEN: "config-token", GITHUB_WORKSPACE: workspace, HOME: join(runnerTemp, "home"), GITHUB_ENV: join(runnerTemp, "github-env") });

    expect(fetched.status, fetched.stderr).toBe(0);
    const { env, hooks } = JSON.parse(readFileSync(join(runnerTemp, "claude-config", "settings.json"), "utf8")) as { env: Record<string, string>; hooks: unknown };
    expect(env.CLAUDE_CODE_TMPDIR).toBe(ownTemp);
    expect(env.TMPDIR).toBeUndefined();
    expect(env.CLAUDE_WORKFLOW_ROOT).toBe(workspace);
    expect(env.EFFORT).toBe("low");
    expect(hooks).toEqual({ Stop: [{ hooks: [{ type: "command", command: "stop-hook" }] }] });
  });

  it("every job files its stages' captures into the transcripts repo whatever ended it, with a write token minted only after the model is done", () => {
    for (const { steps } of modelJobs()) {
      const minted = steps.findIndex((step) => step.with?.repositories === "transcripts" && step.with["permission-contents"] !== "read");
      const filed = steps.findIndex((step) => /captured="\$HOME\/Claude Projects\/transcripts"/.test(step.run ?? ""));
      const lastModel = steps.length - 1 - [...steps].reverse().findIndex(spendsModel);
      expect(steps[minted]?.with).toMatchObject({ owner: "${{ github.repository_owner }}", "permission-contents": "write" });
      expect(minted).toBeGreaterThan(lastModel);
      expect(filed).toBeGreaterThan(minted);
      for (const ended of [{}, { failed: true }, { cancelled: true }]) {
        expect(holds(steps[minted]?.if ?? "success()", { steps: skippedAll(steps), ...ended })).toBe(true);
        expect(holds(steps[filed]?.if ?? "success()", { steps: skippedAll(steps), ...ended })).toBe(true);
      }
    }
  });

  it("every job keeps its machine logs as a run artifact, whatever ended it", () => {
    for (const { steps } of modelJobs()) {
      const last = steps[steps.length - 1];
      expect(last?.uses).toMatch(/^actions\/upload-artifact@/);
      expect(last?.if).toBe("always()");
      expect(last?.with).toMatchObject({ path: ".git/machine-logs", "include-hidden-files": true });
    }
  });

  it("every step that spends a model shows what its stage's model does in the log as it happens, and ends with the stage's own status", async () => {
    const watching = modelJobs()
      .flatMap(({ steps }) => steps.filter(spendsModel))
      .map((step) => {
        const run = (step.run ?? "").replaceAll(BARE_EXPRESSIONS, "9");
        const transcript = `.git/machine-logs/${transcriptOf(run)}-9.jsonl`;
        const cwd = scratch("feed-");
        mkdirSync(join(cwd, ".git", "machine-logs"), { recursive: true });
        const stage = [`printf '%s\\n' '${JSON.stringify(SAID)}' >>${transcript}`, "sleep 1.5", "exit 3"].join("\n");
        return new Promise<{ stdout: string; status: number | null }>((resolve) => {
          execFile("bash", ["-e", "-c", `${run.split("\n")[0]}\n${stage}`], { cwd, env: { ...process.env, FEED, HEAD_REF: "ticket/9", TICKET: "9" }, encoding: "utf8", timeout: 10000 }, (error, stdout) => resolve({ stdout, status: error === null ? 0 : typeof error.code === "number" ? error.code : null }));
        });
      });

    for (const watched of await Promise.all(watching)) {
      expect(watched.stdout).toContain("said: reading the brief");
      expect(watched.status).toBe(3);
    }
  });

  it("the build's feed shows the reviewer's reading and verdict as it shows the builder's, since one run builds and reviews its ticket (#1447)", () => {
    const run = (stageStep(workflow().job, "fix").run ?? "").replaceAll(BARE_EXPRESSIONS, "9");
    const cwd = scratch("review-feed-");
    mkdirSync(join(cwd, ".git", "machine-logs"), { recursive: true });
    const verdict = { type: "assistant", message: { content: [{ type: "tool_use", name: "StructuredOutput", input: { outcome: "approve", reason: "it builds the Why" } }] } };
    const stage = [`printf '%s\\n' '${JSON.stringify(SAID)}' >>.git/machine-logs/review-9.jsonl`, `printf '%s\\n' '${JSON.stringify(verdict)}' >>.git/machine-logs/review-9.jsonl`, "sleep 1.5"].join("\n");

    const watched = spawnSync("bash", ["-e", "-c", `${run.split("\n")[0]}\n${stage}`], { cwd, env: { ...process.env, FEED }, encoding: "utf8", timeout: 10000 });

    expect(watched.stdout).toContain("said: reading the brief");
    expect(watched.stdout).toContain('StructuredOutput: {"outcome":"approve","reason":"it builds the Why"}');
  });
});

function namedJob(jobs: Record<string, Job>, name: string, where: string): Job {
  const job = jobs[name];
  if (job === undefined) throw new Error(`no ${name} job in ${where}`);
  return job;
}

const outcome = (value: string): StepOutcome => ({ outcome: value, conclusion: value, outputs: {} });
const allSkipped = (steps: Step[]): Record<string, StepOutcome> => Object.fromEntries(steps.flatMap((step) => (step.id === undefined ? [] : [[step.id, outcome("skipped")]])));

const BARE_EXPRESSIONS = /\$\{\{[^}]*\}\}/g;

function ranStep(step: Step, cwd: string, env: Record<string, string>): { status: number | null; stdout: string; stderr: string; output: Record<string, string> } {
  const output = join(cwd, "..", `output-${Math.random().toString(36).slice(2)}`);
  const outsideGit = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const ran = spawnSync("bash", ["-e", "-c", (step.run ?? "").replaceAll(BARE_EXPRESSIONS, "owner")], { cwd, env: { ...outsideGit, GITHUB_OUTPUT: output, ...env }, encoding: "utf8" });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, output: parseOutput(output) };
}

describe("every step that runs gh names its repo, since gh otherwise reads it from a checkout that may never have run, or that holds the machine's own repo in an enrolled one (#864)", () => {
  it("every step that runs gh, itself or through a bin tool, sets GH_REPO or runs only once a checkout of the repo itself succeeded", () => {
    const runsGh = (step: Step) => /(^|[\s|;&(])gh\s|\bbin\/(?!spelled\b)[\w-]+/.test(step.run ?? "");
    const ownCheckout = (candidate: Step) => candidate.uses?.startsWith("actions/checkout@") === true && [undefined, "${{ github.repository }}"].includes(candidate.with?.repository as string | undefined);
    const calls = everyJob().flatMap((job) => job.steps.filter(runsGh).map((step) => ({ job, step })));

    expect(calls.length).toBeGreaterThan(20);
    for (const { job, step } of calls) {
      const repo = { ...job.env, ...step.env }.GH_REPO;
      if (repo !== undefined) {
        expect(repo, step.run).toEqual(expect.stringContaining("github.repository"));
        continue;
      }
      const checkout = job.steps.findIndex(ownCheckout);
      expect(checkout, step.run).toBeGreaterThanOrEqual(0);
      expect(job.steps.indexOf(step), step.run).toBeGreaterThan(checkout);
      const checkoutStep = job.steps[checkout];
      if (checkoutStep === undefined) throw new Error(`no checkout step in the job running ${step.run ?? ""}`);
      const checkoutId = checkoutStep.id;
      const steps = { ...allSkipped(job.steps), ...(checkoutId === undefined ? {} : { [checkoutId]: outcome("failure") }) };
      for (const result of ["success", "failure"]) {
        const needs = Object.fromEntries([job.needs ?? []].flat().map((name) => [name, { result }]));
        expect(holds(step.if ?? "success()", { steps, needs, failed: true }), step.run).toBe(false);
        expect(holds(step.if ?? "success()", { steps, needs, cancelled: true }), step.run).toBe(false);
      }
    }
  });
});

function parseOutput(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

function runOf(step: Step, ticket: string, action: string): string {
  return (step.run ?? "").replaceAll(/\$\{\{ github\.event\.issue\.number \}\}/g, ticket).replaceAll(/\$\{\{ github\.event\.action \}\}/g, action);
}

describe("tickets.yml builds a woken or restarted ticket on the branch its last run kept, so nothing it built is lost (#1108, #1371, #1464, ADR-0012)", () => {
  it("checks out the ticket's branch when it holds work main lacks, and a fresh branch off main when it has none", () => {
    const { job } = workflow();
    const start = stageStep(job, "start");
    const startedOn = (kept: "kept" | "none", action: string) => {
      const root = scratch("start-");
      const calls = join(root, "calls");
      copyMark(root);
      script(join(root, "bin", "mark"), `printf 'mark %s\\n' "$*" >>"${calls}"\n`);
      const { session } = cloned(root, "main as it was");
      git(session, "checkout", "--quiet", "-b", "ticket/9");
      git(session, "commit", "--quiet", "--allow-empty", "-m", "Build #9 against its failing tests");
      const built = git(session, "rev-parse", "HEAD");
      if (kept === "kept") git(session, "push", "--quiet", "origin", "ticket/9");
      git(session, "checkout", "--quiet", "main");
      git(session, "branch", "--quiet", "-D", "ticket/9");
      const main = git(session, "rev-parse", "HEAD");
      const ran = spawnSync("bash", ["-e", "-c", runOf(start, "9", action)], { cwd: session, env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: join(root, "output"), GITHUB_WORKSPACE: root }, encoding: "utf8" });
      expect(ran.status, ran.stderr).toBe(0);
      return { built, main, head: git(session, "rev-parse", "HEAD"), on: git(session, "branch", "--show-current"), marks: readFileSync(calls, "utf8"), output: parseOutput(join(root, "output")) };
    };

    for (const action of ["labeled", "unlabeled"]) {
      const woken = startedOn("kept", action);
      expect(woken.head, action).toBe(woken.built);
      expect(woken.on, action).toBe("ticket/9");
      expect(woken.marks, action).not.toContain("checking");
      expect(stagesRun(job, undefined, { start: woken.output }), action).toEqual(["start", "fix"]);
    }
    const filed = startedOn("none", "labeled");
    expect(filed.head).toBe(filed.main);
    expect(filed.on).toBe("ticket/9");
    expect(filed.marks, "a first build is no try").toMatch(/^mark 9 building$/m);
    expect(startedOn("kept", "labeled").marks, "ticket added back onto kept work is a try").toContain("mark 9 building --try\n");
    expect(startedOn("kept", "unlabeled").marks, "a resume is no try").toMatch(/^mark 9 building$/m);
  });
});

describe("tickets.yml strips the machine's labels from every issue that closes, so nothing is left behind (#1055)", () => {
  it("runs bin/mark --closed on every issue close", () => {
    const { on } = parse(readFileSync(CALLER_FILE, "utf8")) as { on: { issues?: { types?: string[] } } };
    const strip = namedJob(ticketsJobs(), "strip", WORKFLOW).steps.find((step) => /bin\/mark .*--closed/.test(step.run ?? "")) as Step;
    const stripped = (number: Record<string, string>) => {
      const root = scratch("closed-");
      const calls = join(root, "calls");
      script(join(root, "bin", "mark"), `printf '%s\\n' "$*" >>"${calls}"\n`);
      expect(ranStep(strip, root, number).status).toBe(0);
      return readFileSync(calls, "utf8");
    };

    expect(on.issues?.types).toContain("closed");
    expect(String(strip.env?.NUMBER)).toBe("${{ github.event.issue.number }}");
    expect(stripped({ NUMBER: "811" })).toBe("811 --closed\n");
  });
});

const CALLER = join(REPO, ".github", "actions", "call-owner", "action.yml");
const CALLERS = [
  { file: "tickets.yml", job: "wake", names: "github.event.issue.number" },
  { file: "tickets.yml", job: "build", names: "github.event.issue.number" },
  { file: "tickets.yml", job: "strip", names: "github.event.issue.number" },
  { file: "specs.yml", job: "research", names: "github.event.issue.number" },
  { file: "specs.yml", job: "spec", names: "github.event.issue.number" },
];
const callsOwner = (step: Step) => step.uses === "./.github/actions/call-owner";

describe("a build, research, spec or strip run that ends red leaves its issue and run through one shared step, which bin/rerun reads once the run completes, so a wake that ends red runs again (#1057, #1067, #1178, #1445)", () => {
  const [owned] = (parse(readFileSync(CALLER, "utf8")) as { runs: { steps: Step[] } }).runs.steps;
  const calls = (labels: string, run: string) => {
    const root = scratch("called-");
    const called = join(root, "calls");
    copyMark(root);
    script(join(root, "stub", "gh"), `printf '%s\\n' "$*" >>"${called}"\n[[ $2 == view ]] && printf '%s\\n' ${labels}\nexit 0\n`);
    const ran = ranStep(owned ?? {}, root, { PATH: `${join(root, "stub")}:${process.env.PATH}`, ISSUE: "9", RAN: run });
    expect(ran.status, ran.stderr).toBe(0);
    return { stdout: ran.stdout, gh: existsSync(called) ? readFileSync(called, "utf8") : "" };
  };

  it("the shared step leaves a notice titled owner call naming the issue and the run that stopped, and marks nothing and posts nothing itself", () => {
    expect(owned?.env?.ISSUE).toBe("${{ inputs.issue }}");
    expect(owned?.env?.RAN).toBe("${{ inputs.run }}");
    const { stdout, gh } = calls("spec", "the slice run");
    expect(stdout).toBe(`::notice title=${OWNER_CALL}::9 the slice run\n`);
    expect(gh).not.toMatch(/issue (edit|comment)|api -X POST/);
  });

  it("the shared step leaves no notice when the issue already carries paused or stuck, so nothing re-runs or marks it (#1166)", () => {
    for (const held of HELD) expect(calls(`spec ${held}`, "the slice run").stdout, held).toBe("");
  });

  it("no workflow or shared step marks a held label, however the label is spelled, or comments that a run ended, which only bin/rerun does", () => {
    const heldMarks = (text: string): string[] => {
      const spelled = new Map([...text.matchAll(/(\w+)=\$\("?(?:\$GITHUB_WORKSPACE\/)?bin\/spelled"? (\w+)\)/g)].map(([, name = "", key = ""]) => [name, String((spelledKeys as Record<string, unknown>)[key])]));
      const marks = [...text.matchAll(/bin\/mark"? \S+ "?\$?\{?(\w+)\}?"?/g)].map(([, label = ""]) => spelled.get(label) ?? label);
      const isHeld = (label: string) => (HELD as readonly string[]).includes(label);
      const added = [...text.matchAll(/--add-label[=\s]+"?([^\s"]*)/g)].flatMap(([, labels = ""]) => labels.split(",")).map((label) => spelled.get(label.replace(/^\$\{?(\w+)\}?$/, "$1")) ?? label);
      const knownUnheld = (label: string) => (Object.values(spelledKeys) as unknown[]).includes(label) && !isHeld(label);
      return [...marks.filter(isHeld), ...added.filter((label) => !knownUnheld(label)), ...(text.match(/issue comment .*ended/g) ?? [])];
    };

    expect(heldMarks('stuck=$(bin/spelled STUCK)\nbin/mark "$NUMBER" "$stuck"\nbin/mark 9 paused\nbin/mark 9 "$checking"')).toEqual(["stuck", "paused"]);
    expect(heldMarks('stuck=$(bin/spelled STUCK)\ngh issue edit 9 --add-label "$stuck"\ngh issue edit 9 --add-label bug,paused\ngh issue edit 9 --add-label "$unread"\ngh issue edit 9 --add-label bug,ticket')).toEqual(["stuck", "paused", "$unread"]);
    expect(heldMarks(readFileSync(CALLER, "utf8"))).toEqual([]);
    for (const file of readdirSync(WORKFLOWS)) expect(heldMarks(readFileSync(join(WORKFLOWS, file), "utf8")), file).toEqual([]);
  });

  for (const caller of CALLERS) {
    const job = namedJob((parse(readFileSync(join(WORKFLOWS, caller.file), "utf8")) as { jobs: Record<string, Job> }).jobs, caller.job, caller.file);
    const calling = job.steps.find(callsOwner);
    const named = { ...allSkipped(job.steps), start: outcome("success"), ended: { outcome: "success", conclusion: "success", outputs: { spec: "9" } } };

    it(`${caller.file}'s ${caller.job} job runs the shared owner call naming its issue and run when it ends red, and not when it ends green`, () => {
      expect(calling, `a step in ${caller.file} using ./.github/actions/call-owner`).toBeDefined();
      expect(String(calling?.with?.issue)).toContain(caller.names);
      expect(calling?.with?.run).toEqual(expect.stringMatching(/\S/));
      expect(holds(calling?.if ?? "success()", { steps: named, failed: true })).toBe(true);
      expect(holds(calling?.if ?? "success()", { steps: named, cancelled: true })).toBe(true);
      expect(holds(calling?.if ?? "success()", { steps: named })).toBe(false);
      const logs = job.steps.findIndex((step) => step.uses === "./.github/actions/stage-logs");
      if (logs !== -1) expect(job.steps.indexOf(calling ?? {})).toBeLessThan(logs);
    });
  }
});

describe("tickets.yml says in its logs when a mark fails, so a ticket whose labels lag shows why (#1081)", () => {
  const refusal = (label: string) => `mark: #9 not labelled ${label}: HTTP 403: Resource not accessible by integration`;
  const refusing = (prefix: string, gh: string) => {
    const root = scratch(prefix);
    copyMark(root);
    script(join(root, "bin", "mark"), "printf 'mark: #%s not labelled %s: HTTP 403: Resource not accessible by integration\\n' \"$1\" \"$2\" >&2\nexit 1\n");
    script(join(root, "bin", "gh"), gh);
    return root;
  };

  it("ends the start step red on bin/mark's refusal, whether it counts a try or builds, so a refused mark never passes unseen (#1108)", () => {
    const start = stageStep(workflow().job, "start");
    const started = (gh: string, action: string) => {
      const cwd = refusing("start-refused-", gh);
      git(cwd, "init", "--quiet", "--initial-branch=main");
      return spawnSync("bash", ["-e", "-c", runOf(start, "9", action)], { cwd, env: { ...process.env, PATH: `${join(cwd, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: join(cwd, "output"), GITHUB_WORKSPACE: cwd }, encoding: "utf8" });
    };

    for (const [gh, action, label] of [
      ["exit 1\n", "reopened", "building"],
      ["exit 1\n", "opened", "building"],
    ] as const) {
      const { status, stderr } = started(gh, action);
      expect(status, stderr).not.toBe(0);
      expect(stderr).toContain(`${refusal(label)}\n`);
    }
  });

  it("passes on bin/mark's refusal from the strip step", () => {
    const strip = namedJob(ticketsJobs(), "strip", WORKFLOW).steps.find((step) => /bin\/mark .*--closed/.test(step.run ?? "")) as Step;
    const cwd = refusing("closed-refused-", "exit 0\n");

    const { stderr } = ranStep(strip, cwd, { NUMBER: "9" });

    expect(stderr).toContain(`${refusal("--closed")}\n`);
  });
});

describe("the PR check judges only through agent-hooks' main check, which runs the owner's tree-wide rules itself (collod873/agent-hooks#24)", () => {
  it("fetches the owner's hooks before the full check, and runs no rule of its own beside it", () => {
    const { check } = (parse(readFileSync(join(WORKFLOWS, "check.yml"), "utf8")) as Workflow).jobs;
    const steps = expanded(check?.steps ?? []);
    const fetched = steps.findIndex((step) => /\bapp-git" clone [^\n]*--branch main /.test(step.run ?? ""));
    const checked = steps.findIndex((step) => /\bcheck --full\b/.test(step.run ?? ""));

    expect(fetched).toBeGreaterThanOrEqual(0);
    expect(checked).toBeGreaterThan(fetched);
    expect(steps.filter((step) => /treewide\.py/.test(step.run ?? ""))).toEqual([]);
  });
});

describe("the PR check runs no check job on a landing's PR or on one the machine pushed, which its pre-push, its builder or the closer judged before the push, and the job it skips carries a name the ruleset does not require, since a pending check run named check holds the PR though a green check status is posted (ADR-0008, #1345)", () => {
  const { check } = (parse(readFileSync(join(WORKFLOWS, "check.yml"), "utf8")) as Workflow & { jobs: Record<string, Job & { name?: string }> }).jobs;
  const runs = (head: string, sender: string) => holds(check?.if ?? "success()", { head, sender });

  it("skips a land/ head and a push by the machine, and runs on any other", () => {
    expect(runs("land/0123456789ab", OWNER)).toBe(false);
    expect(runs("ticket/811", MACHINE)).toBe(false);
    expect(runs("enrol/caller", MACHINE), "nothing posts a check status on enrol's own PR, so Lumaria#1149 sat blocked (#1386)").toBe(true);
    expect(runs("ticket/811", OWNER), "a hand push to a ticket branch was judged by no one").toBe(true);
    expect(runs("probe/1345", OWNER)).toBe(true);
    expect(runs("dependabot/npm_and_yarn/vitest-5.0.0", "dependabot[bot]")).toBe(true);
  });

  it("names the skipped job after who judged the head, and keeps the name check for the heads it runs on", () => {
    const named = [...String(check?.name ?? "").matchAll(/(startsWith\(github\.head_ref, 'land\/'\)|github\.event\.sender\.login == '[^']+'(?: && !startsWith\(github\.head_ref, 'enrol\/'\))?) && '([^']+)'/g)].map(([, by, name]): [string, string] => [by ?? "", name ?? ""]);

    expect(named.map(([by]) => by).sort()).toEqual(["startsWith(github.head_ref, 'land/')", `github.event.sender.login == '${MACHINE}' && !startsWith(github.head_ref, 'enrol/')`].sort());
    expect(named.every(([, name]) => name !== "check" && name.length > 0)).toBe(true);
    expect(check?.name).toMatch(/\|\| 'check' \}\}"?$/);
  });
});

describe("a red PR check keeps its whole log, not only the last 60 lines it prints", () => {
  it("names the log its verdict points at and uploads that file when the check ends red", () => {
    const { check } = (parse(readFileSync(join(WORKFLOWS, "check.yml"), "utf8")) as Workflow).jobs;
    const steps = check?.steps ?? [];
    const told = steps.find((step) => (step.run ?? "").includes("tail -n 60")) as Step;
    const runnerTemp = scratch("check-log-");
    const log = join(runnerTemp, "check-full-4baa50.log");
    writeFileSync(log, "unit: red\n");
    writeFileSync(join(runnerTemp, "check.out"), `check: red unit; log ${log}\n`);

    const { status, output } = ranStep(told, runnerTemp, { RUNNER_TEMP: runnerTemp });
    const kept = steps.find((step) => step.uses?.startsWith("actions/upload-artifact") === true);

    expect(status).toBe(0);
    expect(output.log).toBe(log);
    expect(kept?.with?.path).toBe(`\${{ steps.${told.id}.outputs.log }}`);
    const uploads = (named: string, failed: boolean) => holds(kept?.if ?? "success()", { steps: { [told.id ?? ""]: { outcome: "success", conclusion: "success", outputs: { log: named } } }, failed });
    expect([uploads(log, true), uploads("", true), uploads(log, false)]).toEqual([true, false, false]);
  });
});
