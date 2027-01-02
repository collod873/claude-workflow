import { commentOnTicket, commentsRead, followUpBody, gh, ghAs, opened, type Opened, post, readOrStop, unread } from "./post.ts";
import { type FollowUpLine, followUpLines, quoted } from "./ticket-shape.ts";

const UNLANDED = new Set(["not_planned", "duplicate"]);
const ISSUE_REF = /(?:([\w.-]+\/)?([\w.-]+))?(?:\/issues\/|#)(\d+)/g;
const NO_BUILD_IN = /\bno build in\s+([^:\n]+):/gi;
const NAMES_NO_REPO = "it names no repo before its colon";

interface Owed {
  repo: string;
  asks: string;
}

interface Outcome extends Owed {
  url: string;
  refusals: string[];
}

interface Ticket {
  repo: string;
  number: string;
  written: string;
}

const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
const fullName = (repo: string, home: string) => (repo.includes("/") ? repo : `${home.split("/")[0] ?? ""}/${repo}`);

const oneLine = (asks: string) => asks.split("\n").map((line) => line.replace(/^[-*+][ \t]+/, "")).join(" ");

function linkedIn(said: string, repo: string, ticket: Ticket): string[] {
  const refs = [...said.matchAll(ISSUE_REF)].map(([, owner = "", name, number = ""]) => ({ repo: name === undefined ? ticket.repo : fullName(`${owner}${name}`, ticket.repo), number }));
  const there = refs.filter((ref) => same(ref.repo, repo) && !(same(repo, ticket.repo) && ref.number === ticket.number));
  return [...new Set(there.map(({ number }) => number))];
}

const couldHoldTheWork = (issue: Opened | "missing", ticket: Ticket) =>
  issue !== "missing" && issue.pull_request === undefined && (issue.state === "open" || (issue.created_at ?? "") >= ticket.written);

const waivedIn = (said: string, repo: string, ticket: Ticket) =>
  [...said.matchAll(NO_BUILD_IN)].some(([, named = ""]) => named.split(/,|\s+and\s+/).some((name) => same(fullName(name.replaceAll(/[`*\s]/g, ""), ticket.repo), repo)));

function unfiled(lines: FollowUpLine[], said: string, ticket: Ticket): Owed[] {
  const owed = lines.flatMap(({ repos, asks }) => repos.map((repo) => ({ repo: fullName(repo, ticket.repo), asks })));
  const repos = [...new Map(owed.map(({ repo }) => [repo.toLowerCase(), repo])).values()];
  return repos.flatMap((repo) => {
    const there = owed.filter((one) => same(one.repo, repo));
    if (waivedIn(said, repo, ticket)) return [];
    const builds = linkedIn(said, repo, ticket).filter((number) => couldHoldTheWork(opened(number, `${repo}#${number} could not be read, so no follow-up is filed`, gh, repo), ticket));
    return builds.length >= there.length ? [] : there;
  });
}

function fileOne({ repo, asks }: Owed, ticket: Ticket): Outcome {
  const flat = oneLine(asks);
  const title = quoted(flat.replaceAll(/[`*]/g, "").replace(/\.$/, ""));
  const why = [`https://github.com/${ticket.repo}/issues/${ticket.number} lists this under its Follow-ups for this repo, and it landed with no build filed here:`, "", ...asks.split("\n").map((line) => `> ${line}`)];
  const text = followUpBody(why, [flat, "Where main here already does that, or another issue here holds it, this closes with a comment naming which"]);
  const { refusals, said } = post({ kind: "ticket", title: `${title.slice(0, 1).toUpperCase()}${title.slice(1)}`, text }, ghAs({ ...process.env, GH_REPO: repo }));
  return { repo, asks, url: said, refusals };
}

function fileUnfiled(stage: string, number: string, home: string): number {
  const read = opened(number, `the follow-ups of #${number} could not be read, so none is checked`, gh);
  if (read === "missing") return unread(`#${number} could not be found, so its follow-ups are not checked`);
  const lines = followUpLines(read.body ?? "");
  if (UNLANDED.has(read.state_reason ?? "") || lines.length === 0) return 0;
  const ticket = { repo: home, number, written: read.created_at ?? "" };
  const said = commentsRead(number, `the comments of #${number} could not be read, so no follow-up is filed`, gh).join("\n");
  const outcomes = unfiled(lines, said, ticket).map((owed) => fileOne(owed, ticket));
  const filed = outcomes.filter(({ refusals }) => refusals.length === 0).map(({ url, asks }) => `- ${url}: ${oneLine(asks)}`);
  const dropped = [
    ...outcomes.filter(({ refusals }) => refusals.length > 0).map(({ repo, asks, refusals }) => `- ${repo}: ${oneLine(asks)} (${refusals.join("; ")})`),
    ...lines.filter(({ repos }) => repos.length === 0).map(({ asks }) => `- ${oneLine(asks)} (${NAMES_NO_REPO})`),
  ];
  if (filed.length + dropped.length === 0) return 0;
  const note = [
    ...(filed.length > 0 ? ["This landed with follow-ups nobody had filed, so they are filed now:", filed.join("\n")] : []),
    ...(dropped.length > 0 ? ["These follow-ups could not be filed, so file each by hand:", dropped.join("\n")] : []),
  ].join("\n\n");
  const { refusals } = commentOnTicket(number, note, gh);
  if (dropped.length === 0) console.log(`${stage}: filed ${String(filed.length)} follow-ups #${number} landed without`);
  for (const refusal of refusals) console.error(`${stage}: the follow-ups of #${number} are not linked on it: ${refusal}`);
  if (dropped.length > 0) console.error(`${stage}: ${String(dropped.length)} follow-ups of #${number} could not be filed, each named on it with why`);
  return dropped.length + refusals.length > 0 ? 1 : 0;
}

export const unfiledFiled = (stage: string, number: string, home: string) => readOrStop(stage, () => fileUnfiled(stage, number, home));

if (import.meta.main) {
  const [issue] = process.argv.slice(2);
  const { GH_REPO: home } = process.env;
  if (issue === undefined || home === undefined) throw new Error("no issue number in the arguments, or no GH_REPO");
  process.exit(await unfiledFiled("session-build", issue, home));
}
