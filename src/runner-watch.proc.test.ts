import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { watching } from "./runner-watch.part.ts";
import { holds } from "./scenarios.ts";

const pc = (status: string) => ({ status, labels: ["self-hosted", "pc"] });

describe("bin/runner-watch keeps private repos off paid minutes without Collin watching (#1590)", () => {
  it("sends a repo whose PC runners are all offline to GitHub's runners, and back to pc once one returns, logging each flip with the time", () => {
    const watch = watching([{ name: "collod873/chess", runners: [pc("offline"), pc("offline")], variable: "pc" }]);

    const off = watch.run("flip");
    expect(off.stderr).toBe("");
    expect(off.stdout).toMatch(/^runner-watch: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ collod873\/chess pc -> github, its PC runners are offline\n$/);
    expect(watch.variable("collod873/chess")).toBe("ubuntu-latest");

    const unchanged = watching([{ name: "collod873/chess", runners: [pc("offline")], variable: "ubuntu-latest" }]);
    expect(unchanged.run("flip").stdout).toBe("");

    const back = watching([{ name: "collod873/chess", runners: [pc("offline"), pc("online")], variable: "ubuntu-latest" }]);
    expect(back.run("flip").stdout).toMatch(/ collod873\/chess github -> pc, its PC runners are back\n$/);
    expect(back.variable("collod873/chess")).toBe("pc");
  });

  it("leaves a repo switched to GitHub by hand, or with no PC runners, where it is", () => {
    const watch = watching([
      { name: "collod873/lodato-life", runners: [pc("online")] },
      { name: "collod873/design-kit", runners: [{ status: "offline", labels: ["self-hosted", "other"] }], variable: "pc" },
    ]);

    expect(watch.run("flip")).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(watch.variable("collod873/lodato-life")).toBeUndefined();
    expect(watch.variable("collod873/design-kit")).toBe("pc");
  });

  it("still flips the other repos when GitHub refuses one, then fails on one line", () => {
    const watch = watching([{ name: "collod873/chess", runners: [pc("offline")], variable: "pc" }]);
    watch.refuse("collod873/secret");

    const ran = watch.run("flip");
    expect(watch.variable("collod873/chess")).toBe("ubuntu-latest");
    expect(ran.status).toBe(1);
    expect(ran.stderr).toMatch(/^runner-watch: 1 of 2 repos unchecked, first: gh api repos\/collod873\/secret\/actions\/runners: .*\n$/);
  });

  const used = (minutes: number, repositoryName: string) => ({ product: "actions", unitType: "Minutes", quantity: minutes, repositoryName });
  const repos = [{ name: "collod873/chess" }, { name: "collod873/Mezzanine" }, { name: "collod873/claude-workflow", private: false }];

  it("files one issue for a day private repos used over 200 GitHub minutes, naming each repo's, and still catches it days later across a month's end", () => {
    const watch = watching(repos, {
      "2026-10-31": [used(150, "chess"), used(270, "collod873/Mezzanine"), used(900, "claude-workflow"), { ...used(500, "chess"), product: "git_lfs", unitType: "GigabyteHours" }],
      "2026-11-01": [used(164, "Mezzanine")],
    });

    expect(watch.run("minutes", "collod873", "2026-11-04")).toEqual({ status: 0, stdout: "", stderr: "" });
    const issue = watch.issue() ?? "";
    expect(issue).toContain("GitHub minutes spike on 2026-10-31\n");
    expect(issue).toContain("used 420 GitHub minutes on 2026-10-31,");
    expect(issue).toContain("- collod873/Mezzanine: 270\n- collod873/chess: 150");
    expect(issue).not.toContain("claude-workflow");
    expect(issue).not.toContain("2026-11-01");
  });

  it("files nothing while no day passes 200 private minutes, however busy the public repos or the week", () => {
    const watch = watching(repos, { "2026-10-27": [used(200, "chess")], "2026-10-28": [used(199, "Mezzanine"), used(900, "claude-workflow")] });

    expect(watch.run("minutes", "collod873", "2026-10-29")).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(watch.issue()).toBeUndefined();
  });

  it("adds a new spike to the open issue and never repeats a day already told, closed or not", () => {
    const billing = { "2026-10-27": [used(300, "chess")], "2026-10-28": [used(400, "chess")] };
    const told = (state: string, ...days: string[]) => [{ number: 7, state, body: `on ${days[0] ?? ""},`, comments: days.slice(1).map((day) => ({ body: `on ${day},` })) }];

    const joined = watching(repos, billing, { filed: told("OPEN", "2026-10-27") });
    expect(joined.run("minutes", "collod873", "2026-10-29").stderr).toBe("");
    expect(joined.issue()).toMatch(/^issue\ncomment\n7\n/);
    expect(joined.issue()).toContain("used 400 GitHub minutes on 2026-10-28,");
    expect(joined.issue()).not.toContain("2026-10-27");

    const silent = watching(repos, billing, { filed: told("CLOSED", "2026-10-27", "2026-10-28") });
    expect(silent.run("minutes", "collod873", "2026-10-29").status).toBe(0);
    expect(silent.issue()).toBeUndefined();
  });
});

describe("bin/runner-watch flip on GitHub's schedule is the backstop for the PC's machine clock, since GitHub fires a schedule hours late (#1695)", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const offline = [{ name: "collod873/chess", runners: [pc("offline")], variable: "pc" }];

  it("flips nothing when the machine clock's dispatched runner watch ran in the last 20 minutes", () => {
    const watch = watching(offline, {}, { scheduled: true, dispatched: [{ created_at: minutesAgo(9), display_title: "Runner watch" }] });

    const ran = watch.run("flip");

    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toContain("already ran");
    expect(watch.variable("collod873/chess")).toBe("pc");
  });

  it("still flips when the newest dispatched runner watch is older than 20 minutes, as when the PC is off", () => {
    const watch = watching(offline, {}, { scheduled: true, dispatched: [{ created_at: minutesAgo(40), display_title: "Runner watch" }] });

    expect(watch.run("flip").status).toBe(0);
    expect(watch.variable("collod873/chess")).toBe("ubuntu-latest");
  });

  it("checks the minutes on its daily schedule and a dispatch by hand, never on the machine clock's dispatch every 15 minutes", () => {
    const steps = (parse(readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "runner-watch.yml"), "utf8")) as { jobs: { watch: { steps: { if?: string; run?: string }[] } } }).jobs.watch.steps;
    const minutesIf = steps.find(({ run }) => run?.includes("runner-watch minutes"))?.if ?? "";
    const files = (fired: { event: string; inputs?: Record<string, string>; schedule?: string }) => holds(minutesIf, fired);

    expect(holds(minutesIf.replace("github.event.schedule", "'17 6 * * *'"), { event: "schedule" })).toBe(true);
    expect(holds(minutesIf.replace("github.event.schedule", "'*/15 * * * *'"), { event: "schedule" })).toBe(false);
    expect(files({ event: "workflow_dispatch", inputs: { minutes: "true" } })).toBe(true);
    expect(files({ event: "workflow_dispatch", inputs: { minutes: "false" } })).toBe(false);
  });
});
