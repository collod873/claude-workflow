import { DISPATCH_COVERS_MINUTES, dispatchedSince, onGitHubSchedule } from "./dispatched.ts";
import { ghAs, MACHINE_REPO } from "./post.ts";
import { LABEL as PC, VARIABLE } from "./runner.ts";

const GITHUB_HOSTED = "ubuntu-latest";
const DAY = 24 * 60 * 60_000;
const WEEK_DAYS = 7;
const SPIKE_MINUTES = 200;
const SPIKE = "GitHub minutes spike";

type Runner = { status: string; labels: { name: string }[] };
type UsageItem = { product: string; unitType: string; quantity: number; repositoryName: string };
type SpikeIssue = { number: number; state: string; body: string; comments: { body: string }[] };

const failedLine = (args: string[], stderr: string) => `gh ${args.join(" ")}: ${stderr.trim()}`;

function gh(args: string[], token?: string): string {
  const ran = ghAs(token === undefined ? process.env : { ...process.env, GH_TOKEN: token })(args);
  if (ran.status !== 0) throw new Error(failedLine(args, ran.stderr || ran.stdout));
  return ran.stdout;
}

function variableOf(repo: string): string | undefined {
  const ran = ghAs(process.env)(["--missing-answers", "variable", "get", VARIABLE, "-R", repo]);
  if (ran.status === 0) return ran.stdout.trim();
  if (/not found|HTTP 404/i.test(ran.stderr)) return undefined;
  throw new Error(failedLine(["variable", "get", VARIABLE, "-R", repo], ran.stderr));
}

function machineClockCovers(): string | undefined {
  try {
    return dispatchedSince(MACHINE_REPO, "runner-watch.yml", DISPATCH_COVERS_MINUTES);
  } catch (error) {
    console.error(`runner-watch: ${error instanceof Error ? error.message : String(error)}, so this scheduled pass flips anyway`);
    return undefined;
  }
}

function flip(): void {
  const covered = onGitHubSchedule() ? machineClockCovers() : undefined;
  if (covered !== undefined) {
    console.log(`runner-watch: the machine clock's dispatched runner watch already ran at ${covered}, so GitHub's late schedule run flips nothing`);
    return;
  }
  const repos = gh(["api", "installation/repositories", "--paginate", "--jq", ".repositories[].full_name"]).split("\n").filter(Boolean);
  const failed: string[] = [];
  for (const repo of repos) {
    try {
      flipRepo(repo);
    } catch (error) {
      failed.push(error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error));
    }
  }
  if (failed.length > 0) throw new Error(`${failed.length} of ${repos.length} repos unchecked, first: ${failed[0]}`);
}

function flipRepo(repo: string): void {
  const pcRunners = (JSON.parse(gh(["api", `repos/${repo}/actions/runners`])) as { runners: Runner[] }).runners.filter(({ labels }) => labels.some(({ name }) => name === PC));
  if (pcRunners.length === 0) return;
  const online = pcRunners.some(({ status }) => status === "online");
  const current = variableOf(repo);
  const to = !online && current === PC ? GITHUB_HOSTED : online && current === GITHUB_HOSTED ? PC : undefined;
  if (to === undefined) return;
  gh(["variable", "set", VARIABLE, "-R", repo, "--body", to]);
  const flipped = to === PC ? "github -> pc, its PC runners are back" : "pc -> github, its PC runners are offline";
  console.log(`runner-watch: ${new Date().toISOString().replace(/\.\d+Z$/, "Z")} ${repo} ${flipped}`);
}

function weekEndingOn(lastDay: string): string[] {
  const last = Date.parse(`${lastDay}T00:00:00Z`);
  return Array.from({ length: WEEK_DAYS }, (_, back) => new Date(last - (WEEK_DAYS - 1 - back) * DAY).toISOString().slice(0, 10));
}

function billedMinutesByRepo(owner: string, day: string): Map<string, number> {
  const [year, month, date] = day.split("-").map(Number);
  const usage = (JSON.parse(gh(["api", `users/${owner}/settings/billing/usage?year=${year}&month=${month}&day=${date}`], process.env.BILLING_TOKEN)) as { usageItems: UsageItem[] }).usageItems;
  const byRepo = new Map<string, number>();
  for (const { product, unitType, quantity, repositoryName } of usage) {
    if (product.toLowerCase() !== "actions" || unitType.toLowerCase() !== "minutes" || quantity <= 0) continue;
    const repo = repositoryName.includes("/") ? repositoryName : `${owner}/${repositoryName}`;
    byRepo.set(repo, (byRepo.get(repo) ?? 0) + quantity);
  }
  return byRepo;
}

function isPrivate(repo: string): boolean {
  return gh(["api", `repos/${repo}`, "--jq", ".private"]).trim() === "true";
}

const totalOf = (byRepo: [string, number][]) => Math.round(byRepo.reduce((total, [, spent]) => total + spent, 0));

function spikeOn(owner: string, day: string): string | undefined {
  const billed = [...billedMinutesByRepo(owner, day)];
  if (totalOf(billed) <= SPIKE_MINUTES) return undefined;
  const spent = billed.filter(([repo]) => isPrivate(repo)).sort(([, one], [, other]) => other - one);
  if (totalOf(spent) <= SPIKE_MINUTES) return undefined;
  return [`Private repos used ${totalOf(spent)} GitHub minutes on ${day}, past the ${SPIKE_MINUTES} a normal day stays under:`, "", ...spent.map(([repo, minutes]) => `- ${repo}: ${Math.round(minutes)}`)].join("\n");
}

function minutes(owner: string, lastDay: string): void {
  const spikes = weekEndingOn(lastDay).flatMap((day) => {
    const said = spikeOn(owner, day);
    return said === undefined ? [] : [{ day, said }];
  });
  if (spikes.length === 0) return;
  const issues = JSON.parse(gh(["issue", "list", "--state", "all", "--search", `"${SPIKE}" in:title`, "--json", "number,state,body,comments"])) as SpikeIssue[];
  const told = issues.flatMap(({ body, comments }) => [body, ...comments.map((comment) => comment.body)]).join("\n");
  const untold = spikes.filter(({ day }) => !told.includes(`on ${day},`));
  if (untold.length === 0) return;
  const body = untold.map(({ said }) => said).join("\n\n");
  const open = issues.find(({ state }) => state === "OPEN");
  if (open === undefined) gh(["issue", "create", "--title", `${SPIKE} on ${untold.map(({ day }) => day).join(" and ")}`, "--assignee", owner, "--body", body]);
  else gh(["issue", "comment", String(open.number), "--body", body]);
}

if (import.meta.main) {
  const [mode, owner, day] = process.argv.slice(2);
  const asked = mode === "flip" ? flip : mode === "minutes" && owner !== undefined && day !== undefined && /^\d{4}-\d\d-\d\d$/.test(day) ? () => minutes(owner, day) : undefined;
  if (asked === undefined) {
    console.error("runner-watch: usage: runner-watch flip | runner-watch minutes <owner> <last-day-yyyy-mm-dd>");
    process.exit(2);
  }
  try {
    asked();
  } catch (error) {
    console.error(`runner-watch: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
    process.exit(1);
  }
}
