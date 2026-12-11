import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PC_HOST as HOST, PC_REPO as REPO, PC_RUNNER_COUNT, pcRunner, switching } from "./runner.part.ts";
import { execute, PC_RUNS_ON, scratch, script, workflowJobs } from "./scenarios.ts";
import { REPAIR_RUNNER } from "./post.ts";

const OWNER_USER = userInfo().username;
const REPAIR_DIR = `${homedir()}/.local/share/claude-workflow/runners/collod873-Lumaria/${HOST}-repair`;

const SOCKET_PATH_MAX = 107;

describe("bin/runner moves a private repo's jobs between this PC and GitHub's runners", () => {
  it("sends a repo's next jobs to the PC once its PC runners are online, installing none it already has", () => {
    const { run, variable, sudo } = switching({ runners: [...Array.from({ length: PC_RUNNER_COUNT }, (_, at) => pcRunner(`${HOST}-${at + 1}`)), pcRunner(`${HOST}-reconcile`, "online", false, ["pc-reconcile"]), pcRunner(`${HOST}-repair`, "online", false, [REPAIR_RUNNER])] });

    expect(run("pc")).toEqual({ status: 0, stdout: `runner: ${REPO} runs on this PC from its next job, ${PC_RUNNER_COUNT} PC runners online\n`, stderr: "" });
    expect(variable()).toBe("pc");
    expect(sudo().filter((call) => call.includes("config.sh"))).toEqual([]);
  });

  it("gives a repo one reconcile runner no other job can take, and keeps it when the repo's PC runner count changes", () => {
    const { run, sudo } = switching({ runners: [...Array.from({ length: PC_RUNNER_COUNT }, (_, at) => pcRunner(`${HOST}-${at + 1}`))] });

    expect(run("pc").status).toBe(0);
    const installs = sudo().filter((call) => call.includes("config.sh") && call.includes("pc-reconcile"));
    expect(installs).toHaveLength(1);
    expect(installs[0]).toContain(`--name '${HOST}-reconcile' --labels pc-reconcile >`);

    const before = sudo().length;
    expect(run("pc", "2").status).toBe(0);
    const again = sudo().slice(before);
    expect(again.filter((call) => call.includes("config.sh"))).toEqual([]);
    expect(again.filter((call) => call.includes("systemctl disable"))).toEqual([3, 4].map((n) => `bash -c systemctl disable --quiet --now actions.runner.collod873-Lumaria.${HOST}-${n}.service`));
  });

  it("gives a repo one repair runner as the owner's own user, under his home with his PATH and his tools, and none of the PC runners' clearing of HOME, so a repair agent reads his checkouts and logins (#1761)", () => {
    const { run, sudo, placed } = switching({ runners: [...Array.from({ length: PC_RUNNER_COUNT }, (_, at) => pcRunner(`${HOST}-${at + 1}`)), pcRunner(`${HOST}-reconcile`, "online", false, ["pc-reconcile"])] });

    expect(run("pc").status).toBe(0);
    const installs = sudo().filter((call) => call.includes("config.sh"));
    expect(installs).toEqual([expect.stringMatching(new RegExp(`^-u ${OWNER_USER} bash -c mkdir -p ${REPAIR_DIR} && .*--name '${HOST}-repair' --labels ${REPAIR_RUNNER} >`))]);
    expect(sudo()).toContain(`bash -c cd ${REPAIR_DIR} && ./bin/installdependencies.sh >/dev/null && ./svc.sh install ${OWNER_USER} >/dev/null`);
    expect(placed(`${REPAIR_DIR}/.path`).trim().split(":")[0]).toBe(`${homedir()}/.agents/skills/bin`);
    expect(placed(`${REPAIR_DIR}/.env`)).not.toMatch(/^HOME=|ACTIONS_RUNNER_HOOK/m);

    const before = sudo().length;
    expect(run("pc").status).toBe(0);
    expect(sudo().slice(before).filter((call) => call.includes("config.sh") || call.includes(`${HOST}-repair.service`))).toEqual([]);
  });

  it("takes the repair runner away when the repo goes back to GitHub's runners, so no stuck mark there hires one (#1761)", () => {
    const { run, sudo } = switching({ variable: "pc", runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-repair`, "online", false, [REPAIR_RUNNER])] });

    const result = run("github");

    expect(result.stdout).toContain(", its repair runner taken away");
    expect(sudo()).toContain(`bash -c cd ${REPAIR_DIR} && ./svc.sh stop >/dev/null && ./svc.sh uninstall >/dev/null`);
    expect(sudo()).toContain(`-u ${OWNER_USER} bash -c cd ${REPAIR_DIR} && ./config.sh remove --token 'GONE' >/dev/null`);
  });

  it("takes away a repair runner whose service is gone from this PC by removing its registration, since there is nothing here to stop (#1794)", () => {
    const { run, runners } = switching({ variable: "pc", runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-repair`, "offline", false, [REPAIR_RUNNER])], unitless: [`${HOST}-repair`] });

    const result = run("github");

    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(", its repair runner taken away");
    expect(runners().map(({ name }) => name)).not.toContain(`${HOST}-repair`);
  });

  it("says so when the reconcile runner has not come online yet, since its jobs wait for it", () => {
    const { run } = switching({ runners: [pcRunner(`${HOST}-1`)], slowToStart: [`${HOST}-reconcile`] });

    expect(run("pc").stdout).toContain("; its reconcile runner is still starting");
  });

  it("reads a renamed repo by its current name, so its runners stay in the one folder that name gives", () => {
    const { runAs } = switching({ runners: [...Array.from({ length: PC_RUNNER_COUNT }, (_, at) => pcRunner(`${HOST}-${at + 1}`))] });

    expect(runAs("collod873/Old-Name", "pc").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, ${PC_RUNNER_COUNT} PC runners online\n`);
  });

  it("installs the PC runners a repo is missing, each its own service with its own home and temp, and labels them pc", () => {
    const { run, variable, sudo, placed } = switching({ userExists: false });

    const result = run("pc");

    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 4 PC runners online, 4 installed\n`);
    expect(variable()).toBe("pc");
    const calls = sudo();
    expect(calls[0]).toMatch(/useradd .*--groups docker ghrunner$/);
    expect(calls.join("\n")).toMatch(/node-v\d+\.\d+\.\d+-linux-x64\.tar\.xz/);
    for (let n = 1; n <= PC_RUNNER_COUNT; n += 1) {
      const dir = `/home/ghrunner/runners/collod873-Lumaria/${HOST}-${n}`;
      expect(calls.some((call) => call.includes(`cd ${dir} &&`) && call.includes(`--name '${HOST}-${n}' --labels pc >`))).toBe(true);
      expect(calls.some((call) => call.includes(`cd ${dir} &&`) && call.includes("svc.sh install ghrunner"))).toBe(true);
    }
    const dir = `/home/ghrunner/runners/collod873-Lumaria/${HOST}-2`;
    const env = placed(`${dir}/.env`).split("\n");
    expect(env).toEqual(expect.arrayContaining([`HOME=${dir}/home`, `ACTIONS_RUNNER_HOOK_JOB_STARTED=${dir}/clear.sh`, `ACTIONS_RUNNER_HOOK_JOB_COMPLETED=${dir}/clear.sh`, `pnpm_config_store_dir=${dir}/toolcache/pnpm-store`, `pnpm_config_cache_dir=${dir}/toolcache/pnpm-cache`, `COREPACK_HOME=${dir}/toolcache/corepack`]));
    expect(env.filter((line) => line.startsWith("CHECK_SLOTS")), "a runner's checks wait in the machine's one check line beside the owner's").toEqual([]);
  });

  it("lets ghrunner linger and points each PC runner's jobs at its user manager, so a job's systemd-run --user scope can cap a browser's memory", () => {
    const { run, sudo, placed } = switching();

    expect(run("pc").status).toBe(0);
    expect(sudo()).toContain("bash -c [ -e /var/lib/systemd/linger/ghrunner ] || loginctl enable-linger ghrunner");
    expect(placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/.env`).split("\n")).toContain("XDG_RUNTIME_DIR=/run/user/1001");
  });

  it("puts ghrunner in the kvm group wherever the machine has one, so an Android emulator a job boots can use KVM", () => {
    const { run, sudo } = switching();

    expect(run("pc").status).toBe(0);
    expect(sudo()).toContain("bash -c ! getent group kvm >/dev/null || id -nG ghrunner | grep -qw kvm || usermod -aG kvm ghrunner");
  });

  it("gives each PC runner its own temp folder short enough that a socket a job opens under it fits Linux's 107 characters, however long the repo's name", () => {
    const { run, placed } = switching({ userExists: false });
    run("pc");

    const temps = Array.from({ length: PC_RUNNER_COUNT }, (_, at) => /^TMPDIR=(.+)$/m.exec(placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-${at + 1}/.env`))?.[1] ?? "");

    expect(new Set(temps).size).toBe(PC_RUNNER_COUNT);
    for (const temp of temps) {
      expect(temp).not.toContain("Lumaria");
      expect(`${temp}/runs-1001/0d5ca037/tsx-1001/4194304.pipe`.length).toBeLessThanOrEqual(SOCKET_PATH_MAX);
    }
  });

  it("installs only the PC runners a repo lacks, so a repo with two asked for four gains the other two", () => {
    const { run, sudo } = switching({ runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-2`)] });

    expect(run("pc", "4").stdout).toContain(", 2 installed");
    expect(sudo().filter((call) => call.includes("config.sh")).map((call) => /--name '([^']+)'/.exec(call)?.[1])).toEqual([...[3, 4].map((n) => `${HOST}-${n}`), `${HOST}-reconcile`, `${HOST}-repair`]);
  });

  it("installs again a PC runner GitHub lists whose service is gone from this PC, so a setup cut short leaves no runner the next run cannot start (#1794)", () => {
    const { run, sudo, variable } = switching({ runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-2`, "offline"), pcRunner(`${HOST}-3`), pcRunner(`${HOST}-4`), pcRunner(`${HOST}-reconcile`, "online", false, ["pc-reconcile"]), pcRunner(`${HOST}-repair`, "online", false, [REPAIR_RUNNER])], unitless: [`${HOST}-2`] });

    const result = run("pc", "4");

    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 4 PC runners online, 1 installed\n`);
    expect(variable()).toBe("pc");
    const installs = sudo().filter((call) => call.includes("config.sh"));
    expect(installs.map((call) => /--name '([^']+)'/.exec(call)?.[1])).toEqual([`${HOST}-2`]);
    expect(installs[0]).toContain("rm -f .runner .credentials .credentials_rsaparams && ./config.sh");
  });

  it("removes the registration of a PC runner no longer asked for whose service is gone from this PC, since there is nothing here to turn off (#1794)", () => {
    const { run, runners } = switching({ runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-2`, "offline"), pcRunner(`${HOST}-reconcile`, "online", false, ["pc-reconcile"]), pcRunner(`${HOST}-repair`, "online", false, [REPAIR_RUNNER])], unitless: [`${HOST}-2`] });

    const result = run("pc", "1");

    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 1 PC runners online, 1 turned off\n`);
    expect(runners().map(({ name }) => name)).not.toContain(`${HOST}-2`);
  });

  it("keeps only as many PC runners as asked, turning the rest off for good and letting a mid-job one finish first", () => {
    const { run, sudo } = switching({ runners: [...Array.from({ length: 6 }, (_, at) => pcRunner(`${HOST}-${at + 1}`, "online", at === 2))] });
    const unit = (n: number) => `actions.runner.collod873-Lumaria.${HOST}-${n}.service`;

    const result = run("pc", "1");

    expect(result.stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 1 PC runners online, 5 turned off, 1 once its job ends\n`);
    const calls = sudo();
    expect(calls.filter((call) => call.includes("systemctl disable"))).toEqual([2, 3, 4, 5, 6].map((n) => `bash -c systemctl disable --quiet ${n === 3 ? "" : "--now "}${unit(n)}`));
    expect(calls.filter((call) => call.includes("svc.sh start") && !call.includes(`${HOST}-repair`))).toHaveLength(2);
    expect(calls.some((call) => call.includes(`systemctl enable --quiet ${unit(1)}`))).toBe(true);
  });

  it("restarts a PC runner only when its setup changed, so a flip never kills a job it is running", () => {
    const { run, sudo } = switching();
    run("pc");
    const before = sudo().length;

    run("pc");

    const again = sudo().slice(before);
    expect(again.filter((call) => call.includes("svc.sh start"))).toHaveLength(PC_RUNNER_COUNT + 1);
    expect(again.filter((call) => call.includes("svc.sh stop"))).toEqual([]);
  });

  it("starts and ends every job on a cleared home, temp and workspace with its runner's Postgres gone, as GitHub's fresh runner does, so no job reads what the last one left and no Compose database outlives the folder it ran from, while killing nothing outside its runner's service", () => {
    const { run, placed } = switching();
    run("pc");
    const runnerDir = scratch("pc-runner-");
    const hook = join(runnerDir, "clear.sh");
    writeFileSync(hook, placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/clear.sh`));
    chmodSync(hook, 0o755);
    const removed = join(runnerDir, "removed");
    const temp = scratch("pc-temp-");
    const composed = [
      `0rphan\t${join(temp, "spec-worktrees-x", "2060", "slice")}`,
      `0ldtree\t${join(runnerDir, "_work", "Mezzanine", "Mezzanine", "tree")}`,
      `0wner\t/home/collin/Claude Projects/Mezzanine`,
    ].join("\\n");
    script(join(runnerDir, "bin", "docker"), `case $1 in\n  ps) if [[ $* == *"name=^database-collod873-Lumaria-${HOST}-1$"* ]]; then printf 'c0ffee\\n'; elif [[ $* == *working_dir* ]]; then printf '${composed}\\n'; fi ;;\n  rm) printf '%s\\n' "$*" >>"${removed}" ;;\nesac\n`);
    writeFileSync(join(runnerDir, ".env"), `HOME=${join(runnerDir, "home")}\nTMPDIR=${temp}\n`);
    const left = { HOME: join(runnerDir, "home"), TMPDIR: temp, GITHUB_WORKSPACE: join(runnerDir, "_work", "Lumaria", "Lumaria") };
    const env = { ...left, PATH: `${join(runnerDir, "bin")}:${process.env.PATH}` };
    for (const dir of Object.values(left)) {
      mkdirSync(join(dir, ".claude", "projects"), { recursive: true });
      writeFileSync(join(dir, ".claude", "projects", "memory.md"), "the last ticket's notes");
    }

    expect(execute(hook, runnerDir, env).status).toBe(0);
    for (const dir of Object.values(left)) expect(readdirSync(dir), dir).toEqual([]);
    expect(readFileSync(removed, "utf8").split("\n")).toEqual(
      expect.arrayContaining(["rm --force c0ffee", "rm --force --volumes 0rphan", "rm --force --volumes 0ldtree"]),
    );
    expect(readFileSync(removed, "utf8")).not.toContain("0wner");

    const neighbour = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    expect(execute(hook, runnerDir, env).status).toBe(0);
    expect(() => process.kill(neighbour.pid ?? 0, 0)).not.toThrow();
    neighbour.kill("SIGKILL");

    const outside = execute(hook, runnerDir, { ...env, HOME: "/home/collin" });
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain("/home/collin is outside this runner");

    const sharedTemp = execute(hook, runnerDir, { ...env, TMPDIR: "/tmp" });
    expect(sharedTemp.status).toBe(1);
    expect(sharedTemp.stderr).toContain("/tmp is outside this runner");
  });

  it("gives a mid-job PC runner its new setup at its job's end, by starting its service for one job at a time, so no job is killed and no one runs this again", () => {
    const { run, sudo, placed } = switching({ runners: [pcRunner(`${HOST}-1`, "online", true), pcRunner(`${HOST}-2`)] });
    const unit = `actions.runner.collod873-Lumaria.${HOST}-1.service`;
    const dropIn = `/etc/systemd/system/${unit}.d/pc-runner.conf`;

    const result = run("pc");

    expect(result.stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 2 PC runners online; ${HOST}-1 take the new setup when their job ends\n`);
    expect(sudo().filter((call) => call.includes(`${HOST}-1 && `) && call.includes("svc.sh"))).toEqual([]);
    const placedAt = sudo().findIndex((call) => call.includes(`mv ${dropIn}.next`));
    const reloadedAt = sudo().findIndex((call) => call.includes("daemon-reload") && call.includes(`enable --quiet ${unit}`));
    expect(placedAt).toBeGreaterThanOrEqual(0);
    expect(reloadedAt).toBeGreaterThan(placedAt);
    expect(placed(dropIn)).toContain("ACTIONS_RUNNER_INPUT_ONCE=true");
    expect(placed(dropIn)).toMatch(/^Restart=always$/m);
    expect(placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/.env`).split("\n")).toContain("PIPELINE_JOB_OOMSCOREADJ=0");
  });

  it("leaves a PC runner alone when run again while the job it took the new setup under is still going", () => {
    const { run, sudo } = switching({ runners: [pcRunner(`${HOST}-1`, "online", true), pcRunner(`${HOST}-2`)] });
    run("pc");
    const before = sudo().length;

    expect(run("pc").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 2 PC runners online\n`);
    expect(sudo().slice(before).filter((call) => call.includes(`${HOST}-1`) && /svc\.sh|systemctl/.test(call))).toEqual([]);
  });

  it("keeps a PC runner turned off mid-job from starting again once its job ends", () => {
    const { run, sudo, placed, jobStarted } = switching();
    const unit = `actions.runner.collod873-Lumaria.${HOST}-2.service`;
    run("pc");
    jobStarted(`${HOST}-2`);
    const before = sudo().length;

    expect(run("pc", "1").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 1 PC runners online, 3 turned off, 1 once its job ends\n`);
    const calls = sudo().slice(before);
    expect(calls).toContain(`bash -c systemctl disable --quiet ${unit}`);
    expect(calls.filter((call) => call.includes(`${HOST}-2 && `) && call.includes("svc.sh"))).toEqual([]);
    expect(placed(`/etc/systemd/system/${unit}.d/pc-runner.conf`)).toMatch(new RegExp(`^ExecCondition=.*is-enabled.* ${unit.replaceAll(".", "\\.")}$`, "m"));
  });

  it("names a PC runner turned off mid-job whose service predates one job at a time as taking jobs until stopped", () => {
    const { run } = switching({ runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-2`, "online", true)], manyJobs: [`${HOST}-2`] });

    expect(run("pc", "1").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 1 PC runners online, 1 turned off; ${HOST}-2 take jobs until stopped: run this again once they finish\n`);
  });

  it("leaves a mid-job PC runner whose service predates one job at a time on its old setup, rather than kill the job under it, and says it waits on this running again", () => {
    const { run, sudo, placed, jobsEnded } = switching({ runners: [pcRunner(`${HOST}-1`, "online", true), pcRunner(`${HOST}-2`)], manyJobs: [`${HOST}-1`] });
    const dropIn = `/etc/systemd/system/actions.runner.collod873-Lumaria.${HOST}-1.service.d/pc-runner.conf`;

    expect(run("pc").stdout).toContain(`; ${HOST}-1 kept their old setup mid-job, since it takes jobs until stopped: run this again once they finish`);
    expect(sudo().filter((call) => call.includes(`${HOST}-1 && `) && call.includes("svc.sh"))).toEqual([]);
    expect(() => placed(dropIn)).toThrow();
    jobsEnded();

    expect(run("pc").stdout).not.toContain("mid-job");
    expect(placed(dropIn)).toContain("Restart=always");
  });

  it("gives a runner stopped by hand its new setup at once, though GitHub still shows it mid-job", () => {
    const { run, placed } = switching({ runners: [pcRunner(`${HOST}-1`, "online", true), pcRunner(`${HOST}-2`)], stoppedByHand: [`${HOST}-1`] });

    expect(run("pc").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 2 PC runners online\n`);
    expect(placed(`/etc/systemd/system/actions.runner.collod873-Lumaria.${HOST}-1.service.d/pc-runner.conf`)).toContain("Restart=always");
  });

  it("counts a repo's PC runners online only once every one asked for is up, and says how many are still starting", () => {
    const { run } = switching({ runners: [...[1, 2, 3, 4].map((n) => pcRunner(`${HOST}-${n}`, "offline"))], slowToStart: [`${HOST}-3`, `${HOST}-4`] });

    expect(run("pc", "4").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 2 of 4 PC runners online, the rest still starting\n`);
  });

  it("keeps as many PC runners as are already online when no count is given, so a repo on four is not cut back to the default", () => {
    const { run, sudo } = switching({ runners: [...[1, 2, 3, 4].map((n) => pcRunner(`${HOST}-${n}`))] });

    expect(run("pc").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 4 PC runners online\n`);
    expect(sudo().filter((call) => call.includes("systemctl disable"))).toEqual([]);
  });

  it("gives every PC runner GitHub's current gh ahead of Ubuntu's, which lacks commands the closer runs", () => {
    const { run, sudo, placed } = switching();

    run("pc");

    expect(sudo().join("\n")).toMatch(/github\.com\/cli\/cli\/releases\/download\/v\d+\.\d+\.\d+\/gh_[\d.]+_linux_amd64\.tar\.gz/);
    const path = placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/.path`).trim().split(":");
    expect(path.indexOf("/home/ghrunner/gh/bin")).toBeGreaterThanOrEqual(0);
    expect(path.indexOf("/home/ghrunner/gh/bin")).toBeLessThan(path.indexOf("/usr/bin"));
  });

  it("gives every PC runner the pinned uv ahead of /usr/local/bin, since agent-hooks' Python setup runs uv pip install and a hand-copied uv never updates", () => {
    const { run, sudo, placed } = switching();

    run("pc");

    expect(sudo().join("\n")).toContain("https://github.com/astral-sh/uv/releases/download/0.11.32/uv-x86_64-unknown-linux-gnu.tar.gz");
    const path = placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/.path`).trim().split(":");
    expect(path.indexOf("/home/ghrunner/uv/bin")).toBeGreaterThanOrEqual(0);
    expect(path.indexOf("/home/ghrunner/uv/bin")).toBeLessThan(path.indexOf("/usr/local/bin"));
  });

  it("gives every PC runner the pinned Railway CLI ahead of /usr/local/bin, since railway-vars, prod-logs and deploy-wait run bare railway (workout-tracker#867)", () => {
    const { run, sudo, placed } = switching();

    run("pc");

    expect(sudo().join("\n")).toContain("https://github.com/railwayapp/cli/releases/download/v5.77.0/railway-v5.77.0-x86_64-unknown-linux-musl.tar.gz");
    const path = placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/.path`).trim().split(":");
    expect(path.indexOf("/home/ghrunner/railway/bin")).toBeGreaterThanOrEqual(0);
    expect(path.indexOf("/home/ghrunner/railway/bin")).toBeLessThan(path.indexOf("/usr/local/bin"));
  });

  it("sets earlyoom and each runner's jobs so the process using the most memory is killed when memory runs out, whether or not it is a runner's job, never the PC's own services, so a rebuilt PC gets the same order", () => {
    const { run, sudo, placed } = switching();

    run("pc");

    const args = placed("/etc/default/earlyoom");
    expect(args).not.toMatch(/--prefer/);
    expect(args).toContain("--avoid ^(systemd|wslmon|dbus-daemon|earlyoom|cron)$");
    expect(placed(`/home/ghrunner/runners/collod873-Lumaria/${HOST}-1/.env`).split("\n")).toContain("PIPELINE_JOB_OOMSCOREADJ=0");
    expect(sudo().some((call) => call.includes("apt-get install") && call.includes("earlyoom"))).toBe(true);
    expect(sudo().some((call) => call.includes("restart earlyoom"))).toBe(true);
    const before = sudo().length;

    run("pc");

    expect(sudo().slice(before).filter((call) => call.includes("restart earlyoom"))).toEqual([]);
  });

  it("caps no PC runner's memory or CPU, so a check holding the machine's one check slot runs as the owner's does, on every core", () => {
    const { run, placed } = switching();

    run("pc");

    expect(() => placed("/etc/systemd/system/pc-runners.slice")).toThrow();
    const dropIn = placed(`/etc/systemd/system/actions.runner.collod873-Lumaria.${HOST}-1.service.d/pc-runner.conf`).split("\n");
    expect(dropIn.filter((line) => /^(Slice|AllowedCPUs|CPUWeight|MemoryMax|MemoryMin|MemorySwapMax)=/.test(line))).toEqual([]);
  });

  it("turns off the quick runners the quick lane left, so a repo keeps only its PC runners", () => {
    const quick = [1, 2].map((n) => pcRunner(`${HOST}-quick-${n}`, "online", false, ["pc-quick"]));
    const { run, sudo } = switching({ runners: [...Array.from({ length: PC_RUNNER_COUNT }, (_, at) => pcRunner(`${HOST}-${at + 1}`)), pcRunner(`${HOST}-reconcile`, "online", false, ["pc-reconcile"]), pcRunner(`${HOST}-repair`, "online", false, [REPAIR_RUNNER]), ...quick] });

    expect(run("pc").stdout).toBe(`runner: ${REPO} runs on this PC from its next job, 4 PC runners online, 2 turned off\n`);
    expect(sudo().filter((call) => call.includes("systemctl disable"))).toEqual([1, 2].map((n) => `bash -c systemctl disable --quiet --now actions.runner.collod873-Lumaria.${HOST}-quick-${n}.service`));
    expect(sudo().filter((call) => call.includes("config.sh"))).toEqual([]);
  });

  it("leaves a repo where it was when no PC runner comes online, so no job queues for a PC that never takes it", () => {
    const { run, variable } = switching({ runners: [pcRunner(`${HOST}-1`, "offline"), pcRunner(`${HOST}-2`, "offline")], startsOnline: false });

    const result = run("pc");

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^runner: no PC runner of collod873\/Lumaria came online/);
    expect(variable()).toBeUndefined();
  });

  it("refuses a public repo, whose PRs from anyone would run on this PC", () => {
    const { run, variable, sudo } = switching({ isPrivate: false });

    const result = run("pc");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is public");
    expect(variable()).toBeUndefined();
    expect(sudo()).toEqual([]);
  });

  it("sends a repo's next jobs back to GitHub's runners, and says so when they already go there", () => {
    const { run, variable } = switching({ variable: "pc" });

    expect(run("github").stdout).toMatch(/^runner: collod873\/Lumaria runs on GitHub's runners from its next job/);
    expect(variable()).toBeUndefined();
    expect(run("github").stdout).toBe(`runner: ${REPO} already runs on GitHub's runners, 0 PC runners stopped\n`);
  });

  it("stops the repo's idle PC runners when it goes back to GitHub, leaving one mid-job to finish", () => {
    const { run, sudo } = switching({ variable: "pc", runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-2`, "online", true), pcRunner(`${HOST}-quick-1`, "online", false, ["pc-quick"]), pcRunner("imac-1")] });

    const result = run("github");

    expect(result.stdout).toContain("2 PC runners stopped, 1 still mid-job");
    expect(sudo()).toEqual([`${HOST}-1`, `${HOST}-quick-1`].map((name) => `bash -c cd /home/ghrunner/runners/collod873-Lumaria/${name} && ./svc.sh stop >/dev/null`));
  });

  it("says where a repo's jobs run without changing it", () => {
    const { run, gh } = switching({ variable: "pc", runners: [pcRunner(`${HOST}-1`), pcRunner(`${HOST}-2`, "offline")] });

    expect(run().stdout).toBe(`runner: ${REPO} runs on this PC, 1 of 2 PC runners online\n`);
    expect(gh().filter((call) => /variable (set|delete)/.test(call))).toEqual([]);
  });
});

describe("the machine's jobs run where the repo's switch says", () => {
  it("runs every job of the machine's workflows on the repo's runners, the PC's when it is switched there, with reconcile on its own PC runner, since on GitHub's its seconds on every ticket event each bill a minute and among the builders it queued behind them, and a repair or a session build on the owner's own (#1659, #1626, #1761)", () => {
    for (const file of ["tickets.yml", "specs.yml", "enrol.yml"]) {
      for (const [name, job] of Object.entries(workflowJobs(file))) expect(job["runs-on"], `${file} ${name}`).toBe(file === "tickets.yml" && name === "reconcile" ? "${{ vars.CI_RUNNER == 'pc' && 'pc-reconcile' || 'ubuntu-latest' }}" : file === "tickets.yml" && (name === "repair" || name === "session") ? REPAIR_RUNNER : PC_RUNS_ON);
    }
  });
});
