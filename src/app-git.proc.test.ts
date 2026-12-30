import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { git, harnessEnv, script, scratch } from "./scenarios.ts";

const REPO = join(import.meta.dirname, "..");
const TOKEN = "app-token-of-this-job";
const LOGIN_IN_ADDRESS = /:\/\/x-access-token:|https?:\/\/[^\s/@]+@/;
const REACHES_GITHUB = /\b(clone|pull|push|sparse-checkout)\b/;

interface Step {
  run?: string;
  env?: Record<string, string>;
}

const cloningSteps = globSync(".github/actions/*/action.yml", { cwd: REPO }).flatMap((file) =>
  (parse(readFileSync(join(REPO, file), "utf8")) as { runs: { steps: Step[] } }).runs.steps.flatMap(({ run = "", env = {} }) =>
    [...run.matchAll(/\bgit"? clone\b.*\$GITHUB_REPOSITORY_OWNER\/([\w-]+)/g)].map(([, repo = ""]) => ({ repo, action: dirname(file), run, env })),
  ),
);

function gitCallsOf({ run, env }: (typeof cloningSteps)[number]): { args: string; login: string }[] {
  const root = scratch("app-git-");
  const runnerTemp = join(root, "runner-temp");
  const calls = join(root, "calls");
  mkdirSync(runnerTemp);
  mkdirSync(join(root, "Claude Projects", "transcripts", "2026-12"), { recursive: true });
  writeFileSync(join(root, "Claude Projects", "transcripts", "2026-12", "session.md"), "filed\n");
  symlinkSync(join(REPO, "bin"), join(root, "bin"));
  const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  script(
    join(root, "stub", "git"),
    [
      `printf '%s\\t%s\\n' "$("${realGit}" config --get-urlmatch http.extraheader https://github.com/collod873/agent-hooks)" "$*" >>'${calls}'`,
      'for arg in "$@"; do [[ $arg == clone ]] && mkdir -p "${@: -1}/.git"; done',
      "exit 0",
    ].join("\n"),
  );
  spawnSync("bash", ["-e", "-c", run], {
    cwd: root,
    env: {
      ...harnessEnv,
      GIT_CONFIG_NOSYSTEM: "1",
      ...Object.fromEntries(Object.keys(env).map((name) => [name, TOKEN])),
      PATH: `${join(root, "stub")}:${process.env.PATH}`,
      HOME: root,
      RUNNER_TEMP: runnerTemp,
      GITHUB_WORKSPACE: REPO,
      GITHUB_REPOSITORY_OWNER: "collod873",
      GITHUB_ENV: join(root, "github-env"),
      GITHUB_PATH: join(root, "github-path"),
    },
    encoding: "utf8",
  });
  return (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []).map((call) => {
    const [login = "", args = ""] = call.split("\t");
    return { args, login };
  });
}

describe("no git command shows an App token to `ps` (#1856)", () => {
  it("no file this repo owns puts a login in a remote address", () => {
    const owned = git(REPO, "ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter((file) => !file.startsWith("shared/") && file !== `src/${basename(import.meta.filename)}`);
    const leaks = owned
      .filter((file) => existsSync(join(REPO, file)))
      .flatMap((file) => readFileSync(join(REPO, file), "utf8").split("\n").flatMap((line, at) => (LOGIN_IN_ADDRESS.test(line) ? [`${file}:${at + 1}`] : [])));

    expect(owned).toContain(".github/actions/stage/action.yml");
    expect("https://x-access-token:$TOKEN@github.com/collod873/agent-hooks").toMatch(LOGIN_IN_ADDRESS);
    expect(leaks).toEqual([]);
  });

  it("finds the steps that clone another repo", () => {
    expect(cloningSteps.length).toBeGreaterThan(0);
  });

  it.each(cloningSteps)("$action logs in to $repo on every call that reaches GitHub, its token in no argument", (step) => {
    const calls = gitCallsOf(step);
    const reaching = calls.filter(({ args }) => REACHES_GITHUB.test(args));

    expect(reaching.length).toBeGreaterThan(0);
    expect(calls.filter(({ args }) => args.includes(TOKEN))).toEqual([]);
    for (const { args, login } of reaching) expect(login, args).toBe(`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  });
});
