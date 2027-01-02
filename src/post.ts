import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text as read } from "node:stream/consumers";
import { added, filedLine, likelyMatches, matchRefusals, NEW, unlisted } from "./door.ts";
import { dedashed } from "./em-dash.ts";
import {
  BUG_SHAPE,
  BUILD_SHAPE,
  IDEA_SHAPE,
  LOOK_INTO_SHAPE,
  OWNER_SHAPE,
  NEXT_HEADING,
  SPEC_SHAPE,
  WHY_SHAPE,
  bugRefusals,
  matchEnd,
  noteRefusals,
  rewriteRefusals,
  specRefusals,
  ticketRefusals,
} from "./ticket-shape.ts";
import { BUG, HELD, LABELS, MACHINE, NOTE, OWNER, OWNER_STEP, PAUSED, RESEARCH, SONNET_BUILDERS, SPEC, STUCK, TICKET, TICKET_PREFIX, WAITING, type LabelName, type MarkedLabel } from "./spelled.ts";
import { addBlocker, blockingOf, FILED_ISSUE } from "./issue-links.ts";

export interface Posting {
  kind: string;
  text: string;
  title?: string | undefined;
  sessionId?: string | undefined;
  labels?: LabelName[];
  withheld?: LabelName | undefined;
}

export type Gh = (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

export const GITHUB = join(import.meta.dirname, "..", "bin", "github");
const ARGUMENT_BYTES = 65536;

function bodiesInFiles(args: string[], dir: () => string): string[] {
  const moved = [...args];
  for (const [at, arg] of args.entries()) {
    if (at === 0 || Buffer.byteLength(arg) < ARGUMENT_BYTES) continue;
    const file = join(dir(), `body-${String(at)}`);
    if (args[at - 1] === "--body") {
      writeFileSync(file, arg);
      moved.splice(at - 1, 2, "--body-file", file);
    } else if (args[at - 1] === "-f" && arg.startsWith("body=")) {
      writeFileSync(file, arg.slice("body=".length));
      moved.splice(at - 1, 2, "-F", `body=@${file}`);
    }
  }
  return moved;
}

export const ghAs =
  (env: NodeJS.ProcessEnv): Gh =>
  (args, input) => {
    let held: string | undefined;
    const dir = () => (held ??= mkdtempSync(join(tmpdir(), "gh-body-")));
    try {
      const ran = spawnSync(GITHUB, bodiesInFiles(args, dir), { input, encoding: "utf8", maxBuffer: Infinity, env, stdio: ["pipe", "pipe", "pipe", 2] });
      return { status: ran.status, stdout: ran.stdout ?? "", stderr: ran.stderr || (ran.error?.message ?? "") };
    } finally {
      if (held !== undefined) rmSync(held, { recursive: true, force: true });
    }
  };
export const gh = ghAs(process.env);
export const FILED = /\/issues\/(\d+)\s*$/;
export const git = (args: string[], input?: string) => spawnSync("git", args, { input, encoding: "utf8", maxBuffer: Infinity });

export class Stopped extends Error {}

const RED = 1;

export function endedRed(line: string): number {
  console.error(line);
  return RED;
}

export const unread = (line: string): never => {
  throw new Stopped(line);
};

const readOrUnread = (got: ReturnType<Gh>, line: string): string => (got.status === 0 ? got.stdout.trim() : unread(line));

export const ghRead = (args: string[], line: string) => readOrUnread(gh(args), line);
export const gitRead = (args: string[], line: string, input?: string) => readOrUnread(git(args, input), line);

export async function readOrStop<Ended>(stage: string, run: () => Ended | Promise<Ended>): Promise<Ended | number> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Stopped) return endedRed(`${stage}: ${error.message}`);
    throw error;
  }
}

export const treePathed = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => (env.TREE_PATH === undefined || env.TREE_PATH === "" ? env : { ...env, PATH: `${env.TREE_PATH}:${env.PATH ?? ""}` });

export function commandRefusedIn(tree: string, command: string, env: Record<string, string> = {}): Promise<{ lastLine: string; output: string } | undefined> {
  return new Promise((resolve) => {
    execFile("bash", ["-c", command], { cwd: tree, env: treePathed({ ...process.env, ...env }), encoding: "utf8", maxBuffer: Infinity }, (error, stdout, stderr) => {
      const output = `${stderr}${stdout}`;
      resolve(error === null ? undefined : { lastLine: output.trim().split("\n").at(-1) || `it ended ${typeof error.code === "number" ? error.code : null}`, output });
    });
  });
}

export const machineBin = (command: string) => join(process.env.MACHINE_BIN ?? join(import.meta.dirname, "..", "bin"), command);

export const mark = (issue: string, label: MarkedLabel, ...count: ("--try" | "--untry")[]) => {
  const marked = spawnSync(machineBin("mark"), [issue, label, ...count], { stdio: ["ignore", "ignore", "inherit"] });
  if (marked.status !== 0) throw new Stopped(`bin/mark #${issue} ${label} ended non-zero, so nothing after it is posted, closed, marked or hired`);
};

export const REPAIR_HAND_OFF = "<!-- repair hand-off -->";
const SELF_HOSTED = "self-hosted";
export const REPAIR_RUNNER = "pc-repair";

export interface Caller {
  who: string;
  said: string;
  stopped?: string;
}

const runLink = () => {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  return server && repo && run ? `${server}/${repo}/actions/runs/${run}${attempt ? `/attempts/${attempt}` : ""}` : undefined;
};

const firstLineOf = (got: ReturnType<Gh>) => (got.stderr || got.stdout).trim().split("\n")[0] ?? "";

type Runners = { runners?: { status?: string; labels?: { name?: string }[] }[] };
type Unlabelled = { event?: string; label?: { name?: string }; actor?: { login?: string } };

function repairRunnerOnline(): string | undefined {
  const got = gh(["api", "repos/{owner}/{repo}/actions/runners"]);
  if (got.status !== 0) return `its repair runner could not be read: ${firstLineOf(got)}`;
  try {
    const { runners = [] } = JSON.parse(got.stdout) as Runners;
    return runners.some(({ status, labels = [] }) => status === "online" && labels.some(({ name }) => name === REPAIR_RUNNER)) ? undefined : "no repair runner of this repo is online on the PC";
  } catch {
    return "its repair runner could not be read";
  }
}

function resumedByRepair(issue: string): string | undefined {
  const got = gh(["api", "--paginate", "--slurp", `repos/{owner}/{repo}/issues/${issue}/events`]);
  if (got.status !== 0) return `its events could not be read: ${firstLineOf(got)}`;
  try {
    const unstuck = (JSON.parse(got.stdout) as Unlabelled[][]).flat().filter(({ event, label }) => event === "unlabeled" && label?.name === STUCK);
    return unstuck.at(-1)?.actor?.login === MACHINE ? `the repair agent already took \`${STUCK}\` off it once, so none is hired again until you take \`${STUCK}\` off yourself` : undefined;
  } catch {
    return "its events could not be read";
  }
}

function repairUnhired(issue: string, story: string): string | undefined {
  const unhired = repairRunnerOnline() ?? resumedByRepair(issue);
  if (unhired !== undefined) return unhired;
  const run = runLink();
  const handOff = [REPAIR_HAND_OFF, `${story}.`, ...(run === undefined ? [] : [`The run that marked it \`${STUCK}\`: ${run}`]), `A repair agent is hired for it on the owner's PC: it ends the cause and takes \`${STUCK}\` off, or asks the owner one question here.`].join("\n\n");
  const posted = commentOnTicket(issue, handOff, gh);
  if (posted.refusals.length > 0) return `its hand-off to the repair agent would not post: ${posted.refusals.join("; ")}`;
  const hired = gh(["workflow", "run", CALLER_FILE, "-f", `ticket=${issue}`, "-f", `repair=${issue}`]);
  return hired.status === 0 ? undefined : `its repair agent could not be hired through ${CALLER_FILE}: ${firstLineOf(hired)}`;
}

export function calledOwner(issue: string, { who, said, stopped = "stopped" }: Caller, why: string, follows?: string): number {
  mark(issue, STUCK);
  const reason = `${why}${follows === undefined ? "" : `. ${follows}`}`;
  const onPc = process.env.RUNNER_ENVIRONMENT === SELF_HOSTED;
  const unhired = onPc ? repairUnhired(issue, `${who} of #${issue} ${stopped}: ${reason}`) : undefined;
  if (onPc && unhired === undefined) return endedRed(`${said}, ${why}, so a repair agent is hired for it`);
  const unhiredNote = unhired === undefined ? "" : `\n\nNo repair agent was hired: ${unhired}.`;
  const { refusals } = commentOnTicket(issue, `@${OWNER} ${who} of #${issue} ${stopped} and needs you: ${reason}${unhiredNote}`, gh);
  for (const refusal of refusals) console.error(`${said}, and its call to the owner would not post: ${refusal}`);
  return endedRed(`${said}, ${why}`);
}

export interface Held {
  has(label: LabelName): boolean;
}

const heldOn = (labels: Held) => HELD.find((label) => labels.has(label));

export const heldOf = (labels: { name?: string }[] | undefined): Held => new Set((labels ?? []).map(({ name }) => name));

export const NOTHING_MARKED = "so nothing is marked";

export interface Standing {
  labels: Held;
  closed: boolean;
}

export const stoodDown = ({ labels, closed }: Standing): string | undefined => {
  if (closed) return "is closed";
  const held = heldOn(labels);
  return held === undefined ? undefined : `is marked ${held}`;
};

export const stoodDownOrWaiting = (standing: Standing): string | undefined => stoodDown(standing) ?? (standing.labels.has(WAITING) ? `is marked ${WAITING}` : undefined);

export function standingOn(issue: string, gh: Gh): Standing {
  const unreadLine = `the labels of #${issue} could not be read, ${NOTHING_MARKED}`;
  const got = gh(["issue", "view", issue, "--json", "labels,state"]);
  if (got.status !== 0) return unread(unreadLine);
  try {
    const { labels, state } = JSON.parse(got.stdout) as { labels?: unknown; state?: unknown };
    return Array.isArray(labels) ? { labels: heldOf(labels as { name?: string }[]), closed: state === "CLOSED" } : unread(unreadLine);
  } catch {
    return unread(unreadLine);
  }
}

interface Kind {
  refuses: (text: string) => string[];
  labels: LabelName[];
}

export const MISSING = /HTTP 404/;
export const ticketBranch = (ticket: string) => `${TICKET_PREFIX}${ticket}`;

const FROM_KINDS = ["researched", "review", "done-check", "fault", "first-step"] as const;
export type FromKind = (typeof FROM_KINDS)[number];
export interface From {
  repo: string | undefined;
  number: string;
  kind: FromKind;
}
const named = (repo: string | undefined, number: string) => `${repo ?? ""}#${number}`;
export const fromHere = (number: string) => named(process.env.GH_REPO || undefined, number);
export const fromLine = (origin: string, kind: FromKind) => `<!-- from: ${origin} ${kind} -->`;
const FROM_LINE = new RegExp(`^<!-- from: ([\\w.-]+/[\\w.-]+)?#(\\d+) (${FROM_KINDS.join("|")}) -->$`, "m");
export function fromOf(body: string): From | undefined {
  const [, repo, number, kind] = FROM_LINE.exec(body) ?? [];
  return number === undefined ? undefined : { repo, number, kind: kind as FromKind };
}
export const MACHINE_REPO = `${OWNER}/claude-workflow`;
const callerRepo = /^([^/]+\/[^/]+)\//.exec(process.env.CALLED_FROM ?? "")?.[1];
export const FOREIGN = callerRepo !== undefined && callerRepo !== MACHINE_REPO;
export const ENROLLED_CALLER = "machine.yml";
export const CALLER_FILE = /\/([^/@]+)@/.exec(process.env.CALLED_FROM ?? "")?.[1] ?? ENROLLED_CALLER;
export function followUpBody(whyLines: string[], done: string[]): string {
  return ["## Why", "", ...whyLines, "", "## Done when", "", ...done.map((sentence) => `- ${sentence}`), ""].join("\n");
}

export { OWNER, RESEARCH, STUCK, WAITING, type MarkedLabel };

const KINDS: Record<string, Kind> = {
  ticket: { refuses: ticketRefusals, labels: [TICKET] },
  bug: { refuses: bugRefusals, labels: [TICKET, BUG] },
  note: { refuses: noteRefusals, labels: [NOTE] },
  research: { refuses: noteRefusals, labels: [NOTE, RESEARCH] },
  owner: { refuses: noteRefusals, labels: [NOTE, OWNER_STEP] },
  spec: { refuses: specRefusals, labels: [SPEC] },
};

interface DoorKind {
  files: string;
  says: string;
  starts?: LabelName;
  trialled?: true;
}

const DOOR: Record<string, DoorKind> = {
  idea: { files: "note", says: IDEA_SHAPE },
  "look-into": { files: "research", says: LOOK_INTO_SHAPE },
  build: { files: "ticket", says: BUILD_SHAPE, starts: TICKET },
  bug: { files: "bug", says: BUG_SHAPE, starts: TICKET },
  spec: { files: "spec", says: SPEC_SHAPE, starts: SPEC, trialled: true },
  owner: { files: "owner", says: OWNER_SHAPE },
};

const REPO = "--repo <owner/name>";
const BLOCKED_BY = "--blocked-by <[owner/name]#number>";
const PAUSED_FLAG = "--paused";
const DOOR_USAGE = `file-issue: usage: file-issue ${Object.keys(DOOR).join("|")} --title <title> --body-file <path> [${NEW}] [${REPO}] [${PAUSED_FLAG}] [${BLOCKED_BY}]...\n       file-issue add <number> --body-file <path> [${REPO}]`;

const doorHelp = (): string[] => [
  `file-issue: file a GitHub issue of one kind (${Object.keys(DOOR).join(", ")}) on the repo you're in.`,
  DOOR_USAGE,
  WHY_SHAPE,
  "Filing a build, bug or spec says whether this repo is enrolled, so whether it builds at once or waits for a session.",
  "Before filing, it reads the repo's open issues and stops on a title that may be the same job, listing each for you to read.",
  "add: your new evidence goes onto an open issue as a comment, for a match that is the same job.",
  `${NEW}: files anyway, for a match that is a different job.`,
  `${REPO}: files on that repo instead of the one this clone's origin names, whatever GH_REPO says; outside any git repo, it is required.`,
  `${PAUSED_FLAG}: a build, bug or spec, filed already \`${PAUSED}\`, so nothing starts it until Collin takes \`${PAUSED}\` off.`,
  `${BLOCKED_BY}: a build, bug or spec, once per blocker, any repo, a bare #number meaning the filing's own: links it blocked by each and, while any is open, files it \`${WAITING}\` so it starts only once reconcile sees every one closed.`,
  ...Object.entries(DOOR).map(([kind, { says }]) => `${kind}: ${says}`),
];

const FIRST_HEADING = /^##[ \t].*$/m;

const BESIDE = " · ";
const FILED_AT = /github\.com\/[^/\s]+\/([^/\s]+)\/issues\/(\d+)/;

const sessionLine = (sessionId: string) => `Session: \`${sessionId}\``;
export const FILED_IN = new RegExp(`^${sessionLine("([^`]+)")}(?:${BESIDE}.*)?\\s*$`, "m");
const sessionsPage = (repo: string, number: string) => `[sessions](https://github.com/${OWNER}/transcripts/blob/main/issues/${repo.toLowerCase()}-${number}.md)`;

function stampedWithSession(text: string, sessionId: string | undefined, page?: string): string {
  const found = FIRST_HEADING.exec(text);
  if (found === null) return text;
  const start = matchEnd(found);
  const next = NEXT_HEADING.exec(text.slice(start));
  const end = next === null ? text.length : start + next.index;
  const section = text.slice(start, end).replace(/\s+$/, "");
  const session = sessionId ? sessionLine(sessionId) : undefined;
  const stamp = [session, page].filter((part) => part !== undefined).join(BESIDE);
  const carried = page ?? session;
  if (stamp === "" || (carried !== undefined && section.includes(carried))) return text;
  const stamped = session !== undefined && section.includes(session) ? section.replace(session, stamp) : `${section}\n\n${stamp}`;
  return `${text.slice(0, start)}${stamped}\n\n${text.slice(end)}`;
}

function linkedToSessions(posting: Posting, text: string, url: string, gh: Gh): { refusals: string[]; said: string } {
  const [, repo, number] = FILED_AT.exec(url) ?? [];
  if (repo === undefined || number === undefined) return { refusals: [], said: url };
  const linked = stampedWithSession(text, posting.sessionId, sessionsPage(repo, number));
  if (linked === text) return { refusals: [], said: url };
  for (const refusal of written(gh, ["issue", "edit", number, "--body", linked]).refusals) console.error(`${url} was filed, but ${refusal}, so it carries no sessions link`);
  return { refusals: [], said: url };
}

function written(gh: Gh, args: string[]): { refusals: string[]; said: string } {
  const { status, stdout, stderr } = gh(args);
  if (status !== 0) return { refusals: [`gh ${args[0]} ${args[1]} failed: ${(stderr || stdout).trim().split("\n")[0]}`], said: "" };
  return { refusals: [], said: stdout.trim() };
}

export const commentOnTicket = (ticket: string, text: string, gh: Gh) => written(gh, ["issue", "comment", ticket, "--body", dedashed(text)]);

const COMMENT_ID = /#issuecomment-(\d+)$/;
export function commentEdited(url: string, text: string, gh: Gh): { refusals: string[]; said: string } {
  const id = COMMENT_ID.exec(url)?.[1];
  return id === undefined ? { refusals: [`${url} names no comment`], said: "" } : written(gh, ["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${id}`, "-f", `body=${dedashed(text)}`]);
}

const TRUSTED = new Set([`User ${OWNER}`, `Bot ${MACHINE}`]);

const trusted = (said: unknown): said is { author: string; body: string } =>
  typeof said === "object" &&
  said !== null &&
  "author" in said &&
  typeof said.author === "string" &&
  "type" in said &&
  "body" in said &&
  typeof said.body === "string" &&
  TRUSTED.has(`${String(said.type)} ${said.author}`);

export function commentsRead(number: string, line: string, gh: Gh): string[] {
  const got = gh(["api", "--paginate", `repos/{owner}/{repo}/issues/${number}/comments`, "--jq", ".[] | {author: .user.login, type: .user.type, body}"]);
  if (got.status !== 0) return unread(line);
  try {
    return got.stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line): unknown => JSON.parse(line))
      .filter(trusted)
      .map(({ body }) => body);
  } catch {
    return unread(line);
  }
}

export interface Opened {
  number?: number;
  state?: string;
  state_reason?: string | null;
  created_at?: string;
  pull_request?: object;
  user?: { login?: string };
  labels?: { name?: string }[];
  body?: string | null;
}

export type Admission = string | undefined;

export function opened(path: string, line: string, gh: Gh, repo = "{owner}/{repo}"): Opened | "missing" {
  const got = gh(["--missing-answers", "api", `repos/${repo}/issues/${path}`]);
  if (got.status !== 0) return MISSING.test(got.stderr) ? "missing" : unread(line);
  try {
    return JSON.parse(got.stdout) as Opened;
  } catch {
    return unread(line);
  }
}

export interface Asked {
  title: string;
  body: string;
  labels: Held;
  closed: boolean;
}

export const askedOn = (issue: string, unchanged: string): Asked => askedIssue(ghRead(["issue", "view", issue, "--json", "title,body,labels,state"], `#${issue} could not be read, ${unchanged}`)) ?? unread(`#${issue} could not be read, ${unchanged}`);

function askedIssue(stdout: string): Asked | undefined {
  try {
    const { title, body, labels, state } = JSON.parse(stdout) as { title?: unknown; body?: unknown; labels?: unknown; state?: unknown };
    return typeof title === "string" && typeof body === "string" && Array.isArray(labels) ? { title, body, labels: heldOf(labels as { name?: string }[]), closed: state === "CLOSED" } : undefined;
  } catch {
    return undefined;
  }
}

export function rewriteTicket(ticket: string, read: string, rewrite: string, gh: Gh): { refusals: string[]; said: string } {
  const refused = rewriteRefusals(read, dedashed(rewrite));
  return refused.length > 0 ? { refusals: refused, said: "" } : written(gh, ["issue", "edit", ticket, "--body", dedashed(rewrite)]);
}

function prepared(posting: Posting): { refusals: string[]; args: string[]; text: string } {
  const { kind, sessionId, title } = posting;
  const shape = KINDS[kind];
  if (shape === undefined) return { refusals: [`${kind} is not a kind src/post.ts writes: ${Object.keys(KINDS).join(", ")}`], args: [], text: "" };
  if (title === undefined) return { refusals: [`a ${kind} carries no title`], args: [], text: "" };
  const text = dedashed(stampedWithSession(posting.text, sessionId));
  const refused = shape.refuses(text);
  const { withheld } = posting;
  const labels = [...(withheld === undefined ? shape.labels : [...shape.labels.filter((label) => label !== withheld), WAITING]), ...(posting.labels ?? [])];
  const args = ["issue", "create", "--title", dedashed(title), ...labels.flatMap((label) => ["--label", label]), "--body", text];
  return refused.length > 0 ? { refusals: refused, args: [], text } : { refusals: [], args, text };
}

export const postRefusals = (posting: Posting): string[] => prepared(posting).refusals;

const LABEL_MISSING = /(?:could not add label|failed to update \S+): '[^']+' not found/;

export const ALREADY_EXISTS = /already exists/i;

function labelsCreated(args: string[], gh: Gh): string[] {
  const named = new Set(args.filter((_, at) => args[at - 1] === "--label" || args[at - 1] === "--add-label"));
  return LABELS.filter(({ name }) => named.has(name))
    .flatMap(({ name, colour, description }) => written(gh, ["label", "create", name, "--color", colour, "--description", description]).refusals)
    .filter((refusal) => !ALREADY_EXISTS.test(refusal));
}

function createdLabelled(args: string[], gh: Gh): { refusals: string[]; said: string } {
  const created = written(gh, args);
  if (!created.refusals.some((refusal) => LABEL_MISSING.test(refusal))) return created;
  const unmade = labelsCreated(args, gh);
  return unmade.length > 0 ? { refusals: unmade, said: "" } : written(gh, args);
}

export function post(posting: Posting, gh: Gh): { refusals: string[]; said: string } {
  const { refusals, args, text } = prepared(posting);
  if (refusals.length > 0) return { refusals, said: "" };
  const created = createdLabelled(args, gh);
  return created.refusals.length > 0 ? created : linkedToSessions(posting, text, created.said, gh);
}

const BLOCKER_REF = /^(?:([\w.-]+\/[\w.-]+)?#)?(\d+)$/;

const sonnetTrial = (door: DoorKind, poster: Gh): LabelName[] =>
  door.trialled === undefined || poster(["issue", "list", "--state", "all", "--label", SONNET_BUILDERS, "--limit", "1", "--json", "number", "--jq", "length"]).stdout.trim() !== "0" ? [] : [SONNET_BUILDERS];

function postBehind(posting: Posting, refs: string[], door: DoorKind, poster: Gh, paused: boolean): { refusals: string[]; said: string; parked?: boolean } {
  const { starts } = door;
  if (paused && starts === undefined) return { refusals: [`${PAUSED_FLAG} holds only a build, bug or spec, so this ${posting.kind} is not filed`], said: "" };
  if (refs.length > 0 && starts === undefined) return { refusals: [`${BLOCKED_BY} holds only a build, bug or spec, so this ${posting.kind} is not filed`], said: "" };
  let blockers: ReturnType<typeof blockingOf>[];
  try {
    blockers = refs.map((ref) => {
      const [, repo = process.env.GH_REPO || "{owner}/{repo}", number = ""] = BLOCKER_REF.exec(ref) ?? [];
      return blockingOf(repo, Number(number));
    });
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return { refusals: [error.message], said: "" };
  }
  const parked = blockers.some(({ open }) => open);
  const posted = post({ ...posting, withheld: parked ? starts : undefined, labels: [...(posting.labels ?? []), ...(paused ? [PAUSED] : []), ...sonnetTrial(door, poster)] }, poster);
  const [, repo, , number = ""] = FILED_ISSUE.exec(posted.said) ?? [];
  if (posted.refusals.length > 0 || blockers.length === 0) return posted;
  if (repo === undefined) return { refusals: [`${posted.said} names no issue, so it is linked to no blocker`], said: posted.said };
  try {
    for (const blocker of blockers) addBlocker(repo, Number(number), blocker.repo, blocker.number, blocker.id);
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return { refusals: [`${posted.said} was filed, but ${error.message}${parked ? `, so it stays \`${WAITING}\` and unlabelled \`${starts}\`: link it and label it \`${starts}\` by hand` : ""}`], said: posted.said };
  }
  if (!parked || starts === undefined) return posted;
  const started = createdLabelled(["issue", "edit", number, "--add-label", starts], poster);
  return started.refusals.length > 0 ? { refusals: started.refusals.map((refusal) => `${posted.said} was filed \`${WAITING}\` and linked, but ${refusal}, so label it \`${starts}\` by hand`), said: posted.said } : { ...posted, parked };
}

if (import.meta.main) {
  const [kind, title, sessionId] = process.argv.slice(2);
  if (kind === undefined) throw new Error("no kind of posting in the arguments to post");
  if (kind === "--help" || kind === "--usage") {
    console.log((kind === "--help" ? doorHelp() : [DOOR_USAGE]).join("\n"));
    process.exit(0);
  }
  const text = await read(process.stdin);
  if (kind === "add") {
    if (title === undefined) throw new Error("no issue number in the arguments to add");
    const { refusals, said } = added(title, text, gh);
    for (const refusal of refusals) console.error(refusal);
    if (said !== "") console.log(said);
    process.exit(refusals.length > 0 ? 1 : 0);
  }
  const door = DOOR[kind];
  if (door === undefined) throw new Error(`${kind} is not a kind file-issue files`);
  if (process.argv[5] !== NEW) {
    const matches = likelyMatches(title ?? "", gh);
    if (matches === undefined || matches.length > 0) {
      console.error((matches === undefined ? [unlisted] : matchRefusals(matches)).join("\n"));
      process.exit(1);
    }
  }
  const paused = process.argv[6] === PAUSED_FLAG;
  const { refusals, said, parked } = postBehind({ kind: door.files, text, title, sessionId }, process.argv.slice(7), door, gh, paused);
  for (const refusal of refusals) console.error(refusal);
  if (said !== "") console.log(said);
  const line = refusals.length > 0 ? undefined : filedLine(kind, gh, paused ? PAUSED : parked ? WAITING : undefined);
  if (line !== undefined) console.error(line);
  process.exit(refusals.length > 0 ? 1 : 0);
}

export function heardIn(repo: string): boolean {
  const got = gh(["--missing-answers", "api", `repos/${repo}/contents/.github/workflows/${ENROLLED_CALLER}`, "--silent"]);
  if (got.status === 0) return true;
  return MISSING.test(got.stderr) ? false : unread(`whether ${repo} carries a caller file could not be read, ${NOTHING_MARKED}`);
}

export const LABELLED_WAITING = `labelled \`${WAITING}\``;
export const nothingHears = (ticket: string, repo: string) => `@${OWNER} ${repo} carries no caller file, so nothing hears it close: take \`${WAITING}\` off #${ticket} once every one of them closes:`;

export const rebuiltRef = (branch: string) => `refs/rebuilt/${branch}`;

const isAncestor = (older: string, newer: string) => git(["merge-base", "--is-ancestor", older, newer]).status === 0;

export const rebuiltOnMain = (onto: string, built: string) => git(["rev-parse", "--verify", "--quiet", "origin/main"]).status === 0 && isAncestor("origin/main", built) && !isAncestor("origin/main", onto);
