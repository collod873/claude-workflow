import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { dispatchedSince, onGitHubSchedule } from "./dispatched.ts";
import { ghTokenOfApp, gitAsApp } from "./app-token.ts";
import { gh, ghAs, Stopped } from "./post.ts";
import { RELEASE } from "./rulesets.ts";
import { OWNER, TICKET } from "./spelled.ts";

const MIGRATIONS = "src/server/db/migrations/*.sql";
const HOLD = "refs/tags/release-hold";
const HEALTH = process.env.SHIP_HEALTH_URL ?? "";
const SERVICE = process.env.SHIP_SERVICE ?? "web";
const DEPLOY_DEADLINE_SECONDS = Number(process.env.SHIP_DEPLOY_DEADLINE_SECONDS ?? 1800);
const POLL_SECONDS = Number(process.env.SHIP_POLL_SECONDS ?? 15);
const CI_WORKFLOW = "ci.yml";
const CHECK_DEADLINE_SECONDS = Number(process.env.SHIP_CHECK_DEADLINE_SECONDS ?? 3600);
const SHOWN_LINES = 30;
const SHIP_WORKFLOW = "ship.yml";
const DISPATCH_COVERS_HOURS = 20;
const HELD_TITLE = "Ship held:";
const SESSION_BUILD_HOURS = 3;
const KIT_REPO = `${OWNER}/design-kit`;
const KIT_STAMP = "kit/KIT.json";
const KIT_MARK = "whole";
const KIT_DEADLINE_SECONDS = Number(process.env.SHIP_KIT_DEADLINE_SECONDS ?? 1200);
const APP_KEY = process.env.CORE_APP_PRIVATE_KEY ?? "";
delete process.env.CORE_APP_PRIVATE_KEY;

const USAGE = `ship: put main's newest green commit on production by moving the release branch Railway deploys.
When origin has no release branch yet, ship starts it at the commit production serves (from
SHIP_HEALTH_URL's build, else Railway's newest successful deploy of SHIP_SERVICE), then ships forward.

  ship                 ship main's newest commit once the full check, integration suite included, has
                       passed on it (only a hand-started CI run counts, never a pull-request or push run; one is started when none has), then wait for its deploy; a red
                       holds the ship, production stays put and a "Ship held" bug is filed, or commented on when
                       one is open; once production serves main, ship closes every open one
  ship --to <commit>   ship that commit; one older than production is a rollback, and the migrations
                       it leaves behind stay applied, so they are named
  ship --kit-unchecked ship though design-kit's whole check has not passed on the kit this commit carries;
                       for an urgent fix by hand, never the daily run
  ship --daily         the scheduled run: stays put after a rollback until someone ships forward by
                       hand, then waits up to 30 minutes for production's /api/health to report the
                       release commit, even when nothing new shipped; when it never does, the ship is
                       held. A red check gets one more try: green ships, and what was red first is filed
                       as a flaky bug. ship.yml labels every bug it files or comments on, so a builder
                       fixes it and dispatches the workflow again

An app that carries design-kit's kit ships a new one only once design-kit's whole check has marked that
exact kit commit green: a land there checks only what changed. Unmarked, ship waits up to ${KIT_DEADLINE_SECONDS / 60} minutes; red
or still unmarked, the ship is held.

GitHub lets only the machine's App move release, and only to a commit that passed check, so ship pushes as
the App: its key comes from CORE_APP_PRIVATE_KEY, else ~/.config/claude-workflow/core-app.pem.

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
  flakedRunId?: number | undefined;
}

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function parsedArgs(): { to: string | undefined; daily: boolean; kitUnchecked: boolean } {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  let to: string | undefined;
  let daily = false;
  let kitUnchecked = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "--daily") daily = true;
    else if (arg === "--kit-unchecked") kitUnchecked = true;
    else if (arg === "--to") {
      to = args[at + 1];
      if (to === undefined || to.startsWith("-")) die("✗ --to needs a value");
      at += 1;
    } else {
      console.error(USAGE);
      process.exit(2);
    }
  }
  if (daily && kitUnchecked) die("✗ --kit-unchecked is for a ship by hand, never --daily");
  return { to, daily, kitUnchecked };
}

const { to: named, daily, kitUnchecked } = parsedArgs();

function run(command: string, args: string[], stdio: "pipe" | "inherit" = "pipe") {
  return spawnSync(command, args, { encoding: "utf8", stdio });
}

function gitIn(env: NodeJS.ProcessEnv, args: string[]): string {
  const done = spawnSync("git", args, { encoding: "utf8", env });
  if (done.status !== 0) die(`✗ ship: git ${args.join(" ")} failed.\n${done.stderr.trim()}`);
  return done.stdout.trim();
}

const git = (...args: string[]): string => gitIn(process.env, args);

function asTheApp(sha: string): Record<string, string> {
  if (APP_KEY === "") return {};
  try {
    return gitAsApp(APP_KEY, gh, `so release does not move to ${sha.slice(0, 7)}`);
  } catch (error) {
    if (error instanceof Stopped) die(`✗ ship: ${error.message}.`);
    throw error;
  }
}

function pushRelease(sha: string, ...options: string[]): void {
  gitIn({ ...process.env, ...asTheApp(sha) }, ["push", "--quiet", ...options, "origin", `${sha}:refs/heads/${RELEASE}`]);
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

function holdForUnfinishedCheck(sha: string, live: string): never {
  return holdShip(`the full check did not finish on ${sha.slice(0, 7)}`, [
    `> The full check on ${sha.slice(0, 7)} did not finish: it ran past ${CHECK_DEADLINE_SECONDS / 60} minutes, or another CI run cancelled it. Production stays on ${live.slice(0, 7)}.`,
    `Full checks take turns on the runner, so it may be waiting behind another app's, and CI cancels a dispatch when another starts on the same ref. Found by ${runUrl()}.`,
  ]);
}

async function startedFullCheck(sha: string): Promise<FullCheck | undefined> {
  const already = new Set(ciRuns(sha).map((ciRun) => ciRun.id));
  const started = gh(["workflow", "run", CI_WORKFLOW, "--ref", "main"]);
  if (started.status !== 0) die(`✗ ship: could not start the full check for ${sha.slice(0, 7)}.\n${started.stderr.trim()}`);
  const deadline = Date.now() + CHECK_DEADLINE_SECONDS * 1000;
  for (;;) {
    const finished = ciRuns(sha).find((ciRun) => !already.has(ciRun.id) && ciRun.conclusion);
    if (finished) return { passed: finished.conclusion === "success", cancelled: finished.conclusion === "cancelled", runId: finished.id };
    if (Date.now() >= deadline) return undefined;
    await pause(POLL_SECONDS);
  }
}

async function triedAgain(sha: string, first: FullCheck): Promise<FullCheck> {
  if (remoteMainHead() !== sha) return first;
  const second = await startedFullCheck(sha);
  if (second?.passed) return { ...second, flakedRunId: first.cancelled ? undefined : first.runId };
  return second && first.cancelled ? second : first;
}

async function fullCheckOf(sha: string, live: string): Promise<FullCheck> {
  if (ciRuns(sha).some((ciRun) => ciRun.conclusion === "success")) return { passed: true };
  const mainHead = remoteMainHead();
  if (mainHead !== sha) {
    die(
      `✗ ship: ${sha.slice(0, 7)} is not main's head (${mainHead.slice(0, 7)}), and a full check can only be started on main's head, so none can cover it. Run ship again to ship main's head, or wait for a full check to pass on ${sha.slice(0, 7)}. Production stays put.`,
    );
  }
  const first = await startedFullCheck(sha);
  if (first) return daily && !first.passed ? triedAgain(sha, first) : first;
  if (daily) holdForUnfinishedCheck(sha, live);
  return die(`✗ ship: the full check for ${sha.slice(0, 7)} did not finish in ${CHECK_DEADLINE_SECONDS / 60} minutes, so production stays put.`);
}

interface OpenIssue {
  number: number;
  title: string;
  createdAt: string;
  labels: { name: string }[];
}

function openIssuesTitled(opening: string): OpenIssue[] {
  const open = gh(["issue", "list", "--state", "open", "--search", `"${opening}" in:title`, "--json", "number,title,createdAt,labels"]);
  if (open.status !== 0) die(`✗ ship: listing the open "${opening}" issues failed.\n${open.stderr.trim()}`);
  return (JSON.parse(open.stdout) as OpenIssue[]).filter(({ title }) => title.startsWith(opening));
}

const outlastedItsSession = ({ createdAt, labels }: OpenIssue) => labels.some(({ name }) => name === TICKET) && Date.now() - Date.parse(createdAt) > SESSION_BUILD_HOURS * 3_600_000;

const ownerCalled = (why: string) => `@${OWNER} this is still held, and the session that took it is past its ${SESSION_BUILD_HOURS} hours, so it needs you.\n\n${why}`;

const toBuild: string[] = [];

function handToBuilder(issue: string): void {
  if (!daily || !process.env.GITHUB_OUTPUT) return;
  toBuild.push(issue);
  appendFileSync(process.env.GITHUB_OUTPUT, `to-build=${toBuild.join(" ")}\n`);
}

function fileBug({ openAs, title, why, doneWhen }: { openAs: string; title: string; why: string; doneWhen: string }): string {
  const [existing] = openIssuesTitled(openAs);
  const filed = existing ? gh(["issue", "comment", String(existing.number), "--body", outlastedItsSession(existing) ? ownerCalled(why) : why]) : gh(["issue", "create", "--title", title, "--body", `## Why\n\n${why}\n\n## Done when\n\n${doneWhen}`]);
  if (filed.status !== 0) die(`✗ ship: ${title}, and filing it failed.\n${filed.stderr.trim()}`);
  const link = filed.stdout.trim() || `#${existing?.number}`;
  const issue = existing ? String(existing.number) : /issues\/(\d+)/.exec(link)?.[1];
  if (issue === undefined) die(`✗ ship: ${title}, and gh named no issue it filed: ${link}`);
  handToBuilder(issue);
  return link;
}

const HELD_DONE_WHEN = `- Production serves a commit of main that passed the whole full check. The ship closes this issue itself once it sees that, so leave it open and let commits say \`Refs\`, never \`Closes\`.
- The same mistake is gone from the rest of this app.

Get production moving first, then stop the repeat:

1. Land the smallest change that ends the cause, wherever it is: this app, the runner, a shared tool. A test changes only when it expects behavior someone changed on purpose; weakening one to get it green ships the bug.
2. Dispatch the ship and wait for that run: \`gh workflow run ${SHIP_WORKFLOW}\`. It leaves a rollback alone, which \`ship\` by hand does not. Red again, it comments here what is red now: fix that the same way, on this issue, until production moves.
3. Production is live and this issue is closed: now fix the same mistake wherever else this app makes it, and land that.
4. Read the closed "Ship held" issues of every app (\`gh search issues --owner @me "${HELD_TITLE}" in:title --state closed\`). When this kind of red held a ship before, file one build with \`file-issue\`, in the repo that owns it, for a guard that catches the kind before the ship. One that would slow every landing is filed as an \`idea\` instead, for the owner to decide.

Only money, a login nobody but the owner has, or a real product decision goes to the owner: @mention him here with one yes or no question and your pick.`;

function holdShip(what: string, why: string[]): never {
  const title = `${HELD_TITLE} ${what}`;
  return die(`✗ ship: ${title}. Filed: ${fileBug({ openAs: HELD_TITLE, title, why: why.join("\n\n"), doneWhen: HELD_DONE_WHEN })}`);
}

function closeHolds(live: string): void {
  for (const { number } of openIssuesTitled(HELD_TITLE)) {
    const closed = gh(["issue", "close", String(number), "--comment", `Production serves ${live.slice(0, 7)}, main's newest commit when it shipped, so the ship is no longer held.`]);
    if (closed.status !== 0) die(`✗ ship: production serves ${live.slice(0, 7)}, but closing #${number}, which it ends, failed.\n${closed.stderr.trim()}`);
  }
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

interface Red {
  steps: string[];
  shown: string;
}

function redOf(runId: number | undefined): Red {
  const { lines, unread } = failedLog(runId);
  if (unread) return { steps: [], shown: `> Its log could not be read: ${unread}.` };
  const steps = redSteps(lines);
  const failingTests = [...new Set(lines.filter((line) => /\bFAIL\b|✗|×/.test(line)).map((line) => line.trim()))].slice(0, SHOWN_LINES);
  const budgetPerStep = Math.floor(ALL_STEPS_SHOWN_LINES / Math.max(steps.size, 1));
  const named = steps.size
    ? [`Red steps: ${[...steps.keys()].join(", ")}`, ...[...steps.values()].map((section) => fenced(stepExcerpt(section, budgetPerStep)))]
    : [`Its log names no red step; its last lines:\n${fenced(lines.filter(Boolean).slice(-SHOWN_LINES))}`];
  return { steps: [...steps.keys()], shown: [...named, ...(failingTests.length ? [`Failing tests:\n${failingTests.join("\n")}`] : [])].join("\n\n") };
}

function holdForRedCheck(sha: string, live: string, runId: number | undefined): never {
  return holdShip(`the full check is red on ${sha.slice(0, 7)}`, [
    `> The full check, integration suite included, is red on ${sha.slice(0, 7)}, so production stays on ${live.slice(0, 7)}, the last build that passed it.`,
    redOf(runId).shown,
    `Merges since ${live.slice(0, 7)}:\n${namesBetween(live, sha)}`,
  ]);
}

function fileFlake(sha: string, runId: number): void {
  const { steps, shown } = redOf(runId);
  const title = `Flaky in the ship's full check: ${steps.join(", ") || "no step named"}`;
  const why = [`> The full check was red on ${sha.slice(0, 7)}, then green on the same commit untouched, so that commit shipped. Found by ${runUrl()}.`, shown].join("\n\n");
  const doneWhen = "- The cause its log shows is fixed, in this app, the runner or a shared tool, with no rerun or reproduction asked for, and is gone from the rest of this app.\n- When the log shows no cause, the flaky test is deleted, or replaced by a simpler test of the same rule when it guards stakes (money, data, trust).";
  console.log(`Red once, then green: ${fileBug({ openAs: title, title, why, doneWhen })}`);
}

function kitCarried(sha: string): string | undefined {
  const stamp = run("git", ["show", `${sha}:${KIT_STAMP}`]);
  if (stamp.status !== 0) return undefined;
  const { commit } = JSON.parse(stamp.stdout) as { commit?: string };
  return commit ?? die(`✗ ship: ${KIT_STAMP} at ${sha.slice(0, 7)} names no kit commit, so its whole check cannot be looked up.`);
}

function kitReader(kit: string): typeof gh {
  if (APP_KEY === "") return gh;
  try {
    return ghAs({ ...process.env, GH_TOKEN: ghTokenOfApp(APP_KEY, gh, `so the whole check of kit ${kit.slice(0, 7)} is unread`) });
  } catch (error) {
    if (error instanceof Stopped) die(`✗ ship: ${error.message}.`);
    throw error;
  }
}

async function kitVerdict(kit: string): Promise<string> {
  const read = kitReader(kit);
  const deadline = Date.now() + KIT_DEADLINE_SECONDS * 1000;
  for (;;) {
    const listed = read(["api", `repos/${KIT_REPO}/commits/${kit}/statuses?per_page=100`]);
    if (listed.status !== 0) die(`✗ ship: could not read ${KIT_REPO}'s whole check of kit ${kit.slice(0, 7)}, so production stays put.\n${listed.stderr.trim()}`);
    const newest = (JSON.parse(listed.stdout) as { context: string; state: string }[]).find(({ context }) => context === KIT_MARK)?.state ?? "unmarked";
    if ((newest !== "unmarked" && newest !== "pending") || Date.now() >= deadline) return newest;
    await pause(POLL_SECONDS);
  }
}

async function holdForUnprovenKit(sha: string, live: string): Promise<void> {
  const kit = kitCarried(sha);
  if (kit === undefined || kit === kitCarried(live) || kitUnchecked) return;
  const verdict = await kitVerdict(kit);
  if (verdict === "success") return;
  const red = verdict === "failure" || verdict === "error";
  holdShip(red ? `the kit it carries, ${kit.slice(0, 7)}, is red` : `the kit it carries, ${kit.slice(0, 7)}, was never checked whole`, [
    red
      ? `> design-kit's whole check is red on ${kit.slice(0, 7)}, the kit ${sha.slice(0, 7)} carries, so production stays on ${live.slice(0, 7)}.`
      : `> design-kit's whole check left no verdict on ${kit.slice(0, 7)}, the kit ${sha.slice(0, 7)} carries, in ${KIT_DEADLINE_SECONDS / 60} minutes, so production stays on ${live.slice(0, 7)}.`,
    red
      ? `Nothing in this app is wrong. ${KIT_REPO}'s open bug "The whole check is red on main" says what is; once a newer kit is marked green, land it here with \`kit-land\` and ship again.`
      : `The \`design-kit-whole\` timer on the PC writes that verdict (\`bin/whole-run\` in ${KIT_REPO}); \`systemctl status design-kit-whole\` says why it has not. Ship again once it has.`,
    `A fix that cannot wait ships by hand with \`ship --kit-unchecked\`. Found by ${runUrl()}.`,
  ]);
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

function holdForFailedDeploy(expected: string, serving: string): never {
  return holdShip(`production never served ${expected.slice(0, 7)}`, [
    `> Release is ${expected.slice(0, 7)}, but after ${DEPLOY_DEADLINE_SECONDS / 60} minutes ${HEALTH} still reports ${serving}, so production is on an older build or down.`,
    `Railway's deploy log for ${SERVICE} says why. Found by ${runUrl()}.`,
  ]);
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
  pushRelease(serving);
  return serving;
}

interface Shipped {
  release: string;
  moved: boolean;
  flakedRunId?: number | undefined;
}

async function moveRelease(): Promise<Shipped> {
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
  let flakedRunId: number | undefined;
  if (!rollback) {
    await holdForUnprovenKit(target, live);
    const fullCheck = await fullCheckOf(target, live);
    if (fullCheck.cancelled && daily) holdForUnfinishedCheck(target, live);
    if (fullCheck.cancelled) die(`✗ ship: the full check for ${target.slice(0, 7)} was cancelled before it finished (another CI run took its place), so it proved nothing. Run ship again; production stays put.`);
    if (!fullCheck.passed) holdForRedCheck(target, live, fullCheck.runId);
    flakedRunId = fullCheck.flakedRunId;
  }

  if (rollback) {
    const stranded = migrationsBetween(target, live);
    console.log(`Rolling production back to ${target.slice(0, 7)}, leaving:\n${namesBetween(target, live)}`);
    if (stranded) console.log(`These migrations stay applied, so the old code runs against them:\n${stranded}`);
    pushRelease(target, `--force-with-lease=${RELEASE}:${live}`);
    git("push", "--quiet", "--force", "origin", `${live}:${HOLD}`);
  } else {
    const applying = migrationsBetween(live, target);
    console.log(`Shipping ${target.slice(0, 7)}:\n${namesBetween(live, target)}`);
    if (applying) console.log(`Migrations that run on this deploy:\n${applying}`);
    pushRelease(target);
    if (held) git("push", "--quiet", "origin", `:${HOLD}`);
  }
  return { release: target, moved: true, flakedRunId };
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
const { release, moved, flakedRunId } = await moveRelease();
if (daily) {
  const serving = await awaitProduction(release);
  if (flakedRunId !== undefined) fileFlake(release, flakedRunId);
  if (serving) holdForFailedDeploy(release, serving);
  console.log(`Production runs ${release.slice(0, 7)}.`);
} else if (moved) {
  const waited = run("deploy-wait", [release], "inherit");
  if (waited.status !== 0) process.exit(waited.status ?? 1);
}
if ((daily || moved) && release === chooseForward()) closeHolds(release);
