import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BIN, execute, scratch, script } from "./scenarios.ts";
import { declarePart } from "./part-files.ts";

type WatchedRepo = { name: string; private?: boolean; runners?: { status: string; labels: string[] }[]; variable?: string };

export function watching(repos: WatchedRepo[], billing: Record<string, object[]> = {}, { scheduled = false, dispatched = [] as { created_at: string; display_title: string }[], filed = [] as { number: number; state: string; body: string; comments: { body: string }[] }[] } = {}) {
  const root = scratch("runner-watch-");
  const at = (name: string) => join(root, name);
  writeFileSync(at("dispatched.json"), JSON.stringify({ workflow_runs: dispatched }));
  writeFileSync(at("filed.json"), JSON.stringify(filed));
  const lines = ['case "$*" in', `  "api installation/repositories --paginate --jq .repositories[].full_name") printf '%s\\n' ${repos.map(({ name }) => `'${name}'`).join(" ")} ;;`, `  "api repos/collod873/claude-workflow/actions/workflows/runner-watch.yml/runs?event=workflow_dispatch&per_page=20") cat "${at("dispatched.json")}" ;;`];
  for (const repo of repos) {
    const file = at(`var-${repo.name.replace("/", "-")}`);
    if (repo.variable !== undefined) writeFileSync(file, repo.variable);
    writeFileSync(at(`runners-${repo.name.replace("/", "-")}`), JSON.stringify({ runners: (repo.runners ?? []).map((runner) => ({ ...runner, labels: runner.labels.map((name) => ({ name })) })) }));
    lines.push(
      `  "api repos/${repo.name}/actions/runners") cat "${at(`runners-${repo.name.replace("/", "-")}`)}" ;;`,
      `  "api repos/${repo.name} --jq .private") printf '%s\\n' ${repo.private ?? true} ;;`,
      `  "variable get CI_RUNNER -R ${repo.name}") [ -f "${file}" ] || { printf 'variable CI_RUNNER was not found\\n' >&2; exit 1; }; cat "${file}" ;;`,
      `  "variable set CI_RUNNER -R ${repo.name} --body "*) printf '%s' "\${@: -1}" >"${file}" ;;`,
    );
  }
  for (const [day, items] of Object.entries(billing)) {
    const [year, month, date] = day.split("-").map(Number);
    lines.push(`  "api users/collod873/settings/billing/usage?year=${year}&month=${month}&day=${date}") [[ $BILLING_TOKEN_SEEN == pat ]] && printf '%s' '${JSON.stringify({ usageItems: items })}' ;;`);
  }
  lines.push(
    `  "api users/collod873/settings/billing/usage?"*) [[ $BILLING_TOKEN_SEEN == pat ]] && printf '%s' '{"usageItems":[]}' ;;`,
    `  "issue list "*) cat "${at("filed.json")}" ;;`,
    `  "issue create "*|"issue comment "*) printf '%s\\n' "$@" >"${at("issue")}" ;;`,
    "  *) printf 'unexpected gh %s\\n' \"$*\" >&2; exit 1 ;;",
    "esac",
  );
  script(at("bin/gh"), `BILLING_TOKEN_SEEN=\${GH_TOKEN:-}\n${lines.join("\n")}\n`);
  const env = { PATH: `${at("bin")}:${process.env.PATH ?? ""}`, GH_TOKEN: "app", BILLING_TOKEN: "pat", GH_REPO: "collod873/claude-workflow", GITHUB_EVENT_NAME: scheduled ? "schedule" : "" };
  return {
    refuse: (repo: string) => {
      const gh = readFileSync(at("bin/gh"), "utf8").replace(" ;;\n", ` '${repo}' ;;\n  "api repos/${repo}/actions/runners") printf 'HTTP 403\\n' >&2; exit 1 ;;\n`);
      writeFileSync(at("bin/gh"), gh);
    },
    fails: (call: string, said: string, times: number) => {
      const count = at(`fails-${String(times)}-${call.replace(/\W/g, "-")}`);
      const gh = readFileSync(at("bin/gh"), "utf8").replace('case "$*" in\n', `if [[ "$*" == '${call}' ]] && (( $(cat "${count}" 2>/dev/null || echo 0) < ${String(times)} )); then echo $(( $(cat "${count}" 2>/dev/null || echo 0) + 1 )) >"${count}"; printf '%s\\n' '${said}' >&2; exit 1; fi\ncase "$*" in\n`);
      writeFileSync(at("bin/gh"), gh);
    },
    run: (...args: string[]) => execute(join(BIN, "runner-watch"), root, env, args),
    variable: (repo: string) => (existsSync(at(`var-${repo.replace("/", "-")}`)) ? readFileSync(at(`var-${repo.replace("/", "-")}`), "utf8") : undefined),
    issue: () => (existsSync(at("issue")) ? readFileSync(at("issue"), "utf8") : undefined),
  };
}

declarePart({
  part: {
    name: "bin/runner-watch",
    file: "bin/runner-watch",
    stops: "https://github.com/collod873/claude-workflow/issues/1590",
    lines: 6,
  },
  scenarios: [
    { label: "flipping a repo whose PC runners went offline", run: () => watching([{ name: "collod873/chess", runners: [{ status: "offline", labels: ["pc"] }], variable: "pc" }]).run("flip") },
    { label: "with GitHub refusing the billing usage", run: () => {
        const watch = watching([{ name: "collod873/chess" }]);
        watch.fails("api users/collod873/settings/billing/usage?year=2026&month=10&day=28", "HTTP 403: Resource not accessible by personal access token", 9);
        return watch.run("minutes", "collod873", "2026-10-28");
      },
    },
  ],
});

declarePart({
  part: { name: "runner watch workflow", file: ".github/workflows/runner-watch.yml", stops: "https://github.com/collod873/claude-workflow/issues/1590", clock: true },
  scenarios: [],
});
