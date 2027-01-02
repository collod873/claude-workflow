import { fromOf } from "./post.ts";
import { describe, expect, it } from "vitest";
import { BUILDER_SESSION, fixing } from "./builder.part.ts";
import { createdIssues, schemaIn } from "./scenarios.ts";

const FIXES = "printf 'export const shaped = 2;\\n' >src/ticket-shape.ts\n";
const FIX = { fault: "The trial balance's as-of cutoff falls at UTC midnight, 8pm Eastern.", title: "Cut the trial balance off at the business's midnight", done: ["The trial balance at 9pm on Oct 31 counts a payment posted at 8:30pm."] };
const NEEDS_NOTHING = { risk: "A webhook later than ten minutes could charge twice.", ends: "nothing", why: "Stripe drops the second charge on the same idempotency key." };
const FIXED_HERE = { risk: "Reissue threw away a half-filled raise form.", ends: "fixed", why: "It now keeps the form until the raise is sent." };

describe("every risk the ticket's reviewer names ends somewhere: fixed here, a ticket, or needing nothing, where 24 of 43 risks named since #1491 sat only in a merged PR's comment, as Lumaria#1332's double charge did, and the owner hears only his steps, where spec #1439's review sent him twelve calls the reviewer could make", () => {
  const routed = (extra: Parameters<typeof fixing>[0] = {}) => fixing({ claude: FIXES, review: { outcome: "approve", reason: "it builds the Why", fixes: [FIX], risks: [NEEDS_NOTHING, FIXED_HERE] }, ...extra });

  it("takes no answer that leaves out where its risks end, offers no end with the owner, and tells the reviewer each fault it finds is its to fix here", () => {
    const scenario = routed();

    expect(scenario.run().status).toBe(0);
    const schema = schemaIn(scenario.hired()[1] ?? []);
    expect(schema.required).toContain("risks");
    expect(schema.properties.risks?.items?.required).toEqual(expect.arrayContaining(["risk", "ends", "why"]));
    expect(schema.properties.risks?.items?.properties.ends?.enum).toEqual(["fixed", "nothing"]);
    const review = scenario.handed()[1] ?? "";
    expect(review).toContain("each fault you find is yours to fix on this branch, kept small");
    expect(review).toContain("The owner hears from your review through `steps` alone.");
    expect(review).toContain("Your review is done once each fault, cost or risk you saw sits in `fixes` or `risks`");
  });

  it("files each fix as a ticket naming the reviewed ticket, posts each risk with where it ends beside the reason, and still lands and closes", () => {
    const scenario = routed();

    expect(scenario.run().status).toBe(0);
    const [ticket, ...more] = createdIssues(scenario.calls());
    expect(ticket?.title).toBe(FIX.title);
    expect(ticket?.labels).toEqual(["ticket"]);
    expect(fromOf(ticket?.body ?? "")).toMatchObject({ number: "811", kind: "review" });
    expect(ticket?.body).toContain(`> ${FIX.fault}`);
    expect(ticket?.body).toContain(`## Done when\n\n- ${FIX.done[0]}`);
    expect(more).toEqual([]);
    const [approved = ""] = scenario.approved();
    expect(approved).toMatch(/^it builds the Why\n\n/);
    expect(approved).toContain(`- filed as the ticket "${FIX.title}" once it lands: ${FIX.fault}`);
    expect(approved).toContain(`- needs nothing: ${NEEDS_NOTHING.risk} ${NEEDS_NOTHING.why}`);
    expect(approved).toContain(`- fixed here: ${FIXED_HERE.risk} ${FIXED_HERE.why}`);
  });

  it("posts the reason alone when the reviewer saw no risk", () => {
    const scenario = fixing({ claude: FIXES });

    expect(scenario.run().status).toBe(0);
    expect(scenario.approved()).toEqual(["it builds the Why"]);
    expect(createdIssues(scenario.calls())).toEqual([]);
  });

  it("files each fix as a sub-issue of the reviewed ticket, and keeps its from line", () => {
    const scenario = routed();

    expect(scenario.run().status).toBe(0);
    expect(scenario.calls()).toContainEqual(["api", "--method", "POST", "repos/collod873/claude-workflow/issues/811/sub_issues", "-F", "sub_issue_id=4242"]);
    expect(fromOf(createdIssues(scenario.calls())[0]?.body ?? "")).toMatchObject({ number: "811", kind: "review" });
  });

  it("still lands and closes when a filing is refused, and comments the refusal on the ticket", () => {
    const scenario = routed({ unreadable: '*"issue create"*"--label ticket"*' });

    const result = scenario.run();

    expect(result.status, result.stderr).toBe(0);
    const comment = scenario.ticketComments().find((said) => said?.includes(FIX.title));
    expect(comment).toContain("could not be filed");
    expect(comment).toContain("Bad credentials");
  });
});

describe("the builder's closing note reaches its reviewer, where about 20 of 35 builders' notes held a gap, a wait or an owner step that went nowhere", () => {
  it("hands every `code` answer's reason to the reviewer, to route as its own", () => {
    const scenario = fixing({ claude: FIXES, answer: { outcome: "code", reason: "One gap remains outside this ticket: typing a unit drops the map." } });

    expect(scenario.run().status).toBe(0);
    const review = scenario.handed()[1] ?? "";
    expect(review).toContain("## What its builder said");
    expect(review).toContain("One gap remains outside this ticket: typing a unit drops the map.");
    expect(scenario.handed()[0]).toContain("a `code` answer's goes to its reviewer");
  });
});

describe("after bin/land refuses, the PR's approve comment still carries the whole review, where 14 multi-round runs posted only the rebase story", () => {
  const LAND_REFUSES_ONCE = "[ -f ../land-refused ] || { touch ../land-refused; printf 'land: HEAD does not rebase cleanly onto origin/main\\n' >&2; exit 1; }\n";
  const ANSWERS_THE_REBASE = "  [ -f ../reviewed ] && sed -i 's/it builds the Why/the rebase conflict is fixed/' ../review.jsonl; touch ../reviewed\n  printf 'export const shaped = %s;\\n' \"$CALL\" >src/ticket-shape.ts\n";

  it("posts the review's first reason, then what each later answer changed for bin/land", () => {
    const scenario = fixing({ claude: FIXES, reviewer: ANSWERS_THE_REBASE, land: LAND_REFUSES_ONCE });

    expect(scenario.run().status).toBe(0);
    expect(scenario.approved()).toEqual(["it builds the Why", "it builds the Why\n\nAfter `bin/land` refused it: the rebase conflict is fixed"]);
  });

  it("files every fix the landed comment promises, four across two rounds though one answer holds at most three, where #1712's fourth was promised and dropped", () => {
    const named = (letter: string) => ({ ...FIX, title: `${FIX.title} ${letter}` });
    const round = (fixes: object[], reason: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: BUILDER_SESSION, structured_output: { outcome: "approve", reason, fixes, risks: [] } });
    const fourth = `  [ -f ../reviewed ] && cat >../review.jsonl <<'ROUND'\n${round([named("D")], "the rebase conflict is fixed")}\nROUND\n  touch ../reviewed\n  printf 'export const shaped = %s;\\n' "$CALL" >src/ticket-shape.ts\n`;
    const scenario = fixing({ claude: FIXES, review: { outcome: "approve", reason: "it builds the Why", fixes: ["A", "B", "C"].map(named), risks: [] }, reviewer: fourth, land: LAND_REFUSES_ONCE });

    expect(scenario.run().status).toBe(0);
    const titles = ["A", "B", "C", "D"].map((letter) => named(letter).title);
    expect(createdIssues(scenario.calls()).map(({ title }) => title)).toEqual(titles);
    const promised = [...(scenario.approved().at(-1) ?? "").matchAll(/filed as the ticket "([^"]+)"/g)].map(([, title]) => title);
    expect(promised).toEqual(titles);
  });
});

describe("a ticket the stages land files its ## Follow-ups in the repos they name, where claude-workflow#1873 landed and dropped two (#1888)", () => {
  const OWES = "## Why\n\n> x\n\n## Done when\n\n- It is shaped.\n\n## Follow-ups\n\n- `collod873/workout-tracker` and `collod873/Mezzanine`: call the shared screenshots step.\n";

  it("files one in each repo and links both on the ticket, once it has landed", () => {
    const scenario = fixing({ claude: FIXES, body: OWES });

    const result = scenario.run();

    expect(result.status, result.stderr).toBe(0);
    expect(scenario.landed()).toHaveLength(1);
    expect(createdIssues(scenario.calls()).map(({ title }) => title)).toEqual(["Call the shared screenshots step", "Call the shared screenshots step"]);
    expect(scenario.ticketComments().at(-1)).toMatch(/issues\/901: call the shared[\s\S]*issues\/902: call the shared/);
  });

  it("files none when it does not land", () => {
    const scenario = fixing({ claude: FIXES, body: OWES, review: { outcome: "stuck", reason: "the machine stops here" } });

    scenario.run();

    expect(scenario.landed()).toEqual([]);
    expect(createdIssues(scenario.calls())).toEqual([]);
  });
});
