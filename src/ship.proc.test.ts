import { describe, expect, it } from "vitest";
import { FULL_CHECK_PASSED, RED_TEST_LINE, failedCheckLog, servingProduction, shipping } from "./ship.part.ts";
import { key } from "./scenarios.ts";
import { bugRefusals } from "./ticket-shape.ts";

async function shippingApp() {
  const app = shipping();
  const production = await servingProduction(app.live);
  const ship = (...args: string[]) => app.runAsync(args, { SHIP_HEALTH_URL: production.healthUrl });
  const shipOnSchedule = () => app.runAsync(["--daily"], { SHIP_HEALTH_URL: production.healthUrl, GITHUB_EVENT_NAME: "schedule" });
  const shipWithoutWaiting = (...args: string[]) => app.runAsync(args, { SHIP_HEALTH_URL: production.healthUrl, SHIP_CHECK_DEADLINE_SECONDS: "0" });
  return { ...app, production, ship, shipWithoutWaiting, shipOnSchedule };
}

describe("bin/ship moves production by pushing a commit that passed the full check to the release branch, and holds when the check is red", () => {
  it("ships the newest green commit and waits for that commit's deploy", async () => {
    const { land, ship, release, waitedOn } = await shippingApp();
    land("older", FULL_CHECK_PASSED);
    const newest = land("newest", FULL_CHECK_PASSED);

    const shipped = await ship();

    expect(shipped.status, shipped.stderr).toBe(0);
    expect(release()).toBe(newest);
    expect(waitedOn()).toBe(newest);
    expect(shipped.stdout).toContain("older");
  });

  it("gives a tip with no full check of its own one, and ships when it passes", async () => {
    const { land, ship, release, fullCheckWillBe, dispatched } = await shippingApp();
    land("older", FULL_CHECK_PASSED);
    const tip = land("tip", null);
    fullCheckWillBe(tip, "success");

    expect((await ship()).status).toBe(0);
    expect(release()).toBe(tip);
    expect(dispatched()).toEqual([tip]);
  });

  it("ships a tip that already has a passing full check without another", async () => {
    const { land, ship, dispatched } = await shippingApp();
    land("tip", FULL_CHECK_PASSED);

    expect((await ship()).status).toBe(0);
    expect(dispatched()).toEqual([]);
  });

  it("holds the ship and files a bug naming the failing tests and the merges since production when the full check on the tip is red", async () => {
    const { land, ship, release, live, issues, waitedOn } = await shippingApp();
    land("older", FULL_CHECK_PASSED);
    const tip = land("tip", null);

    const held = await ship("--daily");

    expect(held.status).toBe(1);
    expect(release()).toBe(live);
    expect(waitedOn()).toBeUndefined();
    const created = issues().find(([command]) => command === "create")?.join(" ");
    expect(created).toContain(`Ship held: the full check is red on ${tip.slice(0, 7)}`);
    expect(created).toContain(RED_TEST_LINE);
    expect(created).toContain("older");
    expect(created).toContain("tip");
  });

  it("names a red build step that ran no tests, with its last lines, and never says its log names none", async () => {
    const { land, ship, issues, fullCheckLogIs } = await shippingApp();
    land("tip", null);
    const routes = Array.from({ length: 60 }, (_, at) => `├ ƒ /route-${at}`);
    fullCheckLogIs(failedCheckLog({ step: "build", lines: [...routes, "Type error: Property 'total' does not exist on type 'Invoice'.", "[ELIFECYCLE] Command failed with exit code 1."] }));

    expect((await ship("--daily")).status).toBe(1);

    const created = issues().find(([command]) => command === "create")?.join(" ") ?? "";
    expect(created).toContain("--- build red after 12.5s: pnpm run build");
    expect(created).toContain("Type error: Property 'total' does not exist on type 'Invoice'.");
    expect(created).toContain("/route-59");
    expect(created).not.toContain("/route-0\n");
    expect(created).not.toContain("names none");
    expect(created).not.toContain("Failing tests");
  });

  it("names a red test step with its last lines and lists its failing tests", async () => {
    const { land, ship, issues } = await shippingApp();
    land("tip", null);

    expect((await ship("--daily")).status).toBe(1);

    const created = issues().find(([command]) => command === "create")?.join(" ") ?? "";
    expect(created).toContain("--- integration red after 12.5s: pnpm run integration");
    expect(created).toContain(`Failing tests:\n${RED_TEST_LINE}`);
    expect(created).toContain("[ELIFECYCLE] Command failed with exit code 1.");
  });

  it("names both red steps of one check, each followed by its own last lines", async () => {
    const { land, ship, issues, fullCheckLogIs } = await shippingApp();
    land("tip", null);
    fullCheckLogIs(failedCheckLog(
      { step: "vulns", lines: ["next  <15.5.7  high  Server Actions DoS  GHSA-7m27-7ghc-44w9"] },
      { step: "lint", lines: ["src/app/page.tsx:12:5  error  'unused' is defined but never used"] },
    ));

    expect((await ship("--daily")).status).toBe(1);

    const created = issues().find(([command]) => command === "create")?.join(" ") ?? "";
    const vulns = created.indexOf("--- vulns red");
    const lint = created.indexOf("--- lint red");
    expect(created).toContain("Red steps: vulns, lint");
    expect(created.indexOf("GHSA-7m27-7ghc-44w9")).toBeGreaterThan(vulns);
    expect(created.indexOf("GHSA-7m27-7ghc-44w9")).toBeLessThan(lint);
    expect(created.indexOf("'unused' is defined but never used")).toBeGreaterThan(lint);
  });

  it("keeps an issue naming ten red steps of long lines under GitHub's 65,536-character body limit", async () => {
    const { land, ship, issues, fullCheckLogIs } = await shippingApp();
    land("tip", null);
    const steps = Array.from({ length: 10 }, (_, at) => ({ step: `step${at}`, lines: Array.from({ length: 40 }, () => "x".repeat(300)) }));
    fullCheckLogIs(failedCheckLog(...steps));

    expect((await ship("--daily")).status).toBe(1);

    const created = issues().find(([command]) => command === "create") ?? [];
    expect(created.at(-2)).toBe("--body");
    expect(created.at(-1)).toContain("--- step9 red");
    expect(created.at(-1)?.length).toBeLessThan(65_536);
  });

  it("comments on the open held-ship issue whatever commit it named, so one hold stays one issue until production moves", async () => {
    const { land, ship, issues, openIssues } = await shippingApp();
    land("tip", null);
    openIssues({ number: 2501, title: "Ship held: the full check is red on a80ab4a" });

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().some(([command]) => command === "create" || command === "close")).toBe(false);
    const comment = issues().find(([command]) => command === "comment");
    expect(comment).toContain("2501");
    expect(comment?.join(" ")).toContain(RED_TEST_LINE);
  });

  it("quotes a build error and its cause stack that sit above a long tail of warnings, so the failing file and line reach the issue", async () => {
    const { land, ship, issues, fullCheckLogIs } = await shippingApp();
    land("tip", null);
    const cause = [
      "Error: Failed to collect page data for /accounting/tips/csv",
      "    at ignore-listed frames {",
      "  [cause]: TypeError: The \"path\" argument must be of type string. Received undefined",
      "      at join (node:path:1268:7)",
      "      at payslipFolder (src/features/accounting/server/separation.ts:35:10)",
      "}",
    ];
    const warnings = Array.from({ length: 80 }, (_, at) => `    ./src/features/settings/server/warned-${at}.ts`);
    fullCheckLogIs(failedCheckLog({ step: "build", lines: ["... 2040 lines cut", ...cause, "... 1900 lines cut", ...warnings, "> Build error occurred", "Error: Failed to collect page data for /accounting/tips/csv", "    at ignore-listed frames {", "  type: 'Error'", "}", "[ELIFECYCLE] Command failed with exit code 1."] }));

    expect((await ship("--daily")).status).toBe(1);

    const created = issues().find(([command]) => command === "create")?.join(" ") ?? "";
    expect(created).toContain('[cause]: TypeError: The "path" argument must be of type string. Received undefined');
    expect(created).toContain("src/features/accounting/server/separation.ts:35:10");
    expect(created).toContain("[ELIFECYCLE] Command failed with exit code 1.");
    expect(created).toContain("warned-79.ts");
  });

  it("refuses when the full check is red, and production stays put", async () => {
    const { land, ship, release, live, waitedOn } = await shippingApp();
    land("red", null);

    const shipped = await ship();

    expect(shipped.status).toBe(1);
    expect(release()).toBe(live);
    expect(waitedOn()).toBeUndefined();
  });

  it("says so and moves nothing when production already runs main", async () => {
    const { ship, release, live, waitedOn } = await shippingApp();

    const shipped = await ship();

    expect(shipped.status).toBe(0);
    expect(shipped.stdout).toContain("Nothing to ship");
    expect(release()).toBe(live);
    expect(waitedOn()).toBeUndefined();
  });
});

describe("bin/ship --daily waits for production's /api/health to report the release commit, and files an issue when it never does", () => {
  it("passes once production reports the shipped build", async () => {
    const { land, ship, release, production, issues } = await shippingApp();
    const green = land("green", FULL_CHECK_PASSED);
    production.build = green;

    const shipped = await ship("--daily");

    expect(shipped.status).toBe(0);
    expect(release()).toBe(green);
    expect(issues().some(([command]) => command === "create")).toBe(false);
  });

  it("fails and files an issue when production never reports the shipped build", async () => {
    const { land, ship, release, live, issues } = await shippingApp();
    const green = land("green", FULL_CHECK_PASSED);

    const shipped = await ship("--daily");

    expect(shipped.status).toBe(1);
    expect(release()).toBe(green);
    const created = issues().find(([command]) => command === "create");
    expect(created).toContain(`Ship held: production never served ${green.slice(0, 7)}`);
    expect(created?.join(" ")).toContain(live.slice(0, 7));
  });

  it("still fails with nothing to ship when production is behind release", async () => {
    const { land, ship, live, production, issues } = await shippingApp();
    const green = land("green", FULL_CHECK_PASSED);
    production.build = green;
    expect((await ship("--daily")).status).toBe(0);
    production.build = live;

    const stale = await ship("--daily");

    expect(stale.status).toBe(1);
    expect(issues().find(([command]) => command === "create")).toContain(`Ship held: production never served ${green.slice(0, 7)}`);
  });

  it("comments a failed deploy on the open held-ship issue, since the session fixing that one is still at it", async () => {
    const { land, ship, issues, openIssues } = await shippingApp();
    land("green", FULL_CHECK_PASSED);
    openIssues({ number: 2495, title: "Ship held: the full check is red on a80ab4a" });

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().some(([command]) => command === "create")).toBe(false);
    expect(issues().find(([command]) => command === "comment")).toContain("2495");
  });
});

describe("bin/ship --daily hands a held ship to a builder and closes it only once production serves main", () => {
  it("names the issue it filed as one to build, in a bug's shape", async () => {
    const { land, ship, issues, toBuild } = await shippingApp();
    land("tip", null);

    expect((await ship("--daily")).status).toBe(1);

    expect(toBuild()).toEqual(["4000"]);
    expect(bugRefusals(issues().find(([command]) => command === "create")?.at(-1) ?? "")).toEqual([]);
  });

  it("names an open held-ship issue a hand ship left behind as one to build", async () => {
    const { land, ship, openIssues, toBuild } = await shippingApp();
    land("tip", null);
    openIssues({ number: 2501, title: "Ship held: the full check is red on a80ab4a" });

    expect((await ship("--daily")).status).toBe(1);
    expect(toBuild()).toEqual(["2501"]);
  });

  it.each([
    { hours: 1, labels: [{ name: "ticket" }], called: false },
    { hours: 4, labels: [{ name: "ticket" }], called: true },
    { hours: 30, labels: [], called: false },
  ])("calls the owner only once a hold has outlasted the session that took it: $hours hours old, labelled $labels", async ({ hours, labels, called }) => {
    const { land, ship, issues, openIssues } = await shippingApp();
    land("tip", null);
    openIssues({ number: 2501, title: "Ship held: the full check is red on a80ab4a", labels, createdAt: new Date(Date.now() - hours * 3_600_000).toISOString() });

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().find(([command]) => command === "comment")?.at(-1)?.includes("@collod873")).toBe(called);
  });

  it("hands nothing over for a ship started by hand, whose session is there to fix it", async () => {
    const { land, ship, issues, toBuild } = await shippingApp();
    land("tip", null);

    expect((await ship()).status).toBe(1);
    expect(issues().some(([command]) => command === "create")).toBe(true);
    expect(toBuild()).toEqual([]);
  });

  it.each([["--daily"], []])("closes every open held-ship issue once production serves main, run with %j", async (...args: string[]) => {
    const { land, ship, production, issues, openIssues } = await shippingApp();
    production.build = land("green", FULL_CHECK_PASSED);
    openIssues({ number: 3440, title: "Ship held: the full check is red on c54ef89" }, { number: 3441, title: "Something else" });

    expect((await ship(...args)).status).toBe(0);
    expect(issues().filter(([command]) => command === "close").map(([, number]) => number)).toEqual(["3440"]);
  });

  it("leaves a held-ship issue open while production sits on a rollback", async () => {
    const { land, ship, live, issues, openIssues } = await shippingApp();
    land("bad", FULL_CHECK_PASSED);
    expect((await ship()).status).toBe(0);
    openIssues({ number: 3440, title: "Ship held: the full check is red on c54ef89" });

    expect((await ship("--to", live)).status).toBe(0);
    expect((await ship("--daily")).status).toBe(0);
    expect(issues().some(([command]) => command === "close")).toBe(false);
  });

  it("leaves a held-ship issue open when production never serves the commit it moved to", async () => {
    const { land, ship, issues, openIssues } = await shippingApp();
    land("green", FULL_CHECK_PASSED);
    openIssues({ number: 3440, title: "Ship held: the full check is red on c54ef89" });

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().some(([command]) => command === "close")).toBe(false);
  });
});

describe("bin/ship --daily gives a red full check one more try, so a flaky test holds no production", () => {
  it("ships when the second try passes, and files what went red the first time as a bug to build", async () => {
    const { land, ship, production, release, dispatched, issues, toBuild, nextFullChecksWillBe } = await shippingApp();
    const tip = land("tip", null);
    nextFullChecksWillBe(tip, "failure", "success");
    production.build = tip;

    const shipped = await ship("--daily");

    expect(shipped.status, shipped.stderr).toBe(0);
    expect(release()).toBe(tip);
    expect(dispatched()).toEqual([tip, tip]);
    const created = issues().find(([command]) => command === "create");
    expect(created).toContain("Flaky in the ship's full check: integration");
    expect(created?.at(-1)).toContain(RED_TEST_LINE);
    expect(bugRefusals(created?.at(-1) ?? "")).toEqual([]);
    expect(toBuild()).toEqual(["4000"]);
  });

  it("holds after a second red, having tried twice and no more", async () => {
    const { land, ship, release, live, dispatched } = await shippingApp();
    const tip = land("tip", null);

    expect((await ship("--daily")).status).toBe(1);
    expect(release()).toBe(live);
    expect(dispatched()).toEqual([tip, tip]);
  });

  it("holds for the first red when the second try is cancelled, since that proved nothing", async () => {
    const { land, ship, issues, nextFullChecksWillBe } = await shippingApp();
    const tip = land("tip", null);
    nextFullChecksWillBe(tip, "failure", "cancelled");

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().find(([command]) => command === "create")?.join(" ")).toContain(`Ship held: the full check is red on ${tip.slice(0, 7)}`);
  });

  it("tries a hand ship once, since someone is there to read the red", async () => {
    const { land, ship, dispatched } = await shippingApp();
    const tip = land("tip", null);

    expect((await ship()).status).toBe(1);
    expect(dispatched()).toEqual([tip]);
  });
});

describe("bin/ship rolls production back with --to and leaves it there until someone ships forward by hand", () => {
  it("leaves a rollback alone in the daily run until a hand ship goes forward", async () => {
    const { land, ship, release, live, production } = await shippingApp();
    land("bad", FULL_CHECK_PASSED);
    expect((await ship()).status).toBe(0);
    expect((await ship("--to", live)).status).toBe(0);

    const held = await ship("--daily");
    expect(held.status).toBe(0);
    expect(held.stdout).toContain("rolled back");
    expect(release()).toBe(live);

    const fixed = land("fixed", FULL_CHECK_PASSED);
    expect((await ship("--daily")).status).toBe(0);
    expect(release()).toBe(live);

    expect((await ship()).status).toBe(0);
    expect(release()).toBe(fixed);

    const later = land("later", FULL_CHECK_PASSED);
    production.build = later;
    expect((await ship("--daily")).status).toBe(0);
    expect(release()).toBe(later);
  });

  it("rolls back with --to and names the migrations that stay applied", async () => {
    const { land, ship, release, live } = await shippingApp();
    land("schema", FULL_CHECK_PASSED, "src/server/db/migrations/0300_new_column.sql");
    expect((await ship()).status).toBe(0);

    const rolledBack = await ship("--to", live);

    expect(rolledBack.status).toBe(0);
    expect(release()).toBe(live);
    expect(rolledBack.stdout).toContain("0300_new_column.sql");
  });

  it("moves release as the machine's App, forward and back, where GitHub refuses everyone else (#1857)", async () => {
    const { land, ship, runAsync, release, live, production, onlyTheAppMovesRelease } = await shippingApp();
    const asApp = (...args: string[]) => runAsync(args, { SHIP_HEALTH_URL: production.healthUrl, CORE_APP_PRIVATE_KEY: key() });
    onlyTheAppMovesRelease();
    const next = land("next", FULL_CHECK_PASSED);

    const refused = await ship();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Cannot update this protected ref");
    expect(release()).toBe(live);

    expect(await asApp()).toMatchObject({ status: 0 });
    expect(release()).toBe(next);
    expect(await asApp("--to", live)).toMatchObject({ status: 0 });
    expect(release()).toBe(live);
  });

  it("refuses a forward --to commit that is not green", async () => {
    const { land, ship, release, live } = await shippingApp();
    const red = land("red", null);

    expect((await ship("--to", red)).status).toBe(1);
    expect(release()).toBe(live);
  });

  it("refuses a --to commit that is not on main", async () => {
    const { ship, release, live } = await shippingApp();

    expect((await ship("--to", "does-not-exist")).status).toBe(1);
    expect(release()).toBe(live);
  });
});

describe("bin/ship counts a hand-run full check, so machine-merged work can reach production", () => {
  it("ships a machine-merged commit whose push CI was skipped once CI rerun by hand passes", async () => {
    const { land, ship, release } = await shippingApp();
    land("green", FULL_CHECK_PASSED);
    const rerun = land("machine-merged", [
      { event: "push", conclusion: "skipped" },
      { event: "workflow_dispatch", conclusion: "success" },
    ]);

    expect((await ship()).status).toBe(0);
    expect(release()).toBe(rerun);
  });

  it("gives a commit whose only CI run was skipped a full check before it ships", async () => {
    const { land, ship, release, fullCheckWillBe, dispatched } = await shippingApp();
    const merged = land("machine-merged", [{ event: "push", conclusion: "skipped" }]);
    fullCheckWillBe(merged, "success");

    expect((await ship()).status).toBe(0);
    expect(release()).toBe(merged);
    expect(dispatched()).toEqual([merged]);
  });
});

describe("bin/ship takes only a full check started by ship's own dispatch as the pass that moves production", () => {
  it.each(["push", "pull_request"] as const)("does not take a green %s run for it: a dispatch is started before anything moves", async (event) => {
    const { land, ship, release, fullCheckWillBe, dispatched } = await shippingApp();
    const tip = land("tip", [{ event, conclusion: "success" }]);
    fullCheckWillBe(tip, "success");

    expect((await ship()).status).toBe(0);
    expect(dispatched()).toEqual([tip]);
    expect(release()).toBe(tip);
  });

  it("holds the ship when a pull request run is green but the dispatch is red", async () => {
    const { land, ship, release, live, dispatched } = await shippingApp();
    const tip = land("tip", [{ event: "pull_request", conclusion: "success" }]);

    expect((await ship()).status).toBe(1);
    expect(dispatched()).toEqual([tip]);
    expect(release()).toBe(live);
  });

  it("refuses a commit that is not main's head when it has no full check, rather than waiting out the deadline on a dispatch that cannot cover it", async () => {
    const { land, shipWithoutWaiting, release, live, dispatched, waitedOn } = await shippingApp();
    const older = land("older", null);
    const head = land("head", FULL_CHECK_PASSED);

    const refused = await shipWithoutWaiting("--to", older);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(`${older.slice(0, 7)} is not main's head (${head.slice(0, 7)})`);
    expect(dispatched()).toEqual([]);
    expect(release()).toBe(live);
    expect(waitedOn()).toBeUndefined();
  });

  it("still ships a commit behind main's head when its own full check has passed", async () => {
    const { land, ship, release, dispatched } = await shippingApp();
    const behind = land("behind", FULL_CHECK_PASSED);
    land("head", null);

    expect((await ship("--to", behind)).status).toBe(0);
    expect(release()).toBe(behind);
    expect(dispatched()).toEqual([]);
  });

  it("tells a hand ship its full check was cancelled, and files nothing, since another CI run took its place", async () => {
    const { land, ship, release, live, fullCheckWillBe, issues } = await shippingApp();
    fullCheckWillBe(land("tip", null), "cancelled");

    const shipped = await ship();

    expect(shipped.status).toBe(1);
    expect(shipped.stderr).toContain("cancelled");
    expect(issues()).toEqual([]);
    expect(release()).toBe(live);
  });

  it("files a hold when the daily run's full check is cancelled twice, so no held production goes unsaid", async () => {
    const { land, ship, release, live, fullCheckWillBe, issues, toBuild } = await shippingApp();
    const tip = land("tip", null);
    fullCheckWillBe(tip, "cancelled");

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().find(([command]) => command === "create")).toContain(`Ship held: the full check did not finish on ${tip.slice(0, 7)}`);
    expect(toBuild()).toEqual(["4000"]);
    expect(release()).toBe(live);
  });
});

describe("bin/ship --daily files an issue when the full check is still waiting in the check queue at its deadline, as it does for a failed deploy", () => {
  it("files one naming the commit, production's build and the run, and holds production", async () => {
    const { land, shipWithoutWaiting, release, live, fullCheckWillBe, issues } = await shippingApp();
    const tip = land("tip", null);
    fullCheckWillBe(tip, null);

    const held = await shipWithoutWaiting("--daily");

    expect(held.status).toBe(1);
    expect(held.stderr).toContain(`Ship held: the full check did not finish on ${tip.slice(0, 7)}`);
    expect(held.stderr).toContain("Filed:");
    const created = issues().find(([command]) => command === "create")?.join(" ");
    expect(created).toContain("ran past 0 minutes");
    expect(created).toContain(live.slice(0, 7));
    expect(created).toContain("a hand run of ship --daily");
    expect(release()).toBe(live);
  });

  it("comments on the open issue the next day's run would otherwise duplicate", async () => {
    const { land, shipWithoutWaiting, fullCheckWillBe, issues, openIssues } = await shippingApp();
    const tip = land("tip", null);
    fullCheckWillBe(tip, null);
    openIssues({ number: 2600, title: `Ship held: the full check did not finish on ${tip.slice(0, 7)}` });

    expect((await shipWithoutWaiting("--daily")).status).toBe(1);
    expect(issues().some(([command]) => command === "create")).toBe(false);
    expect(issues().find(([command]) => command === "comment")).toContain("2600");
  });

  it("only says so when a person ran it by hand, and files nothing", async () => {
    const { land, shipWithoutWaiting, fullCheckWillBe, issues } = await shippingApp();
    const tip = land("tip", null);
    fullCheckWillBe(tip, null);

    const held = await shipWithoutWaiting();

    expect(held.status).toBe(1);
    expect(held.stderr).toContain(`the full check for ${tip.slice(0, 7)} did not finish`);
    expect(issues()).toEqual([]);
  });
});

describe("bin/ship runs from whichever app is the current directory, with that app's health URL and service from its caller", () => {
  it("polls the health URL it was given and, when the deploy never shows, names that URL and the service in the issue", async () => {
    const { land, runAsync, production, issues } = await shippingApp();
    land("green", FULL_CHECK_PASSED);

    const failed = await runAsync(["--daily"], { SHIP_HEALTH_URL: production.healthUrl, SHIP_SERVICE: "worker" });

    expect(failed.status).toBe(1);
    expect(production.requested).toEqual(["/api/health"]);
    const created = issues().find(([command]) => command === "create")?.join(" ");
    expect(created).toContain(`${production.healthUrl} still reports`);
    expect(created).toContain("Railway's deploy log for worker says why");
    expect(created).not.toContain("mezzanine");
  });

  it("names the web service when the caller names none", async () => {
    const { land, ship, issues } = await shippingApp();
    land("green", FULL_CHECK_PASSED);

    expect((await ship("--daily")).status).toBe(1);
    expect(issues().find(([command]) => command === "create")?.join(" ")).toContain("Railway's deploy log for web says why");
  });

  it("refuses a daily run that has no health URL, rather than polling some other app's", () => {
    const { land, run, release, live, dispatched, issues } = shipping();
    land("green", FULL_CHECK_PASSED);

    const refused = run(["--daily"]);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("SHIP_HEALTH_URL");
    expect(release()).toBe(live);
    expect(dispatched()).toEqual([]);
    expect(issues()).toEqual([]);
  });
});

describe("bin/ship --daily on GitHub's schedule is the backstop for the PC's ship clock, since GitHub fires a schedule hours late", () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

  it("ships nothing once a dispatched Ship ran in the last 20 hours, so a late schedule moves no production mid-day", async () => {
    const { land, shipOnSchedule, release, live, shipDispatchedAt } = await shippingApp();
    land("tip", FULL_CHECK_PASSED);
    shipDispatchedAt(hoursAgo(9));

    const skipped = await shipOnSchedule();

    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stdout).toContain("already ran");
    expect(release()).toBe(live);
  });

  it("still ships when the newest dispatched Ship is older than 20 hours, as when the PC was off at its time", async () => {
    const { land, shipOnSchedule, release, production, shipDispatchedAt } = await shippingApp();
    const tip = land("tip", FULL_CHECK_PASSED);
    production.build = tip;
    shipDispatchedAt(hoursAgo(25));

    const shipped = await shipOnSchedule();

    expect(shipped.status, shipped.stderr).toBe(0);
    expect(release()).toBe(tip);
  });
});

describe("bin/ship starts the release branch at the commit production serves when an app moves onto it from deploy-on-merge", () => {
  it("starts release at the build production's health reports, then ships main forward from it", async () => {
    const app = shipping({ releaseBranch: false });
    const production = await servingProduction(app.live);
    const newest = app.land("newest", FULL_CHECK_PASSED);

    const shipped = await app.runAsync([], { SHIP_HEALTH_URL: production.healthUrl });

    expect(shipped.status, shipped.stderr).toBe(0);
    expect(shipped.stdout).toContain(`Starting the release branch at ${app.live.slice(0, 7)}`);
    expect(shipped.stdout).toContain("newest");
    expect(app.release()).toBe(newest);
    expect(app.waitedOn()).toBe(newest);
  });

  it("starts release at Railway's newest successful deploy when no health URL is given", async () => {
    const app = shipping({ releaseBranch: false });
    const newest = app.land("newest", null);
    app.railwayDeployed({ status: "FAILED", commitHash: newest }, { status: "SUCCESS", commitHash: app.live });

    const held = await app.runAsync([], { SHIP_CHECK_DEADLINE_SECONDS: "0" });

    expect(held.status).toBe(1);
    expect(held.stdout).toContain(`Starting the release branch at ${app.live.slice(0, 7)}`);
    expect(app.release()).toBe(app.live);
  });

  it("refuses and starts nothing when neither health nor Railway names a commit on main", async () => {
    const app = shipping({ releaseBranch: false });
    app.land("newest", FULL_CHECK_PASSED);

    const refused = await app.runAsync([]);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("No linked project found");
    expect(() => app.release()).toThrow();
    expect(app.waitedOn()).toBeUndefined();
  });
});

describe("bin/ship moves production onto a new design-kit kit only once design-kit's whole check has marked that commit green", () => {
  const KIT = "1234567aaa";

  it("ships a kit marked green, reading the mark as the App, which sees design-kit", async () => {
    const { landKit, run, release, kitAsks } = await shippingApp();
    const tip = landKit(KIT, ["success"]);

    const shipped = run([], { CORE_APP_PRIVATE_KEY: key() });

    expect(shipped.status, shipped.stderr).toBe(0);
    expect(release()).toBe(tip);
    expect(kitAsks()).toEqual([expect.stringMatching(/^1234567aaa minted-/)]);
  });

  it("waits while the whole check is still running, then ships", async () => {
    const { landKit, runAsync, release } = await shippingApp();
    const tip = landKit(KIT, [null, "pending", "success"]);

    expect((await runAsync([], { SHIP_KIT_DEADLINE_SECONDS: "20" })).status).toBe(0);
    expect(release()).toBe(tip);
  });

  it.each([
    ["failure", "is red"],
    ["error", "is red"],
    ["pending", "was never checked whole"],
    [null, "was never checked whole"],
  ])("holds a kit marked %s and files a bug", async (mark, said) => {
    const { landKit, ship, release, live, issues, dispatched } = await shippingApp();
    landKit(KIT, [mark]);

    expect((await ship("--daily")).status).toBe(1);
    expect(release()).toBe(live);
    expect(dispatched()).toEqual([]);
    expect(issues().find(([command]) => command === "create")?.join(" ")).toContain(`Ship held: the kit it carries, 1234567, ${said}`);
  });

  it("moves nothing when the mark cannot be read", async () => {
    const { landKit, ship, release, live, kitUnreadable } = await shippingApp();
    landKit(KIT, ["success"]);
    kitUnreadable();

    expect((await ship()).status).toBe(1);
    expect(release()).toBe(live);
  });

  it("does not ask about a kit production already runs", async () => {
    const { landKit, land, ship, kitAsks } = await shippingApp();
    landKit(KIT, ["success"]);
    await ship();
    const asked = kitAsks().length;
    land("app-only", FULL_CHECK_PASSED);

    expect((await ship()).status).toBe(0);
    expect(kitAsks()).toHaveLength(asked);
  });

  it("lets an urgent fix out by hand with --kit-unchecked, never on the daily run", async () => {
    const { landKit, ship, release, live } = await shippingApp();
    const tip = landKit(KIT, ["failure"]);

    expect((await ship("--daily", "--kit-unchecked")).status).toBe(1);
    expect(release()).toBe(live);
    expect((await ship("--kit-unchecked")).status).toBe(0);
    expect(release()).toBe(tip);
  });
});
