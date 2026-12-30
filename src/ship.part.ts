import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { BIN, clonedOn, curlAsApp, execute, git, harnessEnv, plant, scratch, script, type Run } from "./scenarios.ts";
import { declarePart } from "./part-files.ts";

interface ShipRun {
  event: "push" | "pull_request" | "workflow_dispatch";
  conclusion: string | null;
}

export const FULL_CHECK_PASSED: ShipRun[] = [{ event: "workflow_dispatch", conclusion: "success" }];
export const RED_TEST_LINE = "FAIL src/features/accounting/ledger.integration.test.ts > posts a balanced entry";

interface RedStepRun {
  step: string;
  lines: string[];
}

export function failedCheckLog(...reds: RedStepRun[]): string {
  const sections = reds.flatMap(({ step, lines }) => [`--- ${step} red after 12.5s: pnpm run ${step}`, ...lines, ""]);
  const table = [...reds.map(({ step }) => `  ${step.padEnd(12)}  red      12.5s`), `  ${"typecheck".padEnd(12)}  covered  (17.0s on DESKTOP, 4m ago)`];
  const lines = [`check: ${reds[0]?.step ?? "setup"} red after 12.5s, 3 still running`, ...sections, ...table, `check: red ${reds.map(({ step }) => step).join(", ")}; log /runner/.git/check/logs/check-full-1.log`, "##[error]Process completed with exit code 1."];
  return lines.map((line) => `check\tUNKNOWN STEP\t2026-12-01T03:29:17.3448764Z ${line}`).join("\n") + "\n";
}

const SHIP_GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const state = process.env.SHIP_GH_STATE;
const [command, subcommand] = process.argv.slice(2);
const read = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
if (command === "issue") {
  appendFileSync(state + "/issue-calls", JSON.stringify(process.argv.slice(3)) + "\\n");
  if (subcommand === "list") {
    const phrase = (process.argv.join(" ").match(/--search "([^"]*)" in:title/) ?? [])[1] ?? "";
    console.log(JSON.stringify(read(state + "/open-issues", []).filter(({ title }) => title.includes(phrase))));
  }
  if (subcommand === "create") console.log("https://github.com/owner/app/issues/4000");
  process.exit(0);
}
if (command === "workflow") {
  const head = execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], { encoding: "utf8" }).split(/\\s/)[0];
  appendFileSync(state + "/dispatch-log", head + "\\n");
  const earlier = read(state + "/runs/" + head, []);
  const inTurn = read(state + "/in-turn/" + head, []);
  const planned = inTurn.length ? [inTurn[0]] : read(state + "/plans/" + head, [{ conclusion: "failure" }]);
  writeFileSync(state + "/in-turn/" + head, JSON.stringify(inTurn.slice(1)));
  const added = planned.map((plan, at) => ({ id: 9000 + earlier.length + at, event: "workflow_dispatch", conclusion: plan.conclusion }));
  writeFileSync(state + "/runs/" + head, JSON.stringify([...earlier, ...added]));
  process.exit(0);
}
if (process.argv.some((arg) => arg.includes("/actions/workflows/ship.yml/runs"))) {
  console.log(JSON.stringify({ workflow_runs: read(state + "/ship-dispatches", []) }));
  process.exit(0);
}
if (command === "run" && subcommand === "view") {
  process.stdout.write(readFileSync(state + "/failed-log", "utf8"));
  process.exit(0);
}
if (command === "api" && subcommand === "repos/{owner}/{repo}") {
  console.log(JSON.stringify({ full_name: "collod873/Shipped" }));
  process.exit(0);
}
const kit = process.argv.join(" ").match(/repos\\/collod873\\/design-kit\\/commits\\/(\\w+)\\/statuses/)?.[1];
if (kit) {
  appendFileSync(state + "/kit-asks", kit + " " + (process.env.GH_TOKEN ?? "") + "\\n");
  if (existsSync(state + "/kit-unreadable")) process.exit(1);
  const [mark, ...later] = read(state + "/kit-marks/" + kit, [null]);
  if (later.length) writeFileSync(state + "/kit-marks/" + kit, JSON.stringify(later));
  console.log(JSON.stringify([{ context: "other", state: "success" }, ...(mark ? [{ context: "whole", state: mark }] : [])]));
  process.exit(0);
}
const sha = process.argv.join(" ").match(/head_sha=([0-9a-f]+)/)[1];
const runs = read(state + "/runs/" + sha, []);
const event = process.argv.join(" ").match(/[?&]event=([a-z_]+)/)?.[1];
const listed = [{ id: 0, name: "Machine", event: "push", conclusion: "success" }, ...runs.map((ciRun) => ({ name: "CI", ...ciRun }))];
console.log(JSON.stringify({ workflow_runs: listed.filter((listedRun) => !event || listedRun.event === event) }));
`;

export function servingProduction(build: string | null = null) {
  const serving = { build, requested: [] as string[] };
  const server = createServer((request, response) => {
    serving.requested.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "ok", database: "ok", build: serving.build }));
  });
  onTestFinished(() => void server.close());
  return new Promise<typeof serving & { healthUrl: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(Object.assign(serving, { healthUrl: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/api/health` }));
    });
  });
}

export function shipping({ releaseBranch = true } = {}) {
  const root = scratch("ship-");
  const { remote, session } = clonedOn(root, "main", ["base"]);
  const state = join(root, "gh-state");
  const waited = join(state, "waited");
  for (const dir of ["runs", "plans", "in-turn", "kit-marks"]) mkdirSync(join(state, dir), { recursive: true });
  const failedLog = join(state, "failed-log");
  writeFileSync(failedLog, failedCheckLog({ step: "integration", lines: ["PASS src/server/db/index.integration.test.ts", `^[[41m^[[1m ${RED_TEST_LINE.replace("FAIL ", "FAIL ^[[22m^[[49m")}`, "[ELIFECYCLE] Command failed with exit code 1."] }));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "gh"), SHIP_GH, { mode: 0o755 });
  curlAsApp(root);
  const railwayDeploys = join(state, "railway-deploys");
  script(join(root, "bin", "railway"), `[ -f ${JSON.stringify(railwayDeploys)} ] || { echo "No linked project found" >&2; exit 1; }\ncat ${JSON.stringify(railwayDeploys)}\n`);
  script(join(root, "bin", "deploy-wait"), `printf %s "$1" >${JSON.stringify(waited)}\n`);
  const shipEnv = (extra: Record<string, string>) => ({ HOME: root, GH_REPO: "", CORE_APP_PRIVATE_KEY: "", PATH: `${join(root, "bin")}:${process.env.PATH}`, SHIP_GH_STATE: state, SHIP_DEPLOY_DEADLINE_SECONDS: "0", SHIP_POLL_SECONDS: "0", SHIP_KIT_DEADLINE_SECONDS: "0", GITHUB_OUTPUT: join(state, "outputs"), GITHUB_RUN_ID: "", GITHUB_EVENT_NAME: "", ...extra });
  const recorded = (name: string) => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8").trim().split("\n") : []);
  const land = (name: string, runs: ShipRun[] | null, file = name): string => {
    plant(session, file, name);
    git(session, "add", "-A");
    git(session, "commit", "--quiet", "-m", name);
    git(session, "push", "--quiet", "origin", "HEAD:refs/heads/main");
    const sha = git(session, "rev-parse", "HEAD");
    writeFileSync(join(state, "runs", sha), JSON.stringify((runs ?? []).map((ciRun, at) => ({ id: at + 1, ...ciRun }))));
    return sha;
  };
  const landKit = (kit: string, marks: (string | null)[]): string => {
    writeFileSync(join(state, "kit-marks", kit), JSON.stringify(marks));
    plant(session, "kit/KIT.json", JSON.stringify({ commit: kit }));
    return land(`takes-${kit}`, FULL_CHECK_PASSED);
  };
  const live = land("live", FULL_CHECK_PASSED);
  if (releaseBranch) git(session, "push", "--quiet", "origin", "HEAD:refs/heads/release");
  return {
    live,
    land,
    landKit,
    kitUnreadable: () => writeFileSync(join(state, "kit-unreadable"), ""),
    kitAsks: () => recorded("kit-asks").filter(Boolean),
    onlyTheAppMovesRelease: () =>
      script(
        join(remote, "hooks", "update"),
        `[[ $1 != refs/heads/release || \${GIT_CONFIG_VALUE_1:-} == *${Buffer.from("x-access-token:minted").toString("base64")}* ]] || { echo "Cannot update this protected ref" >&2; exit 1; }\n`,
      ),
    fullCheckWillBe: (sha: string, ...conclusions: (string | null)[]) => writeFileSync(join(state, "plans", sha), JSON.stringify(conclusions.map((conclusion) => ({ conclusion })))),
    nextFullChecksWillBe: (sha: string, ...conclusions: string[]) => writeFileSync(join(state, "in-turn", sha), JSON.stringify(conclusions.map((conclusion) => ({ conclusion })))),
    railwayDeployed: (...deploys: { status: string; commitHash: string }[]) =>
      writeFileSync(railwayDeploys, JSON.stringify(deploys.map(({ status, commitHash }) => ({ status, meta: { commitHash } })))),
    fullCheckLogIs: (log: string) => writeFileSync(failedLog, log),
    openIssues: (...open: { number: number; title: string; createdAt?: string; labels?: { name: string }[] }[]) => writeFileSync(join(state, "open-issues"), JSON.stringify(open.map((issue) => ({ createdAt: new Date().toISOString(), labels: [], ...issue })))),
    shipDispatchedAt: (createdAt: string) => writeFileSync(join(state, "ship-dispatches"), JSON.stringify([{ created_at: createdAt, event: "workflow_dispatch" }])),
    run: (args: string[] = [], extra: Record<string, string> = {}) => execute(join(BIN, "ship"), session, shipEnv(extra), args),
    runAsync: (args: string[] = [], extra: Record<string, string> = {}) =>
      new Promise<Run>((resolve) => {
        const child = spawn(join(BIN, "ship"), args, { cwd: session, env: { ...harnessEnv, ...shipEnv(extra) } });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      }),
    release: () => git(remote, "rev-parse", "release"),
    waitedOn: () => (existsSync(waited) ? readFileSync(waited, "utf8") : undefined),
    dispatched: () => recorded("dispatch-log").filter(Boolean),
    toBuild: () => recorded("outputs").findLast((line) => line.startsWith("to-build="))?.slice("to-build=".length).split(" ") ?? [],
    issues: () => recorded("issue-calls").filter(Boolean).map((line) => JSON.parse(line) as string[]),
  };
}

const shippingNext = (runs: ShipRun[] | null): Run => {
  const app = shipping();
  app.land("next", runs);
  return app.run();
};

declarePart({
  part: {
    name: "bin/ship",
    file: "bin/ship",
    stops: "https://github.com/collod873/Mezzanine/issues/2495",
    printsData: true,
  },
  scenarios: [
    { label: "shipping a commit that passed the full check", run: () => shippingNext(FULL_CHECK_PASSED) },
    { label: "holding a commit whose full check is red", run: () => shippingNext(null) },
    { label: "refusing a daily run with no health URL", run: () => shipping().run(["--daily"]) },
    { label: "showing its help", run: () => shipping().run(["--help"]) },
  ],
});
