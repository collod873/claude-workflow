import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BIN, execute, git, linesIn, plant, scratch, script } from "./scenarios.ts";
import { declarePart } from "./part-files.ts";
import { OWNER, PAUSED, TICKET } from "./spelled.ts";

export const SESSION_ID = "ab12cd34";
export const EARLIER_ID = "ee11ee11";
export const FILED_NUMBER = 7001;
const TICKET_CREATED = "2027-01-01T20:00:00Z";
export const THREE_REPOS = "## Why\n\n> Each is a full render\n\n## Done when\n\n- [ ] One tab at a time.\n\n## Follow-ups\n\n- `collod873/workout-tracker`, `collod873/PW-Zone2` and `collod873/Mezzanine`: take the new kit.\n";

export function sessionBuilding({ stateBefore = "OPEN", labels = [TICKET], labelsRead = true, stateAfter = "CLOSED", answers = ["working", "done"], checkedOut = true, under = "Claude Projects", earlier = false, deadline, closedAtPoll = answers.length, closedBy = "User", idle, pause, freeGb = [500], landed = true, body = "", closedAs = "completed", said = [], issues = {}, unfileable = [] }: { stateBefore?: string; labels?: string[]; labelsRead?: boolean; stateAfter?: string; answers?: string[]; checkedOut?: boolean; under?: "Claude Projects" | ".agents"; earlier?: boolean; deadline?: number; closedAtPoll?: number; closedBy?: "User" | "Bot" | "unread"; idle?: number; pause?: number; freeGb?: number[]; landed?: boolean; body?: string; closedAs?: string; said?: string[]; issues?: Record<string, { created_at: string; state: string; pull_request?: object }>; unfileable?: string[] } = {}) {
  const root = scratch("session-build-");
  const home = join(root, "home");
  const checkout = join(home, under, "mezz-checkout");
  const state = join(root, "state");
  const tree = join(checkout, ".claude", "worktrees", "build-902");
  const earlierList = earlier ? JSON.stringify([{ id: EARLIER_ID, kind: "background", cwd: tree, state: "done" }]) : "[]";
  plant(root, "state", `${stateBefore}\n`);
  plant(root, "answers/repos/{owner}/{repo}/issues/902", JSON.stringify({ number: 902, body, state_reason: closedAs, created_at: TICKET_CREATED }));
  plant(root, "answers/said", said.map((comment) => `${JSON.stringify({ author: OWNER, type: "User", body: comment })}\n`).join(""));
  for (const [ref, issue] of Object.entries(issues)) plant(root, `answers/repos/${ref.replace("#", "/issues/")}`, JSON.stringify(issue));
  for (const [dir, origin] of [[join(home, "Claude Projects", "Mezzanine"), "https://github.com/collod873/Lumaria.git"], [join(home, ".agents", "hooks"), "https://github.com/collod873/agent-hooks.git"], ...(checkedOut ? [[checkout, "https://github.com/collod873/Mezzanine.git"]] : [])] as const) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "--quiet");
    git(dir, "remote", "add", "origin", origin);
  }
  script(join(root, "bin", "gh"), `if [[ $1 == issue && $2 == view && $* == *labels* ]]; then ${labelsRead ? `printf '{"labels":%s,"state":"%s"}\\n' '${JSON.stringify(labels.map((name) => ({ name })))}' "$(cat "${state}")"; exit 0` : "exit 1"}; fi\nif [[ $1 == issue && $2 == view ]]; then cat "${state}"; exit 0; fi\nif [[ $1 == api && $* == */comments* ]]; then cat "${join(root, "answers", "said")}"; exit 0; fi\nif [[ $1 == api && $* != *--jq* ]]; then cat "${join(root, "answers")}/$2" 2>/dev/null && exit 0; echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi\nif [[ $1 == issue && $2 == create ]]; then [[ " ${unfileable.join(" ")} " != *" $GH_REPO "* ]] || { echo "Resource not accessible by integration" >&2; exit 1; }; { printf '%s\\n' "$GH_REPO" "$@"; } >>"${join(root, "created")}"; printf 'https://github.com/%s/issues/${FILED_NUMBER}\\n' "$GH_REPO"; exit 0; fi\nif [[ $1 == issue && $2 == edit ]]; then exit 0; fi\nif [[ $1 == api ]]; then ${closedBy === "unread" ? "exit 1" : `echo ${closedBy}; exit 0`}; fi\nif [[ $1 == issue && $2 == comment ]]; then printf '%s\\n' "$@" >>"${join(root, "comments")}"; exit 0; fi\nexit 1\n`);
  script(join(root, "bin", "claude-session"), `if [[ $1 == rm ]]; then printf '%s\\n' "$PWD" "$2" >"${join(root, "removed")}"; exit ${landed ? 0 : 1}; fi\n[[ $1 == new ]] || exit 1\nprintf '%s\\n' "$PWD" >"${join(root, "worktree-from")}"\nmkdir -p "$PWD/.claude/worktrees/$2"\nprintf '%s\\n' "$PWD/.claude/worktrees/$2"\n`);
  script(
    join(root, "bin", "claude"),
    [
      "case $1 in",
      `  --bg) printf '%s\\n' "$PWD" "\${GH_TOKEN-unset}" "\${GITHUB_ACTIONS-unset}" "$@" >"${join(root, "claude-call")}"; printf 'Starting background service\\nbackgrounded · ${SESSION_ID} · name\\n' ;;`,
      `  agents) [[ -e "${join(root, "claude-call")}" ]] || { printf '%s\\n' '${earlierList}'; exit 0; }; answers=(${answers.join(" ")}); polls=$(cat "${join(root, "polls")}" 2>/dev/null || echo 0); echo $((polls + 1)) >"${join(root, "polls")}"; answer=\${answers[polls]:-\${answers[-1]}}; [[ $answer == fail ]] && exit 1; (( polls + 1 >= ${closedAtPoll} )) && printf '%s\\n' '${stateAfter}' >"${state}"; [[ $answer == gone ]] && { printf '%s\\n' '[{"id":"zz99zz99","status":"busy","state":"working"}]'; exit 0; }; [[ $answer == */* ]] || answer=busy/$answer; printf '[{"id":"zz99zz99","status":"busy","state":"working"},{"id":"${SESSION_ID}","status":"%s","state":"%s"}]\\n' "\${answer%%/*}" "\${answer#*/}" ;;`,
      `  stop) printf '%s\\n' "$2" >>"${join(root, "stopped")}" ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  script(join(root, "bin", "wt.exe"), `printf '%s\\n' "$@" >"${join(root, "window")}"\n`);
  script(join(root, "bin", "sleep"), "");
  script(join(root, "bin", "df"), `free=(${freeGb.join(" ")}); asked=$(cat "${join(root, "asked")}" 2>/dev/null || echo 0); echo $((asked + 1)) >"${join(root, "asked")}"; printf 'Avail\\n %sG\\n' "\${free[asked]:-\${free[-1]}}"\n`);
  return {
    root,
    checkout,
    tree,
    claudeCall: () => linesIn(join(root, "claude-call")),
    claudeRan: () => existsSync(join(root, "claude-call")),
    worktreeFrom: () => linesIn(join(root, "worktree-from")),
    window: () => linesIn(join(root, "window")),
    removed: () => linesIn(join(root, "removed")),
    stopped: () => linesIn(join(root, "stopped")),
    created: () => linesIn(join(root, "created")),
    comments: () => linesIn(join(root, "comments")),
    polls: () => Number(linesIn(join(root, "polls"))[0]),
    run: () => execute(join(BIN, "session-build"), root, { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: home, GH_REPO: "collod873/Mezzanine", GH_TOKEN: "app-token", GITHUB_ACTIONS: "true", ...(deadline === undefined ? {} : { SESSION_BUILD_DEADLINE: String(deadline) }), ...(idle === undefined ? {} : { SESSION_BUILD_IDLE: String(idle) }), ...(pause === undefined ? {} : { SESSION_BUILD_PAUSE: String(pause) }) }, ["902"]),
  };
}

declarePart({
  part: { name: "bin/session-build", file: "bin/session-build", stops: "https://github.com/collod873/Mezzanine/issues/2980" },
  scenarios: [
    { label: "building an issue that closes", run: () => sessionBuilding().run() },
    { label: "with its issue paused while it queued", run: () => sessionBuilding({ labels: [TICKET, PAUSED] }).run() },
    { label: "with the issue still open after", run: () => sessionBuilding({ stateAfter: "OPEN" }).run() },
    { label: "with the session blocked on a question", run: () => sessionBuilding({ stateAfter: "OPEN", answers: ["working", "blocked"], pause: 0 }).run() },
    { label: "with its only checkout under ~/.agents", run: () => sessionBuilding({ under: ".agents" }).run() },
    { label: "with no checkout of the repo", run: () => sessionBuilding({ checkedOut: false }).run() },
    { label: "with a status read failing mid-build", run: () => sessionBuilding({ answers: ["fail", "working", "done"] }).run() },
    { label: "with a session from before in its worktree", run: () => sessionBuilding({ earlier: true }).run() },
    { label: "with the session idle but reading working after the issue closed", run: () => sessionBuilding({ answers: ["working", "idle/working"] }).run() },
    { label: "with the session gone from the list", run: () => sessionBuilding({ stateAfter: "OPEN", answers: ["working", "gone"] }).run() },
    { label: "with the PC out of space", run: () => sessionBuilding({ freeGb: [10] }).run() },
    { label: "with work main lacks left in its worktree", run: () => sessionBuilding({ landed: false }).run() },
    { label: "with its follow-ups unfiled", run: () => sessionBuilding({ body: THREE_REPOS }).run() },
    { label: "with a follow-up that cannot be filed", run: () => sessionBuilding({ body: THREE_REPOS, unfileable: ["collod873/PW-Zone2"] }).run() },
    { label: "with the session working past the deadline", run: () => sessionBuilding({ stateAfter: "OPEN", answers: ["working"], deadline: 0 }).run() },
  ],
});
