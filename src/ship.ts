import { spawnSync } from "node:child_process";
import { dispatchedSince, onGitHubSchedule } from "./dispatched.ts";
import { gh } from "./post.ts";

const MIGRATIONS = "src/server/db/migrations/*.sql";
const HOLD = "refs/tags/release-hold";
const HEALTH = process.env.SHIP_HEALTH_URL ?? "";
const SERVICE = process.env.SHIP_SERVICE ?? "web";
const DEPLOY_DEADLINE_SECONDS = Number(process.env.SHIP_DEPLOY_DEADLINE_SECONDS ?? 1800);
const POLL_SECONDS = 15;
const CI_WORKFLOW = "ci.yml";
const CHECK_DEADLINE_SECONDS = Number(process.env.SHIP_CHECK_DEADLINE_SECONDS ?? 3600);
const SHOWN_LINES = 30;
const SHIP_WORKFLOW = "ship.yml";
const DISPATCH_COVERS_HOURS = 20;
const HELD_TITLE = "Ship held:";

const USAGE = `ship: put main's newest green commit on production by moving the release branch Railway deploys.
When origin has no release branch yet, ship starts it at the commit production serves (from
SHIP_HEALTH_URL's build, else Railway's newest successful deploy of SHIP_SERVICE), then ships forward.

  ship                 ship main's newest commit once the full check, integration suite included, has
                       passed on it (only a hand-started CI run counts, never a pull-request or push run; one is started when none has), then wait for its deploy; a red
                       holds the ship, production stays put and a bug is filed that closes the held ones it supersedes
  ship --to <commit>   ship that commit; one older than production is a rollback, and the migrations
                       it leaves behind stay applied, so they are named
  ship --daily         the scheduled run: stays put after a rollback until someone ships forward by
                       hand, then waits up to 30 minutes for production's /api/health to report the
                       release commit, even when nothing new shipped; when it never does, it fails
                       and opens an issue (or comments on the open one) for the repo owner

Merging to main deploys nothing. Production moves only here, and once a day from the app's
.github/workflows/ship.yml, which passes SHIP_HEALTH_URL. The PC's ship-clock dispatches that
workflow at its cron time; GitHub's own schedule fires hours late, so its run ships nothing when a
dispatched Ship ran in the last ${DISPATCH_COVERS_HOURS} hours. Run it from any checkout of the app.`;

interface CiRun {
  id: number;
  name: string;
  event: string;
  conclusion: string | null;
}

interface FullCheck {
  passed: boolean;
  cancelled?: boolean;
  runId?: number;
}

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function parsedArgs(): { to: string | undefined; daily: boolean } {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  let to: string | undefined;
  let daily = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "--daily") daily = true;
    else if (arg === "--to") {
      to = args[at + 1];
      if (to === undefined || to.startsWith("-")) die("✗ --to needs a value");
      at += 1;
    } else {
      console.error(USAGE);
      process.exit(2);
    }
  }
  return { to, daily };
}

const { to: named, daily } = parsedArgs();

function run(command: string, args: string[], stdio: "pipe" | "inherit" = "pipe") {
  return spawnSync(command, args, { encoding: "utf8", stdio });
}

function git(...args: string[]): string {
  const done = run("git", args);
  if (done.status !== 0) die(`✗ ship: git ${args.join(" ")} failed.\n${done.stderr.trim()}`);
  return done.stdout.trim();
}

function isAncestor(older: string, newer: string): boolean {
  return run("git", ["merge-base", "--is-ancestor", older, newer]).status === 0;
}

function ghApi(path: string, sha: string): unknown {
  const done = gh(["api", path]);
  if (done.status !== 0) die(`✗ ship: could not read CI or the check status for ${sha.slice(0, 7)}.\n${done.stderr.trim()}`);
  return JSON.parse(done.stdout);
}

function ciRuns(sha: string): CiRun[] {
  const { workflow_runs: runs } = ghApi(`repos/{owner}/{repo}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=20`, sha) as { workflow_runs: CiRun[] };
  return runs.filter((workflowRun) => workflowRun.name === "CI" && workflowRun.event === "workflow_dispatch");
}

function pause(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

function runUrl(): string {
  return process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : "a hand run of ship --daily";
}

function remoteMainHead(): string {
  return git("ls-remote", "origin", "refs/heads/main").split(/\s/)[0] ?? "";
}

function reportUnfinishedCheck(sha: string, live: string): never {
  const title = `${HELD_TITLE} the full check did not finish on ${sha.slice(0, 7)}`;
  const body = [
    owner(),
    `The full check on ${sha.slice(0, 7)} did not finish in ${CHECK_DEADLINE_SECONDS / 60} minutes, so production stays on ${live.slice(0, 7)}.`,
    `Full checks take turns on the runner, so it may be waiting behind another app's, and CI cancels a dispatch when another starts on the same ref. Run ship once the queue has cleared. Found by ${runUrl()}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return die(`✗ ship: ${title}. Filed: ${fileHeld(title, body)}`);
}

async function fullCheckOf(sha: string, live: string): Promise<FullCheck> {
  if (ciRuns(sha).some((ciRun) => ciRun.conclusion === "success")) return { passed: true };
  const mainHead = remoteMainHead();
  if (mainHead !== sha) {
    die(
      `✗ ship: ${sha.slice(0, 7)} is not main's head (${mainHead.slice(0, 7)}), and a full check can only be started on main's head, so none can cover it. Run ship again to ship main's head, or wait for a full check to pass on ${sha.slice(0, 7)}. Production stays put.`,
    );
  }
  const already = new Set(ciRuns(sha).map((ciRun) => ciRun.id));
  const started = gh(["workflow", "run", CI_WORKFLOW, "--ref", "main"]);
  if (started.status !== 0) die(`✗ ship: could not start the full check for ${sha.slice(0, 7)}.\n${started.stderr.trim()}`);
  const deadline = Date.now() + CHECK_DEADLINE_SECONDS * 1000;
  for (;;) {
    const finished = ciRuns(sha).find((ciRun) => !already.has(ciRun.id) && ciRun.conclusion);
    if (finished) return { passed: finished.conclusion === "success", cancelled: finished.conclusion === "cancelled", runId: finished.id };
    if (Date.now() >= deadline) {
      if (daily) reportUnfinishedCheck(sha, live);
      die(`✗ ship: the full check for ${sha.slice(0, 7)} did not finish in ${CHECK_DEADLINE_SECONDS / 60} minutes, so production stays put.`);
    }
    await pause(POLL_SECONDS);
  }
}

function fileOrComment(title: string, body: string): string {
  const open = gh(["issue", "list", "--state", "open", "--search", `"${title}" in:title`, "--json", "number", "--jq", ".[].number"]);
  if (open.status !== 0) die(`✗ ship: ${title}, and listing issues failed.\n${open.stderr.trim()}`);
  const existing = open.stdout.trim().split("\n")[0];
  const filed = existing ? gh(["issue", "comment", existing, "--body", body]) : gh(["issue", "create", "--title", title, "--body", body]);
  if (filed.status !== 0) die(`✗ ship: ${title}, and filing it failed.\n${filed.stderr.trim()}`);
  return filed.stdout.trim() || `#${existing}`;
}

function fileHeld(title: string, body: string): string {
  const filed = fileOrComment(title, body);
  const filedNumber = /(?:issues\/|#)(\d+)/.exec(filed)?.[1];
  const open = gh(["issue", "list", "--state", "open", "--search", `"${HELD_TITLE}" in:title`, "--json", "number,title", "--jq", `.[] | select(.title | startswith("${HELD_TITLE}")) | .number`]);
  if (open.status !== 0) die(`✗ ship: ${title}. Filed: ${filed}, and listing the held issues it supersedes failed.\n${open.stderr.trim()}`);
  for (const superseded of open.stdout.split("\n").filter((number) => number && number !== filedNumber)) {
    const closed = gh(["issue", "close", superseded, "--comment", `Superseded by ${filed}, the newest held ship.`]);
    if (closed.status !== 0) die(`✗ ship: ${title}. Filed: ${filed}, and closing #${superseded}, which it supersedes, failed.\n${closed.stderr.trim()}`);
  }
  return filed;
}

function owner(): string {
  const login = process.env.GITHUB_REPOSITORY_OWNER;
  return login ? `@${login}` : "";
}

const RED_OUTCOMES = new Set(["red", "overdue", "killed", "left"]);
const STEP_SECTION = /^--- (\S+) (\S+) .*after [\d.]+s/;
const STEP_ROW = /^ {2}(\S+) {2,}(ok|red|overdue|killed|left|skipped|covered) /;
const LOG_PREFIX = /^[^\t]*\t[^\t]*\t\S+ ?/;
const COLOR = /\^\[\[[0-9;]*[A-Za-z]/g;
const LONGEST_LINE = 240;
const ERROR_OPENS = /^\s*(?:\[cause\]:\s*)?(?:\w*Error(?: \[\w+\])?:|Traceback \(most recent call last\):)/;
const ALL_STEPS_SHOWN_LINES = 180;

function failedLog(runId: number | undefined): { lines: string[]; unread?: string } {
  if (!runId) return { lines: [], unread: "no CI run of it was found" };
  const viewed = gh(["run", "view", String(runId), "--log-failed"]);
  if (viewed.status !== 0) return { lines: [], unread: `gh run view ${runId} --log-failed failed: ${viewed.stderr.trim()}` };
  const lines = viewed.stdout.split("\n").map((line) => line.replace(LOG_PREFIX, "").replace(COLOR, "").trimEnd().slice(0, LONGEST_LINE));
  return { lines };
}

function redSteps(lines: string[]): Map<string, string[]> {
  const steps = new Map<string, string[]>();
  let open: string[] | undefined;
  for (const line of lines) {
    const [, sectionStep = "", sectionOutcome = ""] = STEP_SECTION.exec(line) ?? [];
    const [row, rowStep = "", rowOutcome = ""] = STEP_ROW.exec(line) ?? [];
    if (sectionStep) {
      open = RED_OUTCOMES.has(sectionOutcome) ? [line] : undefined;
      if (open) steps.set(sectionStep, open);
    } else if (row || line.startsWith("check: ") || line.startsWith("##[")) {
      open = undefined;
      if (RED_OUTCOMES.has(rowOutcome) && !steps.has(rowStep)) steps.set(rowStep, [line.trim()]);
    } else open?.push(line);
  }
  return steps;
}

function errorLines(lines: string[]): number[] {
  const found: number[] = [];
  let inError = false;
  lines.forEach((line, at) => {
    inError = ERROR_OPENS.test(line) || (inError && line.trim() !== "" && (/^\s/.test(line) || line.startsWith("}")));
    if (inError) found.push(at);
  });
  return found;
}

function stepExcerpt([header = "", ...output]: string[], budget: number): string[] {
  while (output.at(-1) === "") output.pop();
  const leastTail = Math.min(SHOWN_LINES, Math.ceil(budget / 2));
  const errors = errorLines(output.slice(0, Math.max(output.length - leastTail, 0))).slice(0, budget - leastTail);
  const tailFrom = Math.max(output.length - Math.min(SHOWN_LINES, budget - errors.length), 0);
  const quoted = errors.filter((at) => at < tailFrom).map((at) => output[at] ?? "");
  return [header, ...quoted, ...(quoted.length ? ["..."] : []), ...output.slice(tailFrom)];
}

function fenced(lines: string[]): string {
  return ["```", ...lines, "```"].join("\n");
}

function whyRed(runId: number | undefined): string {
  const { lines, unread } = failedLog(runId);
  if (unread) return `Its log could not be read: ${unread}.`;
  const steps = redSteps(lines);
  const failingTests = [...new Set(lines.filter((line) => /\bFAIL\b|✗|×/.test(line)).map((line) => line.trim()))].slice(0, SHOWN_LINES);
  const budgetPerStep = Math.floor(ALL_STEPS_SHOWN_LINES / Math.max(steps.size, 1));
  const named = steps.size
    ? [`Red steps: ${[...steps.keys()].join(", ")}`, ...[...steps.values()].map((section) => fenced(stepExcerpt(section, budgetPerStep)))]
    : [`Its log names no red step; its last lines:\n${fenced(lines.filter(Boolean).slice(-SHOWN_LINES))}`];
  return [...named, ...(failingTests.length ? [`Failing tests:\n${failingTests.join("\n")}`] : [])].join("\n\n");
}

function holdForRedCheck(sha: string, live: string, runId: number | undefined): never {
  const title = `${HELD_TITLE} the full check is red on ${sha.slice(0, 7)}`;
  const body = [
    owner(),
    `The full check, integration suite included, is red on ${sha.slice(0, 7)}, so production stays on ${live.slice(0, 7)}, the last build that passed it.`,
    whyRed(runId),
    `Merges since ${live.slice(0, 7)}:\n${namesBetween(live, sha)}`,
    "Once a fix is on main, run ship.",
  ]
    .filter(Boolean)
    .join("\n\n");
  return die(`✗ ship: ${title}. Filed: ${fileHeld(title, body)}`);
}

function namesBetween(older: string, newer: string): string {
  return git("log", "--first-parent", "--format=  %h %s", `${older}..${newer}`);
}

function migrationsBetween(older: string, newer: string): string {
  return git("diff", "--name-only", "--diff-filter=A", older, newer, "--", MIGRATIONS);
}

function chooseForward(): string {
  return git("rev-parse", "origin/main");
}

function chooseNamed(name: string): string {
  const found = run("git", ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
  if (found.status !== 0) die(`✗ ship: ${name} names no commit.`);
  const sha = found.stdout.trim();
  if (!isAncestor(sha, "origin/main")) die(`✗ ship: ${name} is not on main.`);
  return sha;
}

async function productionBuild(): Promise<string> {
  try {
    const health = await fetch(HEALTH, { signal: AbortSignal.timeout(10_000) });
    const { build } = (await health.json()) as { build?: string | null };
    return build ?? `no build (HTTP ${health.status})`;
  } catch (unreachable) {
    return `unreachable (${(unreachable as Error).message})`;
  }
}

async function awaitProduction(expected: string): Promise<string | null> {
  const deadline = Date.now() + DEPLOY_DEADLINE_SECONDS * 1000;
  for (;;) {
    const serving = await productionBuild();
    if (serving === expected) return null;
    if (Date.now() >= deadline) return serving;
    await pause(POLL_SECONDS);
  }
}

function reportFailedDeploy(expected: string, serving: string): never {
  const title = `Production deploy of ${expected.slice(0, 7)} failed`;
  const body = [
    owner(),
    `Release is ${expected.slice(0, 7)}, but after ${DEPLOY_DEADLINE_SECONDS / 60} minutes ${HEALTH} still reports ${serving}, so production is on an older build or down.`,
    `Railway's deploy log for ${SERVICE} says why; once the fix is on main, run ship. Found by ${runUrl()}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return die(`✗ ship: ${title}: production reports ${serving}. Filed: ${fileOrComment(title, body)}`);
}

function commitOnMain(candidate: string | undefined): string | undefined {
  if (!candidate || !/^[0-9a-f]{7,40}$/.test(candidate)) return undefined;
  const found = run("git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
  const sha = found.stdout.trim();
  return found.status === 0 && isAncestor(sha, "origin/main") ? sha : undefined;
}

function newestRailwayDeploy(): { commit: string | undefined; said: string } {
  const listed = run("railway", ["deployment", "list", "--service", SERVICE, "--limit", "30", "--json"]);
  if (listed.status !== 0) return { commit: undefined, said: (listed.error?.message ?? `${listed.stderr}${listed.stdout}`).trim() || "railway deployment list failed" };
  const deploys = JSON.parse(listed.stdout) as { status: string; meta?: { commitHash?: string } }[];
  const commit = deploys.find((deploy) => deploy.status === "SUCCESS")?.meta?.commitHash;
  return { commit, said: commit ? `its newest successful deploy is ${commit.slice(0, 7)}` : "it lists no successful deploy" };
}

async function startRelease(): Promise<string> {
  const reported = HEALTH ? await productionBuild() : undefined;
  const healthServes = commitOnMain(reported);
  const railway = healthServes ? undefined : newestRailwayDeploy();
  const serving = healthServes ?? commitOnMain(railway?.commit);
  if (!serving) {
    die(
      `✗ ship: origin has no release branch, and ship could not tell which commit on main production serves, so it starts none. ${HEALTH ? `${HEALTH} reports ${reported}` : "No SHIP_HEALTH_URL is set"}; for Railway's ${SERVICE} service, ${railway?.said}.`,
    );
  }
  console.log(`Starting the release branch at ${serving.slice(0, 7)}, the commit production serves.`);
  git("push", "--quiet", "origin", `${serving}:refs/heads/release`);
  return serving;
}

async function moveRelease(): Promise<{ release: string; moved: boolean }> {
  const listedRelease = git("ls-remote", "origin", "refs/heads/release").split(/\s/)[0] ?? "";
  git("fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main", ...(listedRelease ? ["+refs/heads/release:refs/remotes/origin/release"] : []));
  const live = listedRelease ? git("rev-parse", "origin/release") : await startRelease();
  const held = git("ls-remote", "origin", HOLD) !== "";
  if (daily && held) {
    console.log("Production was rolled back, so the daily run leaves it there. Run ship to go forward.");
    return { release: live, moved: false };
  }
  const target = named ? chooseNamed(named) : chooseForward();

  if (target === live) {
    console.log(`Nothing to ship: production already runs ${live.slice(0, 7)}.`);
    return { release: live, moved: false };
  }
  const rollback = isAncestor(target, live);
  if (!rollback) {
    const fullCheck = await fullCheckOf(target, live);
    if (fullCheck.cancelled) die(`✗ ship: the full check for ${target.slice(0, 7)} was cancelled before it finished (another CI run took its place), so it proved nothing. Run ship again; production stays put.`);
    if (!fullCheck.passed) holdForRedCheck(target, live, fullCheck.runId);
  }

  if (rollback) {
    const stranded = migrationsBetween(target, live);
    console.log(`Rolling production back to ${target.slice(0, 7)}, leaving:\n${namesBetween(target, live)}`);
    if (stranded) console.log(`These migrations stay applied, so the old code runs against them:\n${stranded}`);
    git("push", "--quiet", `--force-with-lease=release:${live}`, "origin", `${target}:refs/heads/release`);
    git("push", "--quiet", "--force", "origin", `${live}:${HOLD}`);
  } else {
    const applying = migrationsBetween(live, target);
    console.log(`Shipping ${target.slice(0, 7)}:\n${namesBetween(live, target)}`);
    if (applying) console.log(`Migrations that run on this deploy:\n${applying}`);
    git("push", "--quiet", "origin", `${target}:refs/heads/release`);
    if (held) git("push", "--quiet", "origin", `:${HOLD}`);
  }
  return { release: target, moved: true };
}

function dispatchedShipCovers(): string | undefined {
  try {
    return dispatchedSince("{owner}/{repo}", SHIP_WORKFLOW, DISPATCH_COVERS_HOURS * 60);
  } catch (error) {
    die(`✗ ship: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (daily && onGitHubSchedule()) {
  const covered = dispatchedShipCovers();
  if (covered !== undefined) {
    console.log(`A dispatched Ship already ran at ${covered}, so GitHub's late schedule run ships nothing.`);
    process.exit(0);
  }
}
if (daily && HEALTH === "") die("✗ ship: --daily needs SHIP_HEALTH_URL, the app's /api/health URL, and none is set.");
const { release, moved } = await moveRelease();
if (daily) {
  const serving = await awaitProduction(release);
  if (serving) reportFailedDeploy(release, serving);
  console.log(`Production runs ${release.slice(0, 7)}.`);
} else if (moved) {
  const waited = run("deploy-wait", [release], "inherit");
  process.exit(waited.status ?? 1);
}
