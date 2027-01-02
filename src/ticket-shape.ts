
const NAMED = {
  why: "Why",
  doneWhen: "Done when",
  problem: "Problem Statement",
  solution: "Solution",
  stories: "User Stories",
  decisions: "Implementation Decisions",
  testing: "Testing Decisions",
  outOfScope: "Out of Scope",
  furtherNotes: "Further Notes",
  earlierClosing: "I'll know it works when I can",
  followUps: "Follow-ups",
} as const;
const heading = (name: string): RegExp => new RegExp(`^##[ \\t]+${name.replace("'", "[’']")}[ \\t]*(?=\\r?$)`, "m");
const WHY = heading(NAMED.why);
const DONE_WHEN = heading(NAMED.doneWhen);
const PROBLEM_STATEMENT = heading(NAMED.problem);
const SOLUTION = heading(NAMED.solution);
const USER_STORIES = heading(NAMED.stories);
const IMPLEMENTATION_DECISIONS = heading(NAMED.decisions);
const TESTING_DECISIONS = heading(NAMED.testing);
const OUT_OF_SCOPE = heading(NAMED.outOfScope);
const FURTHER_NOTES = heading(NAMED.furtherNotes);
const FOLLOW_UPS = heading(NAMED.followUps);
const EARLIER_CLOSING = heading(NAMED.earlierClosing);
export const NEXT_HEADING = /^##[ \t]/m;
const ITEM = /^[ \t]*-[ \t]*\[[ xX]\][ \t]*/;
const OWNER_WORDS = /"[^"\n]{4,}"|^>[ \t]*\S/m;
const NUMBERED_ITEM = /^[ \t]*\d+[.)][ \t]/m;
const BULLET = /^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const REPO_NAMED = /^(?:[\w.-]+\/)?[\w.-]+$/;
const OWES_NONE = /^none[ \t]*(?:[.,;:(]|$)/i;
const QUOTE = 80;

export const DONE_SENTENCES = "what is true once it is done";
const MACHINE_RUNS = "each line something the machine can run without Collin, since a line that waits on him stops the work";
export const WHY_SHAPE = [
  `Every filing opens with ## ${NAMED.why}, quoting what set it: Collin's words, a short exchange between him and an agent, a problem an agent found with its evidence, or work a session left unfinished.`,
  "The session and its transcript are linked for you.",
].join(" ");
export const BUILD_SHAPE = [
  `a decision Collin has made. Adds ## ${NAMED.doneWhen}: what we decided to do, said as ${DONE_SENTENCES}, ${MACHINE_RUNS}.`,
  `Its ${NAMED.doneWhen} names only work its own repo does; what another repo shows as proof may stay.`,
  `What another repo must do once the build lands goes under ## ${NAMED.followUps}, one line per repo, as 'owner/repo: what it must do', and whoever lands the build files each one there as a build.`,
  "In an enrolled repo a build starts the moment it is filed, so a question still open makes it an idea or a look-into.",
  "One that needs another issue closed first, in any repo, names each blocker with --blocked-by at filing, so it is filed waiting and builds once every blocker closes; linked after filing, it may already have started.",
].join(" ");
export const BUG_SHAPE = `a fault still standing; its ## ${NAMED.why} quotes the evidence, such as a log line, a failing test or error text. Adds ## ${NAMED.doneWhen}: what working looks like, ${MACHINE_RUNS}. A test red, then green on the same code, is a flake, and that is all the proof it needs: never ask for a rerun or a reproduction. Its fix is the cause its log shows, or, when the log shows none, the test deleted, one guarding stakes (money, data, trust) replaced by a simpler test of the same rule. In an enrolled repo it builds the moment it is filed.`;
export const IDEA_SHAPE = "something Collin floated, kept for him to decide.";
export const LOOK_INTO_SHAPE = "a question Collin wants answered before deciding; a research agent answers it.";
export const OWNER_SHAPE = `a step that needs Collin's own login, money or identity, filed once no tool here can do it, since each one waits on him; never a hand test or a look after deploy. Its ## ${NAMED.why} says what to do, where, and what waits on it.`;
export const SPEC_SHAPE = [
  "a big job Collin asked for: his own words state its point, you write the spec from them, and the machine cuts it into slices and lands it as one. A job too big for one spec is one spec per area.",
  `  ## ${NAMED.problem} quoting the owner, ## ${NAMED.solution}, ## ${NAMED.stories} numbered, ## ${NAMED.decisions} naming no file paths,`,
  `  ## ${NAMED.testing}, ## ${NAMED.outOfScope}, ## ${NAMED.furtherNotes}, and last ## ${NAMED.doneWhen}, as '- [ ]' items: ${DONE_SENTENCES}, ${MACHINE_RUNS}`,
].join("\n");

export function matchEnd(found: RegExpMatchArray): number {
  const [whole] = found;
  if (whole === undefined || found.index === undefined) throw new Error("no whole match or index in a regex match");
  return found.index + whole.length;
}

function section(body: string, heading: RegExp): string {
  const found = heading.exec(body);
  if (found === null) return "";
  const rest = body.slice(matchEnd(found));
  const next = NEXT_HEADING.exec(rest);
  return next === null ? rest : rest.slice(0, next.index);
}

function itemsUnder(body: string, heading: RegExp): string[] {
  const items: string[] = [];
  for (const line of section(body, heading).split("\n")) {
    if (ITEM.test(line)) items.push(line.replace(ITEM, "").trim());
    else if (items.length > 0 && line.trim() !== "") items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

export interface FollowUpLine {
  repos: string[];
  asks: string;
}

function followUpLine(line: string): FollowUpLine {
  const [, head = "", rest = ""] = /^([^:]*):([\s\S]*)$/.exec(line) ?? [];
  const repos = head
    .replaceAll(/[*`]/g, "")
    .split(/,\s*(?:and\s+)?|\s+and\s+/)
    .map((name) => name.trim());
  return repos.every((name) => REPO_NAMED.test(name)) ? { repos, asks: rest.replace(/^\*\*/, "").trim() } : { repos: [], asks: line };
}

export function followUpLines(body: string): FollowUpLine[] {
  const lines: string[] = [];
  for (const line of section(body.replaceAll(/\r\n?/g, "\n"), FOLLOW_UPS).split("\n")) {
    if (line.trim() === "") continue;
    if (BULLET.test(line) || lines.length === 0) lines.push(line.replace(BULLET, "").trim());
    else lines[lines.length - 1] += `\n${line.trim()}`;
  }
  return lines.map(followUpLine).filter(({ asks }) => !OWES_NONE.test(asks));
}

export const why = (body: string): string => section(body.replaceAll(/\r\n?/g, "\n"), WHY).trim();

export const doneWhen = (body: string): string => section(body.replaceAll(/\r\n?/g, "\n"), DONE_WHEN).trim();

const blankLinesTrimmed = (text: string): string => text.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");

export const filedOutOfScope = (body: string): string => blankLinesTrimmed(section(body, OUT_OF_SCOPE));

const whyChanged = (read: string, written: string): string[] => (why(written) === why(read) ? [] : ["the rewrite changes '## Why', the owner's words, which stay byte-identical"]);

export function rewriteRefusals(read: string, written: string): string[] {
  const changed = whyChanged(read, written);
  return changed.length > 0 ? changed : ticketRefusals(written);
}

export function quoted(text: string): string {
  return text.length > QUOTE ? `${text.slice(0, QUOTE - 1)}…` : text;
}

export function noteRefusals(body: string): string[] {
  const text = body.replaceAll(/\r\n?/g, "\n");
  const refusals: string[] = [];
  if (!WHY.test(text)) refusals.push("the body carries no '## Why', so nothing says why this was worth keeping");
  else if (section(text, WHY).trim() === "") refusals.push("'## Why' says nothing, so nothing says why this was worth keeping");
  return refusals;
}

interface WhyAsked {
  missing: string;
  unquoted: string;
}

const OWNER_ASKED: WhyAsked = {
  missing: "the body carries no '## Why', so nothing says what set this",
  unquoted: '\'## Why\' quotes nothing that set this: it carries no "..." quote and no > quoted line',
};

const EVIDENCE_ASKED: WhyAsked = {
  missing: "the body carries no '## Why', so nothing shows the fault",
  unquoted: '\'## Why\' quotes no evidence: it carries no "..." quote and no > quoted line from a log, a test or a Signal',
};

export const ticketRefusals = (body: string): string[] => builtRefusals(body, OWNER_ASKED);

export const bugRefusals = (body: string): string[] => builtRefusals(body, EVIDENCE_ASKED);

function builtRefusals(body: string, why: WhyAsked): string[] {
  const text = body.replaceAll(/\r\n?/g, "\n");
  const refusals: string[] = [];
  if (!WHY.test(text)) refusals.push(why.missing);
  else if (!OWNER_WORDS.test(section(text, WHY))) refusals.push(why.unquoted);
  if (!DONE_WHEN.test(text)) refusals.push("the body carries no '## Done when', so nothing says what done looks like");
  else if (section(text, DONE_WHEN).trim() === "") refusals.push("'## Done when' says nothing, so nothing says what done looks like");
  return refusals;
}

export const SPEC_CAP = 64 * 1024;

export function closingLines(body: string): string[] {
  const text = body.replaceAll(/\r\n?/g, "\n");
  return [...itemsUnder(text, DONE_WHEN), ...itemsUnder(text, EARLIER_CLOSING)];
}

export const specProblem = (body: string) => section(body.replaceAll(/\r\n?/g, "\n"), PROBLEM_STATEMENT);

export function specRefusals(body: string): string[] {
  const text = body.replaceAll(/\r\n?/g, "\n");
  const refusals: string[] = [];
  if (!PROBLEM_STATEMENT.test(text)) refusals.push("the body carries no '## Problem Statement', so nothing says what the owner asked for");
  else if (!OWNER_WORDS.test(section(text, PROBLEM_STATEMENT))) refusals.push('\'## Problem Statement\' quotes no owner words: it carries no "..." quote and no > quoted line');
  if (!SOLUTION.test(text)) refusals.push("the body carries no '## Solution'");
  else if (section(text, SOLUTION).trim() === "") refusals.push("'## Solution' says nothing");
  if (!USER_STORIES.test(text)) refusals.push("the body carries no '## User Stories'");
  else if (!NUMBERED_ITEM.test(section(text, USER_STORIES))) refusals.push("'## User Stories' carries no numbered item");
  if (!IMPLEMENTATION_DECISIONS.test(text)) refusals.push("the body carries no '## Implementation Decisions'");
  if (!TESTING_DECISIONS.test(text)) refusals.push("the body carries no '## Testing Decisions'");
  else if (section(text, TESTING_DECISIONS).trim() === "") refusals.push("'## Testing Decisions' says nothing");
  if (!OUT_OF_SCOPE.test(text)) refusals.push("the body carries no '## Out of Scope'");
  else if (section(text, OUT_OF_SCOPE).trim() === "") refusals.push("'## Out of Scope' says nothing");
  if (!FURTHER_NOTES.test(text)) refusals.push("the body carries no '## Further Notes'");
  if (!DONE_WHEN.test(text)) {
    refusals.push("the body carries no '## Done when'");
  } else {
    const found = DONE_WHEN.exec(text);
    const after = found === null ? "" : text.slice(matchEnd(found));
    if (NEXT_HEADING.test(after)) refusals.push("a heading follows '## Done when', which must be last");
    if (itemsUnder(text, DONE_WHEN).length === 0) refusals.push("'## Done when' carries no '- [ ]' item, so nothing says what done looks like");
  }
  const bytes = Buffer.byteLength(text);
  if (bytes > SPEC_CAP) refusals.push(`the body is ${bytes} bytes, over the spec cap of ${SPEC_CAP}: cut at least ${bytes - SPEC_CAP} bytes`);
  return refusals;
}
