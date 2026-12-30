import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { fixing } from "./builder.part.ts";
import { rerunning } from "./rerun.part.ts";
import { execute, holds, scratch, script, skippedAll, wakeOutputs, workflowJobs, type WorkflowStep } from "./scenarios.ts";
import { MACHINE, OWNER } from "./spelled.ts";
import { ENROLLED_CALLER, REPAIR_RUNNER } from "./post.ts";

function onPath(tool: string): string {
  const dir = (process.env.PATH ?? "").split(":").find((folder) => existsSync(join(folder, tool)));
  if (dir === undefined) throw new Error(`${tool} is not on PATH`);
  return realpathSync(join(dir, tool));
}

const REPO = join(import.meta.dirname, "..");
const CALLER = join(REPO, ".github", "caller.yml");
const WORKFLOWS = join(REPO, ".github", "workflows");
const APP = "${{ steps.app.outputs.token }}";
const PINNED = join(REPO, ".github", "actions", "pinned", "action.yml");
const NEEDS = join(REPO, ".github", "actions", "needs", "action.yml");
const needsSteps = () => (parse(readFileSync(NEEDS, "utf8")) as { runs: { steps: (WorkflowStep & { "working-directory"?: string })[] } }).runs.steps;

interface Caller {
  name: string;
  "run-name": string;
  on: Record<string, unknown>;
  jobs: Record<string, Record<string, unknown>>;
}

const CALLED = ["tickets.yml", "specs.yml"];

const caller = () => parse(readFileSync(CALLER, "utf8")) as Caller;

interface Fired {
  event: string;
  action?: string;
  sender?: string;
  merged?: boolean;
  inputs?: Record<string, string>;
  red?: string[];
  stopped?: string[];
  outputs?: Record<string, Record<string, string>>;
}

function declared({ event, action = "" }: Fired): void {
  const trigger = caller().on[event] as { types?: string[] } | null | undefined;
  expect(Object.keys(caller().on), `the caller file declares ${event}`).toContain(event);
  if (trigger?.types !== undefined) expect(trigger.types, `the caller file declares ${event} ${action}`).toContain(action);
}

function builders() {
  const builds = Object.entries(workflowJobs("tickets.yml")).filter(([, { steps }]) => steps.some(({ run }) => (run ?? "").includes("bin/fix")));
  expect(builds.map(([name]) => name)).toEqual(["build"]);
  return builds.map(([name, { steps }]) => ({ name, steps, at: (found: (step: WorkflowStep) => boolean) => steps.findIndex(found) }));
}

function jobsRun({ red = [], stopped = [], outputs = {}, ...fired }: Fired, file = "tickets.yml"): string[] {
  declared(fired);
  const results: Record<string, { result: string; outputs?: Record<string, string> }> = {};
  for (const [name, job] of Object.entries(workflowJobs(file))) {
    const needs = Object.fromEntries([job.needs ?? []].flat().map((need) => [need, results[need] ?? { result: "skipped" }]));
    const failed = Object.values(needs).some(({ result }) => result !== "success");
    const ran = holds(job.if ?? "success()", { ...fired, needs, failed });
    results[name] = ran ? { result: red.includes(name) ? "failure" : stopped.includes(name) ? "cancelled" : "success", outputs: outputs[name] ?? {} } : { result: "skipped" };
  }
  return Object.entries(results).flatMap(([name, { result }]) => (result === "skipped" ? [] : [name]));
}

describe("a repo's tickets build through one caller file that holds only triggers and the call (#1135)", () => {
  it("holds a name, its triggers and the jobs that call tickets.yml and specs.yml on this repo's main with the caller's secrets, and nothing else (#1151)", () => {
    const { name, on, jobs, "run-name": runName, ...rest } = caller();

    expect(rest).toEqual({});
    expect(typeof runName).toBe("string");
    expect(typeof name).toBe("string");
    expect(Object.keys(on).sort()).toEqual(["issues", "pull_request", "schedule", "workflow_dispatch"]);
    expect(Object.values(jobs)).toEqual(CALLED.map((file) => ({ uses: `collod873/claude-workflow/.github/workflows/${file}@main`, secrets: "inherit" })));
  });

  it("answers each trigger the caller holds: a ticket labelled builds, lands and closes in its own run, a closed issue is stripped and reconciled, reconcile alone waking what it blocked (ADR-0012, #1606)", () => {
    const woken = { wake: { build: "true" } };
    expect(jobsRun({ event: "issues", action: "labeled", outputs: woken })).toEqual(["wake", "build", "reconcile"]);
    expect(jobsRun({ event: "issues", action: "labeled", sender: MACHINE, outputs: woken })).toEqual(["wake", "build", "reconcile"]);
    expect(jobsRun({ event: "issues", action: "unlabeled", sender: MACHINE, outputs: woken })).toEqual(["wake", "build", "reconcile"]);
    expect(jobsRun({ event: "issues", action: "unlabeled", sender: MACHINE, outputs: { wake: { build: "false" } } })).toEqual(["wake", "reconcile"]);
    expect(jobsRun({ event: "issues", action: "opened", sender: MACHINE })).toEqual(["reconcile"]);
    expect(jobsRun({ event: "issues", action: "labeled", sender: "stranger" })).toEqual(["reconcile"]);
    expect(jobsRun({ event: "issues", action: "closed" })).toEqual(["strip", "reconcile"]);
  });

  it("builds a woken ticket or spec of a repo on session builds in one session on the owner's own PC runner, and nothing of the old stages", () => {
    expect(jobsRun({ event: "issues", action: "labeled", outputs: { wake: { session: "true", build: "false" } } })).toEqual(["wake", "session", "reconcile"]);
    expect(workflowJobs("tickets.yml").session?.["runs-on"]).toBe(REPAIR_RUNNER);
  });

  it("reconciles a pull request closing, merged or not, so what it blocked wakes, where Mezzanine#1710 sat waiting on kit-sync PR #1711 after it merged", () => {
    expect(jobsRun({ event: "pull_request", action: "closed", merged: true })).toEqual(["reconcile"]);
    expect(jobsRun({ event: "pull_request", action: "closed", merged: false })).toEqual(["reconcile"]);
    expect(jobsRun({ event: "pull_request", action: "closed", merged: true }, "specs.yml")).toEqual([]);
  });

  it("reconciles every 15 minutes, on the machine clock's dispatch that names no rerun or probe, and on every machine event, one pass at a time per repo, so a ticket whose blockers closed builds whatever order the events came in (#1606)", () => {
    expect(caller().on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    expect(jobsRun({ event: "schedule" })).toEqual(["reconcile"]);
    expect(jobsRun({ event: "schedule" }, "specs.yml")).toEqual([]);
    expect(jobsRun({ event: "workflow_dispatch", inputs: { ticket: "0" } })).toEqual(["reconcile"]);
    expect(jobsRun({ event: "workflow_dispatch", inputs: { ticket: "1", rerun: "77" } }).includes("reconcile")).toBe(false);
    expect(jobsRun({ event: "workflow_dispatch", inputs: { ticket: "0", probe: "ls" } }).includes("reconcile")).toBe(false);
    const { concurrency, steps } = workflowJobs("tickets.yml").reconcile ?? { steps: [] };
    expect(concurrency).toEqual({ group: "reconcile-${{ github.repository }}", "cancel-in-progress": false });
    expect(steps.some(({ run }) => /bin\/reconcile\b/.test(run ?? ""))).toBe(true);
  });

  it("hands reconcile the issue that closed, and nothing on any other event, so a dependent in another repo wakes on the close itself, where Mezzanine#2080 waited on design-kit#347 for a clock that ran twice that day", () => {
    const step = workflowJobs("tickets.yml").reconcile?.steps.find(({ run }) => /bin\/reconcile\b/.test(run ?? ""));
    const argsOn = (event: object) => {
      const root = scratch("reconcile-step-");
      writeFileSync(join(root, "event.json"), JSON.stringify(event));
      script(join(root, "bin", "reconcile"), 'printf \'%s\\n\' "$@" >"$(dirname "$0")/../argv"\n');
      script(join(root, "step"), step?.run ?? "");
      const ran = execute(join(root, "step"), root, { GITHUB_EVENT_PATH: join(root, "event.json"), REPO: "collod873/design-kit", GH_TOKEN: "app" });
      expect(ran.status, ran.stderr).toBe(0);
      return readFileSync(join(root, "argv"), "utf8").trimEnd().split("\n");
    };

    expect(argsOn({ action: "closed", issue: { number: 347 } })).toEqual(["--repo", "collod873/design-kit", "--closed", "347"]);
    expect(argsOn({ action: "labeled", issue: { number: 347 } })).toEqual(["--repo", "collod873/design-kit"]);
    expect(argsOn({ action: "closed", pull_request: { number: 348 } })).toEqual(["--repo", "collod873/design-kit"]);
    expect(argsOn({ schedule: "*/15 * * * *" })).toEqual(["--repo", "collod873/design-kit"]);
  });

  it("names its run by no event it does not hear, so a ticket's PR or a CI run names no run that starts nothing (#1447)", () => {
    const named = [...caller()["run-name"].matchAll(/github\.event_name == '(\w+)'/g)].map(([, event]) => event ?? "");

    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((event) => !Object.hasOwn(caller().on, event))).toEqual([]);
  });

  it("enrols this repo too on a push to its main, from a workflow of its own the caller file does not carry to enrolled repos, beside every repo the App reaches that holds the caller file, so its caller file follows the move within a minute (#1386, #1447)", () => {
    expect((parse(readFileSync(join(WORKFLOWS, "enrol.yml"), "utf8")) as { on: unknown }).on).toEqual({ push: { branches: ["main"] }, workflow_dispatch: { inputs: { repo: { description: "owner/repo to enrol", required: true } } } });
    const step = workflowJobs("enrol.yml").enrol?.steps.find(({ run }) => /bin\/enrol\b/.test(run ?? ""));
    const root = scratch("enrol-step-");
    const calls = join(root, "calls");
    script(join(root, "path", "gh"), ['case "$*" in', "  \"api installation/repositories\"*) printf '%s\\n' collod873/claude-workflow collod873/Lumaria collod873/PW-Onboarding ;;", "  *PW-Onboarding/contents*) exit 1 ;;", "esac", ""].join("\n"));
    script(join(root, "bin", "enrol"), `printf '%s\\n' "$*" >>"${calls}"\n`);

    const ran = execute("bash", root, { PATH: `${join(root, "path")}:${process.env.PATH}`, GITHUB_REPOSITORY: "collod873/claude-workflow", RUNNER_TEMP: root }, ["-e", "-c", step?.run ?? ""]);
    const ruled = execute("bash", root, { RUNNER_TEMP: root }, ["-e", "-c", workflowJobs("enrol.yml").enrol?.steps.find(({ id }) => id === "release-rules")?.run ?? ""]);

    expect([ran.status, ruled.status]).toEqual([0, 0]);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["collod873/claude-workflow --caller", "collod873/Lumaria --caller", "collod873/claude-workflow --release", "collod873/Lumaria --release"]);
  });

  it("enrols one repo on dispatch with every secret it sets, so a session enrols a repo with no step from the owner", () => {
    const step = workflowJobs("enrol.yml")["enrol-one"]?.steps.find(({ run }) => /bin\/enrol\b/.test(run ?? ""));

    expect(step?.run).toBe('CLAUDE_CODE_OAUTH_TOKEN="$TOKEN_TO_SET" CLAUDE_CODE_OAUTH_TOKEN_2="$SECOND_TOKEN_TO_SET" bin/enrol "$REPO"');
    expect(Object.keys(step?.env ?? {}).sort()).toEqual(["CORE_APP_PRIVATE_KEY", "GH_TOKEN", "REPO", "SECOND_TOKEN_TO_SET", "TOKEN_TO_SET"]);
  });

  it("hands a run whose stage job ended red, was cancelled or timed out to a dispatch of the caller file, and on that dispatch only re-runs it or calls the owner, no build starting (#1225)", () => {
    const named = { which: { ticket: "828" }, wake: { build: "true" } };
    const handed = { event: "workflow_dispatch", action: "", inputs: { ticket: "828", rerun: "4417/1" }, outputs: named };

    expect(jobsRun({ event: "issues", action: "labeled", sender: OWNER, red: ["wake"] })).toEqual(["wake", "reconcile", "dispatch-rerun"]);
    expect(jobsRun({ event: "issues", action: "labeled", sender: OWNER, red: ["build"], outputs: named })).toEqual(["wake", "build", "reconcile", "dispatch-rerun"]);
    expect(jobsRun({ event: "issues", action: "labeled", sender: OWNER, stopped: ["build"], outputs: named })).toEqual(["wake", "build", "reconcile", "dispatch-rerun"]);
    expect(jobsRun({ event: "issues", action: "closed", stopped: ["strip"] })).toEqual(["strip", "reconcile", "dispatch-rerun"]);
    const woken = { wake: { spec: "true", research: "true" } };
    expect(jobsRun({ event: "issues", action: "labeled", sender: OWNER, red: ["wake"] }, "specs.yml")).toEqual(["wake", "dispatch-rerun"]);
    expect(jobsRun({ event: "issues", action: "labeled", sender: OWNER, red: ["spec"], outputs: woken }, "specs.yml")).toEqual(["wake", "spec", "research", "dispatch-rerun"]);
    expect(jobsRun({ event: "issues", action: "labeled", sender: OWNER, outputs: woken }, "specs.yml")).toEqual(["wake", "spec", "research"]);
    expect(jobsRun(handed)).toEqual(["rerun"]);
    expect(jobsRun(handed, "specs.yml")).toEqual([]);
    expect(jobsRun({ ...handed, red: ["rerun"] })).toEqual(["rerun"]);
  });

  it("carries the optional rerun input in the caller bin/enrol writes and in this repo's caller, beside the ticket every dispatch fills (#1225)", () => {
    const inputs = (text: string) => (parse(text) as { on: { workflow_dispatch: { inputs: Record<string, unknown> } } }).on.workflow_dispatch.inputs;

    for (const text of [readFileSync(CALLER, "utf8"), readFileSync(join(WORKFLOWS, ENROLLED_CALLER), "utf8")]) {
      expect(inputs(text)).toMatchObject({ rerun: { required: false }, ticket: { required: true } });
    }
  });

  describe("runs a probe a dispatch names in the builder's own environment, and nothing else (#1251)", () => {
    const probed = { event: "workflow_dispatch", action: "", inputs: { ticket: "0", probe: "check" }, outputs: { which: { ticket: "0" } } };
    const steps = () => workflowJobs("tickets.yml").probe?.steps ?? [];
    const step = (id: string) => steps().find((one) => one.id === id);
    const readying = (job: string) =>
      (workflowJobs("tickets.yml")[job]?.steps ?? [])
        .filter(({ id }) => ["checkout", "setup-node", "pinned", "npm-ci", "database", "logs", "stage"].includes(id ?? ""))
        .map(({ if: _when, with: given, ...rest }) => ({ ...rest, with: { ...given, "persist-credentials": undefined } }));

    it("starts the probe job alone, whether it ends green or red, so no builder, fix or rerun starts and no owner is called", () => {
      expect(jobsRun(probed)).toEqual(["probe"]);
      expect(jobsRun({ ...probed, red: ["probe"] })).toEqual(["probe"]);
      expect(jobsRun(probed, "specs.yml")).toEqual([]);
      expect(steps().filter(({ uses }) => uses?.startsWith("./.github/actions/call-owner") === true)).toEqual([]);
    });

    it("readies the tree with the build job's own steps, keeping no token in the tree's checkout", () => {
      expect(readying("probe").map(({ uses, id }) => uses ?? id)).toEqual(readying("build").map(({ uses, id }) => uses ?? id));
      expect(step("checkout")?.with?.["persist-credentials"]).toBe(false);
    });

    it("runs a script probe by default and a claude probe when probe_with names claude, handing neither a GitHub token", () => {
      const ran = (probeWith: string | undefined) => ["probe-script", "probe-claude"].filter((id) => holds(step(id)?.if ?? "success()", { inputs: probeWith === undefined ? {} : { probe_with: probeWith } }));

      expect(ran(undefined)).toEqual(["probe-script"]);
      expect(ran("script")).toEqual(["probe-script"]);
      expect(ran("claude")).toEqual(["probe-claude"]);
      for (const id of ["probe-script", "probe-claude"]) expect(Object.keys(step(id)?.env ?? {}).filter((name) => /GH_TOKEN|GITHUB_TOKEN/.test(name)), id).toEqual([]);
      expect(step("probe-script")?.env?.PROBE).toBe("${{ github.event.inputs.probe }}");
    });
  });

  it("takes from a dispatch the inputs bin/rerun sends, reading none the caller file does not declare and declaring none no job reads (#1447)", () => {
    const { calls, dispatch } = rerunning({ calledFrom: "collod873/Lumaria/.github/workflows/machine.yml@refs/heads/main" });
    expect(dispatch().status).toBe(0);
    const wake = calls().find((args) => args[0] === "workflow" && args[1] === "run") ?? [];
    const sent = wake.flatMap((arg, at) => (wake[at - 1] === "-f" ? [arg.split("=")[0] ?? ""] : []));
    const read = [...new Set(CALLED.flatMap((file) => [...readFileSync(join(REPO, ".github", "workflows", file), "utf8").matchAll(/github\.event\.inputs\.(\w+)/g)].map(([, input]) => input ?? "")))];
    const inputs = Object.entries((caller().on.workflow_dispatch as { inputs: Record<string, { required: boolean }> }).inputs);

    expect(sent.filter((input) => inputs.some(([declared, { required }]) => declared === input && required)).sort()).toEqual(inputs.filter(([, { required }]) => required).map(([input]) => input).sort());
    expect(read.filter((input) => !inputs.some(([declared]) => declared === input))).toEqual([]);
    expect(sent.filter((input) => !inputs.some(([declared]) => declared === input))).toEqual([]);
    expect(inputs.map(([declared]) => declared).filter((declared) => !read.includes(declared))).toEqual([]);
  });

  it.each(CALLED)("%s checks the machine out at the workspace and the caller's tree apart under tree/, and makes every GitHub call with the App's token", (file) => {
    const text = readFileSync(join(REPO, ".github", "workflows", file), "utf8");
    const { on, permissions, jobs } = parse(text) as { on: unknown; permissions: unknown; jobs: Record<string, { env?: Record<string, string> }> };

    expect(on).toEqual({ workflow_call: null });
    expect(permissions).toEqual({});
    for (const [name, job] of Object.entries(jobs)) expect(job.env?.GH_REPO, name).toBe("${{ github.repository }}");
    expect(text).not.toMatch(/github\.token|secrets\.GITHUB_TOKEN/);
    for (const [name, { steps }] of Object.entries(workflowJobs(file))) {
      const [app, machine] = steps;
      expect(app?.uses, name).toMatch(/^actions\/create-github-app-token@/);
      expect(app?.with?.owner, name).toBe("${{ github.repository_owner }}");
      expect(machine?.uses, name).toMatch(/^actions\/checkout@/);
      expect(machine?.with, name).toMatchObject({ repository: "${{ github.repository_owner }}/claude-workflow", ref: "main", token: APP });
      expect(machine?.with?.path, name).toBeUndefined();
      for (const step of steps.slice(2).filter((later) => later.uses?.startsWith("actions/checkout@") === true)) expect(step.with, name).toMatchObject({ path: "tree", token: APP });
      for (const step of steps.filter((later) => later.env !== undefined)) {
        if (step.env?.GH_TOKEN !== undefined) expect(step.env.GH_TOKEN, `${name} ${step.id ?? ""}`).toBe(APP);
      }
      const minters = new Set(steps.filter((step) => step.uses?.startsWith("actions/create-github-app-token@") === true).map(({ id }) => id));
      for (const step of steps.filter((later) => later.uses?.startsWith("./.github/actions/call-owner") === true)) {
        const named = [...String(step.with?.token).matchAll(/steps\.([\w-]+)\.outputs\.token/g)].map(([, id]) => id);
        expect(named.length, name).toBeGreaterThan(0);
        for (const id of named) expect(minters.has(id), `${name} owner call token from ${id ?? ""}`).toBe(true);
      }
      for (const step of steps.filter((later) => (later.run ?? "").includes("$GITHUB_WORKSPACE/bin/"))) expect((step as WorkflowStep & { "working-directory"?: string })["working-directory"], `${name} ${step.id ?? ""}`).toBe("tree");
    }
  });

  it("tells the builder it runs in a tree that is not the machine's, so a machine fault is filed here and not landed on the tree's main (#1143)", () => {
    const builder = workflowJobs("tickets.yml").build?.steps.find(({ id }) => id === "fix");

    expect(builder?.env?.CALLED_FROM).toBe("${{ github.workflow_ref }}");
  });

  it("ends taking waiting off Lumaria #828 with its PR open in Lumaria: the build job starts and holds, its fix step runs, and the builder, given the repo and caller the workflow resolves there, lands it through the real check and closes it (#1146, ADR-0012)", () => {
    const unlabeled = { action: "unlabeled", label: "waiting", sender: MACHINE, labels: ["ticket"] };
    const { build: job, wake } = workflowJobs("tickets.yml");
    const fix = job?.steps.find(({ id }) => id === "fix");
    const { build } = wakeOutputs(unlabeled);
    const steps = { ...skippedAll(job?.steps ?? []), admit: { outcome: "success", conclusion: "success", outputs: { admitted: "true" } }, start: { outcome: "success", conclusion: "success", outputs: { branch: "ticket/828" } } };
    const lumaria: Record<string, string> = { "github.repository": "collod873/Lumaria", "github.workflow_ref": "collod873/Lumaria/.github/workflows/machine.yml@refs/heads/main" };
    const resolved = (value: unknown) => (typeof value !== "string" ? undefined : value.replace(/^\$\{\{ ([\w.]+) \}\}$/, (_, name: string) => lumaria[name] ?? ""));
    const real = onPath("check");
    const contract = '{ "steps": { "integration": { "run": "true", "needs": ["DATABASE_URL"] } } }\n';
    const check = `DATABASE_URL=postgres://localhost/postgres CI=true "${real}" "$@"\n`;

    expect(holds(wake?.if ?? "", unlabeled)).toBe(true);
    expect(build).toBe("true");
    expect(holds(job?.if ?? "", { ...unlabeled, needs: { wake: { result: "success", outputs: { build: build ?? "" } } } })).toBe(true);
    expect(holds(fix?.if ?? "", { steps })).toBe(true);
    const repo = resolved(job?.env?.GH_REPO);
    const calledFrom = resolved(fix?.env?.CALLED_FROM);
    expect({ repo, calledFrom }).toEqual({ repo: lumaria["github.repository"], calledFrom: lumaria["github.workflow_ref"] });
    const { run, landed } = fixing({ ticket: "828", claude: "printf 'export const shaped = 2;\\n' >src/ticket-shape.ts\n", contract, check, repo, calledFrom });
    const result = run("828");
    expect(result.status, result.stderr).toBe(0);
    expect(landed().map((line) => line.split(" ").slice(1).join(" "))).toEqual(["--ticket 828 --approved it builds the Why"]);
  });

  it("hands the builder the App's key in a file its own step writes, never in the env of the step the model runs under, so bin/land runs on a token minted just before it (#1504)", () => {
    const { build } = workflowJobs("tickets.yml");
    const steps = build?.steps ?? [];
    const fix = steps.find(({ id }) => id === "fix");
    const keyed = steps.find(({ id }) => id === "app-key");
    const temp = scratch("runner-temp-");
    const key = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
    const actions: Record<string, string> = { "secrets.CORE_APP_PRIVATE_KEY": key, "vars.CORE_APP_CLIENT_ID": "Iv23liAppClient", "runner.temp": temp };
    const resolved = (value: unknown) => String(value).replace(/\$\{\{ ([\w.]+) \}\}/g, (_, name: string) => actions[name] ?? "");
    const ownEnv = Object.fromEntries(Object.entries(keyed?.env ?? {}).map(([name, value]) => [name, resolved(value)]));

    expect(steps.indexOf(keyed ?? {})).toBeGreaterThan(-1);
    expect(steps.indexOf(keyed ?? {})).toBeLessThan(steps.indexOf(fix ?? {}));
    expect(keyed?.if).toBe(fix?.if);
    expect(Object.values(fix?.env ?? {}).filter((value) => /CORE_APP_PRIVATE_KEY|CORE_APP_CLIENT_ID/.test(String(value)))).toEqual([]);
    expect(execute("bash", temp, { RUNNER_TEMP: temp, ...ownEnv }, ["-e", "-c", keyed?.run ?? ""]).status).toBe(0);
    const { run, ranWith } = fixing({ claude: "printf 'export const shaped = 2;\\n' >src/ticket-shape.ts\n", appKeyFile: resolved(fix?.env?.APP_KEY_FILE) });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(ranWith("land").map((dump) => /^GH_TOKEN=(.*)$/m.exec(dump)?.[1])).toEqual([expect.stringMatching(/^minted-\d+$/)]);
    for (const model of ranWith("claude")) expect(model).not.toContain(key.split("\n")[1]);
  });

  it.each([["tickets.yml", "build"], ["specs.yml", "spec"]])("writes the App's key file in %s with the key in no command's arguments, since ps on the PC would print it (#1862)", (workflow, jobName) => {
    const step = workflowJobs(workflow)[jobName]?.steps.find(({ id }) => id === "app-key");
    const root = scratch("app-key-step-");
    script(join(root, "bin", "jq"), `printf '%s\\n' "$@" >"${join(root, "jq-args")}"\nPATH=\${PATH#*:} exec jq "$@"\n`);

    const ran = execute("bash", root, { PATH: `${join(root, "bin")}:${process.env.PATH}`, RUNNER_TEMP: root, CLIENT_ID: "Iv23liAppClient", KEY: "the-private-key" }, ["-e", "-c", step?.run ?? ""]);

    expect(ran.status, ran.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(root, "app-key.json"), "utf8"))).toEqual({ clientId: "Iv23liAppClient", key: "the-private-key" });
    expect(readFileSync(join(root, "jq-args"), "utf8")).not.toContain("the-private-key");
  });

  it("saves the builder's session from its build, red or green, which GitHub otherwise gives a read-only cache on an issue (#1180)", () => {
    const saving = Object.entries(workflowJobs("tickets.yml")).filter(([, job]) => job.steps.some((step) => step.uses?.startsWith("actions/cache/save@") === true));

    expect(saving.map(([name]) => name)).toEqual(["build"]);
    for (const [name, job] of saving) {
      expect(job["cache-mode"], `${name} writes the cache`).toBe("write");
      const save = job.steps.find((step) => step.uses?.startsWith("actions/cache/save@") === true);
      const saves = (outcome: string) => holds(save?.if ?? "success()", { steps: { fix: { outcome, conclusion: outcome } }, failed: outcome === "failure" });
      expect([saves("success"), saves("failure"), saves("skipped")], name).toEqual([true, true, false]);
    }
  });

  describe("readies the Node and package manager a tree pins for its setup and gate, and keeps the machine on its own Node (#1138)", () => {
    const pinnedSteps = () => (parse(readFileSync(PINNED, "utf8")) as { runs: { steps: (WorkflowStep & { "working-directory"?: string })[] } }).runs.steps;
    const nodes = () => pinnedSteps().filter(({ uses }) => uses?.startsWith("actions/setup-node@") === true);
    const readied = (manifest: Record<string, unknown> | undefined, { stubbed = true, corepack = true } = {}) => {
      const root = scratch("pinned-");
      const calls = join(root, "calls");
      const nodeBin = join(root, "node-bin");
      const githubEnv = join(root, "github-env");
      mkdirSync(join(root, "tree"));
      execute("git", join(root, "tree"), {}, ["init", "--quiet"]);
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
      writeFileSync(githubEnv, "");
      if (manifest !== undefined) writeFileSync(join(root, "tree", "package.json"), JSON.stringify(manifest));
      const npm = `printf 'npm %s\\n' "$*" >>"${calls}"\n`;
      script(join(root, "spare", "corepack"), `printf '%s %s\\n' "$PWD" "$*" >>"${calls}"\n`);
      script(join(nodeBin, "npm"), corepack ? npm : `${npm}cp "${join(root, "spare", "corepack")}" "${nodeBin}/"\n`);
      symlinkSync(process.execPath, join(nodeBin, "node"));
      if (!stubbed) symlinkSync(join(dirname(process.execPath), "corepack"), join(nodeBin, "corepack"));
      else if (corepack) symlinkSync(join(root, "spare", "corepack"), join(nodeBin, "corepack"));
      const step = pinnedSteps().find(({ run }) => run !== undefined);
      const ran = execute("bash", join(root, step?.["working-directory"] ?? ""), { PATH: `${nodeBin}:/usr/bin:/bin`, GITHUB_ENV: githubEnv, COREPACK_HOME: join(root, "corepack-home"), ...(step?.env as Record<string, string>) }, ["-e", "-c", step?.run ?? ""]);
      expect(ran.status, ran.stderr).toBe(0);
      const ranPnpm = () => execute("bash", join(root, "tree"), { PATH: `${/^TREE_PATH=(.*)$/m.exec(readFileSync(githubEnv, "utf8"))?.[1] ?? ""}:/usr/bin:/bin`, COREPACK_HOME: join(root, "corepack-home") }, ["-c", "pnpm --version"]);
      return {
        tree: join(root, "tree"),
        calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((line) => line.replaceAll(root, "")) : [],
        handed: readFileSync(githubEnv, "utf8").replaceAll(root, ""),
        ranPnpm,
      };
    };

    it("in every job that runs the builder, after the tree is checked out and the machine's own Node, and before anything installs or the builder starts", () => {
      for (const { name, steps, at } of builders()) {
        const pinned = at(({ uses }) => uses === "./.github/actions/pinned");

        expect(pinned, name).toBeGreaterThan(at(({ id }) => id === "checkout"));
        expect(steps.slice(pinned).filter(({ uses }) => uses?.startsWith("actions/setup-node@") === true), name).toEqual([]);
        expect(pinned, name).toBeLessThan(at(({ id }) => id === "npm-ci"));
        expect(pinned, name).toBeLessThan(at(({ run }) => (run ?? "").includes("bin/fix")));
      }
    });

    it("sets up the Node the tree's .nvmrc names, or 24 when it names none, hands it on as TREE_PATH, and leaves Node 24 first on the job's PATH for the machine", () => {
      const [tree, machine, ...more] = nodes();
      const steps = pinnedSteps();
      const nodeAt = steps.flatMap(({ uses }, at) => (uses?.startsWith("actions/setup-node@") === true ? [at] : []));
      const handing = steps.findIndex(({ run }) => (run ?? "").includes("TREE_PATH"));

      expect(more).toEqual([]);
      expect(String(tree?.with?.["node-version-file"])).toContain("tree/.nvmrc");
      expect(machine?.with?.["node-version"]).toBe(24);
      expect(nodeAt[0]).toBeLessThan(handing);
      expect(nodeAt[1]).toBeGreaterThan(handing);
      expect(readied({ name: "unpinned" }).handed).toBe("TREE_PATH=/node-bin\n");
    });

    it("readies the package manager the tree's package.json pins beside the tree's Node, under packageManager or devEngines, and nothing when it pins none or has no package.json", () => {
      const readying = ["/tree enable --install-directory /node-bin", "/tree install"];

      expect(readied({ packageManager: "pnpm@11.7.0" }).calls).toEqual(readying);
      expect(readied({ devEngines: { packageManager: { name: "pnpm", version: "11.7.0" } } }).calls).toEqual(readying);
      expect(readied({ packageManager: "pnpm@11.7.0" }, { corepack: false }).calls).toEqual(["npm install --global corepack@latest", ...readying]);
      expect(readied({ name: "unpinned" }).calls).toEqual([]);
      expect(readied(undefined).calls).toEqual([]);
    });

    it("runs an extensionless CommonJS tool in a tree with no package.json as CommonJS, not as the machine's ES module scope, and leaves git status clean (#1631)", () => {
      const { tree } = readied(undefined);
      mkdirSync(join(tree, "tools"));
      writeFileSync(join(tree, "tools", "prod-db"), "#!/usr/bin/env node\nconst { join } = require(\"node:path\");\nconsole.log(join(\"common\", \"js\"));\n");
      execute("git", tree, {}, ["add", "tools"]);

      const tool = execute(process.execPath, tree, {}, [join(tree, "tools", "prod-db")]);
      const status = execute("git", tree, {}, ["status", "--porcelain", "--untracked-files=all"]);

      expect(tool.stderr).toBe("");
      expect(tool.stdout.trim()).toBe("common/js");
      expect(status.stdout).toBe("A  tools/prod-db\n");
    });

    it("leaves a tree's own package.json as it is (#1631)", () => {
      const { tree } = readied({ type: "module", name: "own" });

      expect(JSON.parse(readFileSync(join(tree, "package.json"), "utf8"))).toEqual({ type: "module", name: "own" });
    });

    it("leaves a tree like Lumaria's running the pnpm its package.json pins from the tree's own directory, through the real corepack", () => {
      const pnpm = readied({ packageManager: "pnpm@11.7.0" }, { stubbed: false }).ranPnpm();

      expect(pnpm.status, pnpm.stderr).toBe(0);
      expect(pnpm.stdout.trim()).toBe("11.7.0");
    });
  });

  describe("gives the builder the Postgres a step of the tree's contract needs as DATABASE_URL, so its check runs that step and leaves its receipt (#1202)", () => {
    const readied = (contract: string | undefined, { stale = false } = {}) => {
      const root = scratch("database-");
      const calls = join(root, "calls");
      const githubEnv = join(root, "github-env");
      mkdirSync(join(root, "tree", ".claude"), { recursive: true });
      writeFileSync(githubEnv, "");
      if (contract !== undefined) writeFileSync(join(root, "tree", ".claude", "contract.json"), contract);
      script(join(root, "bin", "docker"), `printf '%s\\n' "$*" >>"${calls}"\ncase $1 in\n  port) printf '127.0.0.1:49153\\n' ;;\n  ps) ${stale ? "printf 'c0ffee\\n'" : ":"} ;;\nesac\n`);
      const [step, ...more] = needsSteps();
      expect(more).toEqual([]);
      const ran = execute("bash", join(root, step?.["working-directory"] ?? ""), { PATH: `${join(root, "bin")}:/usr/bin:/bin`, GITHUB_ENV: githubEnv, GITHUB_REPOSITORY: "collod873/Lumaria", RUNNER_NAME: "GitHub Actions 7", SECRETS: "{}" }, ["-e", "-c", step?.run ?? ""]);
      expect(ran.status, ran.stderr).toBe(0);
      return { calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [], handed: readFileSync(githubEnv, "utf8") };
    };

    it("starts postgres:16 on a free port and hands its address on as DATABASE_URL once it takes connections, when a step needs DATABASE_URL", () => {
      const { calls, handed } = readied('{ "steps": { "lint": { "run": "true" }, "integration": { "run": "true", "needs": ["BASE_URL", "DATABASE_URL"] } } }\n');

      expect(calls[0]).toBe("ps --all --quiet --filter name=^database-collod873-Lumaria-GitHub-Actions-7$");
      expect(calls[1]).toMatch(/^run --quiet --detach --name database-collod873-Lumaria-GitHub-Actions-7 --publish 127\.0\.0\.1::5432 .*postgres:16$/);
      expect(calls.slice(2)).toEqual(["exec database-collod873-Lumaria-GitHub-Actions-7 pg_isready --quiet --host 127.0.0.1", "port database-collod873-Lumaria-GitHub-Actions-7 5432/tcp"]);
      expect(handed).toBe("DATABASE_URL=postgres://postgres:postgres@localhost:49153/postgres\n");
    });

    it("starts it too when the contract's top-level needs names DATABASE_URL, without counting it as a key the secrets lack (#1626)", () => {
      const { calls, handed } = readied('{ "needs": ["DATABASE_URL"], "steps": { "integration": { "run": "true" } } }\n');

      expect(calls[1]).toMatch(/^run --quiet --detach --name database-collod873-Lumaria-GitHub-Actions-7 /);
      expect(handed).toBe("DATABASE_URL=postgres://postgres:postgres@localhost:49153/postgres\n");
    });

    it("clears the Postgres its runner's last job left, since a PC runner keeps its containers between jobs", () => {
      const { calls } = readied('{ "steps": { "integration": { "run": "true", "needs": ["DATABASE_URL"] } } }\n', { stale: true });

      expect(calls[1]).toBe("rm --force c0ffee");
      expect(calls[2]).toMatch(/^run .*--name database-collod873-Lumaria-GitHub-Actions-7 /);
    });

    it("starts nothing and hands nothing on when no step needs DATABASE_URL, the contract has no steps, or the tree has no contract", () => {
      for (const contract of ['{ "steps": { "integration": { "run": "true", "needs": ["BASE_URL"] } } }\n', '{ "stop": "true" }\n', undefined]) {
        expect(readied(contract), contract).toEqual({ calls: [], handed: "" });
      }
    });

    it("in every job that runs the builder, after the tree is checked out and before the builder starts", () => {
      for (const { name, steps, at } of builders()) {
        const database = at(({ uses }) => uses === "./.github/actions/needs");

        expect(database, name).toBeGreaterThan(at(({ id }) => id === "checkout"));
        expect(database, name).toBeLessThan(at(({ run }) => (run ?? "").includes("bin/fix")));
        expect(steps[database]?.if, name).toBe(steps[at(({ id }) => id === "npm-ci")]?.if);
      }
    });
  });
});

function githubEnvOf(written: string): Record<string, string> {
  const lines = written.split("\n");
  const env: Record<string, string> = {};
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? "";
    const [name = "", delimiter] = line.split("<<");
    if (delimiter === undefined) {
      if (line.includes("=")) env[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1);
      continue;
    }
    const ends = lines.indexOf(delimiter, at + 1);
    env[name] = lines.slice(at + 1, ends).join("\n");
    at = ends;
  }
  return env;
}

describe("a stage gets each key its repo's contract names under needs, from the repo's secrets, where 10 of 11 sentences Mezzanine's done checks put to the owner on 11-01 lacked a key the runner did not have (#1626)", () => {
  const handedKeys = (contract: string | undefined, secrets: Record<string, string>) => {
    const root = scratch("keys-");
    const githubEnv = join(root, "github-env");
    mkdirSync(join(root, "tree", ".claude"), { recursive: true });
    writeFileSync(githubEnv, "");
    if (contract !== undefined) writeFileSync(join(root, "tree", ".claude", "contract.json"), contract);
    const [step, ...more] = needsSteps();
    expect(more).toEqual([]);
    const ran = execute("bash", join(root, step?.["working-directory"] ?? ""), { PATH: "/usr/bin:/bin", GITHUB_ENV: githubEnv, SECRETS: JSON.stringify(secrets) }, ["-e", "-c", step?.run ?? ""]);
    expect(ran.status, ran.stderr).toBe(0);
    return { env: githubEnvOf(readFileSync(githubEnv, "utf8")), said: ran.stdout };
  };

  it("hands on each named key the repo's secrets hold, a multi-line one whole, and none it does not name", () => {
    const { env } = handedKeys('{ "needs": ["STRIPE_SECRET_KEY", "VAPID_PRIVATE_KEY"], "steps": {} }\n', { STRIPE_SECRET_KEY: "sk_test_1", VAPID_PRIVATE_KEY: "-----BEGIN-----\nabc\n-----END-----", CORE_APP_PRIVATE_KEY: "machine only" });

    expect(env.STRIPE_SECRET_KEY).toBe("sk_test_1");
    expect(env.VAPID_PRIVATE_KEY).toBe("-----BEGIN-----\nabc\n-----END-----");
    expect(env.CORE_APP_PRIVATE_KEY).toBeUndefined();
    expect(env.UNSET_KEYS).toBeUndefined();
  });

  it("names in UNSET_KEYS and the job's log each named key the repo's secrets lack, so a spec's reviewer answers a closing line resting on one unrun, naming the key", () => {
    const { env, said } = handedKeys('{ "needs": ["STRIPE_SECRET_KEY", "TWILIO_AUTH_TOKEN", "RESEND_API_KEY"] }\n', { STRIPE_SECRET_KEY: "sk_test_1" });

    expect(env.UNSET_KEYS).toBe("TWILIO_AUTH_TOKEN,RESEND_API_KEY");
    expect(said).toContain("TWILIO_AUTH_TOKEN,RESEND_API_KEY");
  });

  it("hands nothing on when the contract names no keys or the tree has no contract", () => {
    for (const contract of ['{ "steps": { "integration": { "run": "true", "needs": ["BASE_URL"] } } }\n', undefined]) {
      expect(handedKeys(contract, { STRIPE_SECRET_KEY: "sk_test_1" }).env.STRIPE_SECRET_KEY, contract).toBeUndefined();
    }
  });

  it("in every job that readies a stage's tree, with the repo's secrets, after the tree is checked out and before any stage starts", () => {
    const jobs = ["tickets.yml", "specs.yml"].flatMap((file) => Object.entries(workflowJobs(file)).filter(([, { steps }]) => steps.some(({ uses }) => uses === "./.github/actions/needs")).map(([name, { steps }]) => ({ name: `${file} ${name}`, steps })));
    expect(jobs.map(({ name }) => name)).toEqual(["tickets.yml build", "tickets.yml probe", "specs.yml spec"]);
    for (const { name, steps } of jobs) {
      const at = (found: (step: WorkflowStep) => boolean) => steps.findIndex(found);
      const keys = at(({ uses }) => uses === "./.github/actions/needs");

      expect(steps[keys]?.with, name).toEqual({ secrets: "${{ toJSON(secrets) }}" });
      expect(keys, name).toBeGreaterThan(at(({ id }) => id === "checkout"));
      expect(keys, name).toBeLessThan(at(({ env }) => env?.CLAUDE_CODE_OAUTH_TOKEN !== undefined));
    }
  });
});

describe("a repo's specs and research notes run through the same caller file, on its own checkout (#1151)", () => {
  const specs = (fired: Fired) => jobsRun(fired, "specs.yml");
  const stageSteps = () => Object.entries(workflowJobs("specs.yml")).flatMap(([name, { steps }]) => steps.filter(({ env }) => env?.CLAUDE_CODE_OAUTH_TOKEN !== undefined).map((step) => ({ name, steps, step })));

  it("runs a spec and answers a research note the owner or the machine's App labels, and nothing a stranger labels or anyone opens", () => {
    const woken = { wake: { spec: "true", research: "true" } };
    expect(specs({ event: "issues", action: "labeled", outputs: woken })).toEqual(["wake", "spec", "research"]);
    expect(specs({ event: "issues", action: "labeled", sender: MACHINE, outputs: woken })).toEqual(["wake", "spec", "research"]);
    expect(specs({ event: "issues", action: "labeled", sender: MACHINE, outputs: { wake: { spec: "false", research: "false" } } })).toEqual(["wake"]);
    expect(workflowJobs("specs.yml").spec?.concurrency).toEqual({ group: "spec-${{ github.event.issue.number }}", "cancel-in-progress": false });
    expect(specs({ event: "issues", action: "labeled", sender: "stranger" })).toEqual([]);
    expect(specs({ event: "issues", action: "opened" })).toEqual([]);
  });

  it("starts nothing when an issue closes, since a spec's slices are no issues of their own (#1509)", () => {
    expect(specs({ event: "issues", action: "closed", sender: MACHINE })).toEqual([]);
  });

  it("resumes a spec or a research note the owner takes a label off (#1175, #1353, #1509)", () => {
    expect(specs({ event: "issues", action: "unlabeled", outputs: { wake: { research: "true" } } })).toEqual(["wake", "research"]);
    expect(specs({ event: "issues", action: "unlabeled", outputs: { wake: { spec: "true" } } })).toEqual(["wake", "spec"]);
    expect(specs({ event: "issues", action: "unlabeled", sender: "stranger" })).toEqual([]);
  });

  it("resumes a spec reconcile takes `waiting` off once what its slices handed off has closed, and no other label the machine takes off", () => {
    const resumed = wakeOutputs({ action: "unlabeled", label: "waiting", sender: MACHINE, labels: ["spec"] });
    const building = wakeOutputs({ action: "unlabeled", label: "building", sender: MACHINE, labels: ["spec"] });

    expect(holds(workflowJobs("specs.yml").wake?.if ?? "", { action: "unlabeled", label: "waiting", sender: MACHINE })).toBe(true);
    expect(resumed.spec).toBe("true");
    expect(building.spec).toBe("false");
  });

  it("starts nothing on a ticket's events", () => {
    for (const fired of [
      { event: "issues", action: "reopened" },
      { event: "workflow_dispatch" },
    ]) {
      expect(specs(fired), JSON.stringify(fired)).toEqual([]);
    }
    expect(specs({ event: "issues", action: "unlabeled", sender: MACHINE })).toEqual(["wake"]);
  });

  it("readies the tree's pinned Node before anything installs, in every job whose stage runs a spec", () => {
    const trying = stageSteps().filter(({ step }) => /bin\/schedule\b/.test(step.run ?? ""));

    expect(trying.length).toBeGreaterThan(0);
    for (const { name, steps } of trying) {
      const at = (found: (one: WorkflowStep) => boolean) => steps.findIndex(found);
      const pinned = at(({ uses }) => uses === "./.github/actions/pinned");

      expect(pinned, name).toBeGreaterThan(at(({ id }) => id === "checkout"));
      expect(pinned, name).toBeLessThan(at(({ id }) => id === "npm-ci"));
    }
  });

  it("gives every stage it runs the caller's checkout as its working directory", () => {
    expect(stageSteps().length).toBeGreaterThan(0);
    for (const { name, step } of stageSteps()) expect((step as WorkflowStep & { "working-directory"?: string })["working-directory"], name).toBe("tree");
  });
});

describe("this repo reaches the machine through the caller file bin/enrol writes, like every enrolled repo, so a machine fix lands once (#1220)", () => {
  const HEARD = ["issues", "issue_comment", "pull_request", "pull_request_target", "workflow_run", "check_run", "check_suite"];
  const DEFAULT_TYPES: Record<string, string[]> = { pull_request: ["opened", "synchronize", "reopened"], pull_request_target: ["opened", "synchronize", "reopened"] };
  type Triggers = Record<string, { types?: string[] } | null>;
  const triggersOf = (file: string) => {
    const { on } = parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { on: Triggers | string | string[] };
    return typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((event) => [event, null])) : on;
  };
  const typesOf = (triggers: Triggers, event: string) => triggers[event]?.types ?? DEFAULT_TYPES[event];
  const overlaps = (ours: string[] | undefined, theirs: string[] | undefined) => ours === undefined || theirs === undefined || ours.some((type) => theirs.includes(type));

  it("holds the caller file under the name bin/enrol writes, its text bin/enrol's", () => {
    expect(readFileSync(join(WORKFLOWS, ENROLLED_CALLER), "utf8")).toBe(readFileSync(CALLER, "utf8"));
  });

  it("runs the builder, and the reviewer it hands to, only in tickets.yml's build job, so one run builds, reviews and lands a ticket (ADR-0012)", () => {
    const running = (stage: string) => readdirSync(WORKFLOWS).flatMap((file) => Object.entries(workflowJobs(file)).flatMap(([job, { steps = [] }]) => (steps.some(({ run }) => new RegExp(`bin/${stage}\\b`).test(run ?? "")) ? [`${file} ${job}`] : [])));

    expect(running("fix")).toEqual(["tickets.yml build"]);
  });

  it("leaves no workflow here handling an issue, PR or check event a job of tickets.yml or specs.yml handles", () => {
    const caller = triggersOf(ENROLLED_CALLER);
    const others = readdirSync(WORKFLOWS).filter((file) => file !== ENROLLED_CALLER && !Object.hasOwn(triggersOf(file), "workflow_call"));
    const twice = others.flatMap((file) => {
      const triggers = triggersOf(file);
      return HEARD.filter((event) => Object.hasOwn(triggers, event) && Object.hasOwn(caller, event) && overlaps(typesOf(triggers, event), typesOf(caller, event))).flatMap((event) => {
        const theirs = typesOf(triggers, event);
        const ours = typesOf(caller, event);
        if (theirs === undefined || ours === undefined) return [`${file} ${event}`];
        return theirs.filter((action) => ours.includes(action) && CALLED.some((called) => jobsRun({ event, action }, called).length > 0)).map((action) => `${file} ${event} ${action}`);
      });
    });

    expect(others.length).toBeGreaterThan(0);
    expect(twice).toEqual([]);
  });

  it("names in its stage code no workflow file but one this repo holds, or the CI an app's ship dispatches, so no stage dispatches a deleted workflow", () => {
    const held = new Set([...readdirSync(WORKFLOWS), "action.yml", "caller.yml", "ci.yml"]);
    const code = [
      ...readdirSync(join(REPO, "src"))
        .filter((file) => /\.ts$/.test(file) && !/\.test\.ts$|\.part\.ts$|^scenarios\.ts$/.test(file))
        .map((file) => join(REPO, "src", file)),
      ...readdirSync(join(REPO, "bin")).map((file) => join(REPO, "bin", file)),
    ];
    const named = code.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/[\w-]+\.ya?ml\b/g)].map(([name]) => `${file.slice(REPO.length + 1)} ${name}`));

    expect(named.filter((said) => !held.has(said.split(" ")[1] ?? ""))).toEqual([]);
  });
});

describe("a ticket builder, and only a ticket builder, gets design-kit beside an app's tree (#1754)", () => {
  const STAGE = join(REPO, ".github", "actions", "stage", "action.yml");
  const stageUses = (file: string) =>
    Object.entries(workflowJobs(file)).flatMap(([job, { steps }]) => steps.filter(({ uses }) => uses === "./.github/actions/stage").map((step) => ({ job, given: step.with?.["design-kit"] })));
  const designKitSteps = () => (parse(readFileSync(STAGE, "utf8")) as { runs: { steps: WorkflowStep[] } }).runs.steps.filter(({ id }) => id?.startsWith("design-kit-") === true);

  it("tickets.yml's build and probe jobs ask the stage action for design-kit, and specs.yml's jobs do not", () => {
    expect(stageUses("tickets.yml")).toEqual([
      { job: "build", given: "true" },
      { job: "probe", given: "true" },
    ]);
    const specStages = stageUses("specs.yml");
    expect(specStages.length).toBeGreaterThan(0);
    expect(specStages.filter(({ given }) => given !== undefined)).toEqual([]);
  });

  it("runs the design-kit steps for an app that asked, and skips them in design-kit itself or when not asked", () => {
    const steps = designKitSteps();

    expect(steps.map(({ id }) => id)).toEqual(["design-kit-app", "design-kit-fetch"]);
    for (const { if: when } of steps) {
      expect(holds(when ?? "", { inputs: { "design-kit": "true" }, repository: "Mezzanine" })).toBe(true);
      expect(holds(when ?? "", { inputs: { "design-kit": "true" }, repository: "design-kit" })).toBe(false);
      expect(holds(when ?? "", { inputs: { "design-kit": "false" }, repository: "Mezzanine" })).toBe(false);
    }
  });

  it("keeps every step's whole shell line, quotes balanced, where YAML cut tickets.yml's session-failure ping at ' #$ISSUE' and workout-tracker#874 died with no word to the owner", () => {
    const cut = readdirSync(WORKFLOWS).flatMap((file) => Object.entries(workflowJobs(file)).flatMap(([job, { steps = [] }]) => steps.flatMap(({ run }) => ((run ?? "").replaceAll(/\\"/g, "").split('"').length % 2 === 0 ? [`${file} ${job}: ${run}`] : []))));
    expect(cut).toEqual([]);
  });
});
