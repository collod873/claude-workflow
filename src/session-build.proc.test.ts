import { describe, expect, it } from "vitest";
import { starts } from "./scenarios.ts";
import { EARLIER_ID, SESSION_ID, sessionBuilding } from "./session-build.part.ts";
import { HELD, NOTE, SPEC, TICKET, WAITING } from "./spelled.ts";

describe("bin/session-build builds an issue in a background Claude session in the owner's own checkout, the way he would in a terminal", () => {
  it("starts /tdd as a background session in a worktree of the checkout whose origin is the repo, with his own login and none of the job's environment", () => {
    const building = sessionBuilding();
    const built = building.run();
    const [cwd, token, actions, ...argv] = building.claudeCall();

    expect(built.status).toBe(0);
    expect(building.worktreeFrom()).toEqual([building.checkout]);
    expect(cwd).toBe(building.tree);
    expect(token).toBe("unset");
    expect(actions).toBe("unset");
    expect(argv).toContain("--bg");
    expect(argv).toContain("bypassPermissions");
    expect(argv.join(" ")).toContain("--model opus --effort medium");
    expect(argv.find((arg) => arg.startsWith("/tdd"))).toMatch(/^\/tdd build https:\/\/github\.com\/collod873\/Mezzanine\/issues\/902\b/);
  });

  it("opens a terminal window attached to the session, so the owner sees it the moment it starts", () => {
    const building = sessionBuilding();
    building.run();

    expect(building.window()).toEqual(expect.arrayContaining(["attach", SESSION_ID]));
  });

  it("waits out the session's work, then stops it once the issue is closed", () => {
    const building = sessionBuilding();

    expect(building.run().status).toBe(0);
    expect(building.stopped()).toEqual([SESSION_ID]);
  });

  it("removes its worktree from the checkout once the issue is closed, so finished builds never pile up on the disk", () => {
    const building = sessionBuilding();

    expect(building.run().status).toBe(0);
    expect(building.removed()).toEqual([building.checkout, "build-902"]);
  });

  it("stays green when the worktree holds work main lacks, and leaves an open issue's worktree alone", () => {
    const unlanded = sessionBuilding({ landed: false });
    const open = sessionBuilding({ stateAfter: "OPEN" });
    open.run();

    expect(unlanded.run().status).toBe(0);
    expect(open.removed()).toEqual([]);
  });

  it("waits for space before starting, then builds", () => {
    const building = sessionBuilding({ freeGb: [10, 10, 200] });

    expect(building.run().status).toBe(0);
    expect(building.claudeRan()).toBe(true);
  });

  it("ends red naming the space left, with no session started, when the PC stays nearly full", () => {
    const building = sessionBuilding({ freeGb: [10] });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(built.stderr).toContain("only 10 GB free");
    expect(building.claudeRan()).toBe(false);
  });

  it("keeps waiting through a status read that fails, so a hiccup mid-build is not taken for its end", () => {
    const building = sessionBuilding({ answers: ["fail", "working", "done"] });

    expect(building.run().status).toBe(0);
    expect(building.stopped()).toEqual([SESSION_ID]);
  });

  it("waits through a permission prompt the session gets past by itself, so a build still running is not reported stopped", () => {
    const building = sessionBuilding({ answers: ["working", "blocked", "working", "done"] });
    const built = building.run();

    expect(built.status).toBe(0);
    expect(building.polls()).toBe(4);
    expect(building.stopped()).toEqual([SESSION_ID]);
  });

  it("ends red naming the issue, how the session ended and how to pick it up, and leaves the session for the owner", () => {
    const building = sessionBuilding({ stateAfter: "OPEN", answers: ["working", "blocked"], pause: 0 });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(built.stderr).toContain("collod873/Mezzanine#902 is still open");
    expect(built.stderr).toContain("its session is blocked");
    expect(built.stderr).toContain(`claude attach ${SESSION_ID}`);
    expect(building.stopped()).toEqual([]);
  });

  it("stops the session once the issue is closed and it sits idle, though its state still reads working", () => {
    const building = sessionBuilding({ answers: ["working", "idle/working"] });

    expect(building.run().status).toBe(0);
    expect(building.stopped()).toEqual([SESSION_ID]);
  });

  it.each(["Bot", "unread"] as const)("leaves a session idling on a landing to finish once the ship closed its issue, since the cleanup follows that close (closed by: %s)", (closedBy) => {
    const answers = ["working", "idle/working", "idle/working", "working", "done"];
    const building = sessionBuilding({ answers, closedAtPoll: 2, closedBy });

    expect(building.run().status).toBe(0);
    expect(building.polls()).toBe(answers.length);
    expect(building.stopped()).toEqual([SESSION_ID]);
  });

  it("stops a session that sat idle past its limit after the ship closed its issue, so the runner frees", () => {
    const building = sessionBuilding({ answers: ["working", "idle/working", "working"], closedAtPoll: 2, closedBy: "Bot", idle: 0 });

    expect(building.run().status).toBe(0);
    expect(building.polls()).toBe(2);
    expect(building.stopped()).toEqual([SESSION_ID]);
  });

  it("leaves its wait when the session is gone from the list, ending red on an issue still open", () => {
    const building = sessionBuilding({ stateAfter: "OPEN", answers: ["working", "gone"] });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(built.stderr).toContain("collod873/Mezzanine#902 is still open");
    expect(built.stderr).toContain("its session is gone");
  });

  it("gives up at its deadline with an issue comment naming the session, so the runner frees", () => {
    const building = sessionBuilding({ stateAfter: "OPEN", answers: ["working"], deadline: 0 });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(building.comments().join("\n")).toContain(`claude attach ${SESSION_ID}`);
    expect(built.stderr).toContain(`claude attach ${SESSION_ID}`);
  });

  it("starts no second session in a worktree a session from before worked in, and names that one to pick up instead", () => {
    const building = sessionBuilding({ earlier: true });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(built.stderr).toContain(`claude attach ${EARLIER_ID}`);
    expect(building.claudeRan()).toBe(false);
  });

  it("builds in the checkout under ~/.agents when that is the repo's only one, as agent-hooks and agent-skills are", () => {
    const building = sessionBuilding({ under: ".agents" });

    expect(building.run().status).toBe(0);
    expect(building.worktreeFrom()).toEqual([building.checkout]);
  });

  it("ends red before any session when no folder under ~/Claude Projects or ~/.agents is a checkout of the repo", () => {
    const building = sessionBuilding({ checkedOut: false });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(built.stderr).toContain("no checkout of collod873/Mezzanine");
    expect(building.claudeRan()).toBe(false);
  });

  it("starts no session on an issue already closed, as a second wake queued behind the first finds it", () => {
    const building = sessionBuilding({ stateBefore: "CLOSED" });

    expect(building.run().status).toBe(0);
    expect(building.claudeRan()).toBe(false);
  });

  it.each([TICKET, SPEC].flatMap((kind) => [WAITING, ...HELD].map((hold) => [kind, hold])))("stands down green on a %s marked %s while it queued, naming the label, and taking it off starts the build again", (kind, hold) => {
    const building = sessionBuilding({ labels: [kind, hold] });
    const built = building.run();

    expect(built.status).toBe(0);
    expect(built.stdout).toContain(`collod873/Mezzanine#902 is marked ${hold}, so no session starts`);
    expect(building.claudeRan()).toBe(false);
    expect(building.worktreeFrom()).toEqual([]);
    expect(starts("tickets.yml", "session", { action: "unlabeled", label: hold, labels: [kind] }, true)).toBe(true);
  });

  it.each([[[]], [["bug"]], [[TICKET, NOTE]]])("stands down green on an issue left with labels %j, which wake would not build, and adding ticket back starts it", (labels) => {
    const building = sessionBuilding({ labels });
    const built = building.run();

    expect(built.status).toBe(0);
    expect(built.stdout).toContain("collod873/Mezzanine#902 is no longer labelled as a ticket or spec to build, so no session starts");
    expect(building.claudeRan()).toBe(false);
    expect(starts("tickets.yml", "session", { action: "labeled", label: TICKET, labels: [TICKET] }, true)).toBe(true);
  });

  it("builds a spec that nothing holds", () => {
    const building = sessionBuilding({ labels: [SPEC] });

    expect(building.run().status).toBe(0);
    expect(building.claudeRan()).toBe(true);
  });

  it("ends red starting no session when the labels cannot be read, so a hold is never built past", () => {
    const building = sessionBuilding({ labelsRead: false });
    const built = building.run();

    expect(built.status).toBe(1);
    expect(built.stderr).toContain("the labels of #902 could not be read");
    expect(building.claudeRan()).toBe(false);
  });
});
