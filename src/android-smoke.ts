import { type ExecFileSyncOptions, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { applicationId, Refused } from "./android-app.ts";
import { emailChoice, hasInternet, type Screen, type ScreenNode, screenNodes, shownText, whereIs } from "./android-screen.ts";
import { typeUntilTaken } from "./android-typing.ts";
import { markSmoked } from "./smoke-receipt.ts";

const AVD = "android-smoke";
const IMAGE = "system-images;android-35;google_apis_playstore;x86_64";
const BUNDLETOOL_VERSION = "1.18.3";
const BUNDLETOOL_SHA256 = "a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29";
const BUNDLETOOL_URL = `https://github.com/google/bundletool/releases/download/${BUNDLETOOL_VERSION}/bundletool-all-${BUNDLETOOL_VERSION}.jar`;
const THROWAWAY_PASSWORD = "android-smoke";
const SIX_DIGITS = /^\d{6}$/;
const SECONDS = 1000;
const BOOT_WITHIN = 240 * SECONDS;
const ONLINE_WITHIN = 90 * SECONDS;
const LOGIN_WITHIN = 90 * SECONDS;
const CODE_WITHIN = 45 * SECONDS;
const HOME_WITHIN = 60 * SECONDS;
const CRASH_WATCH = 10 * SECONDS;
const WHOLE_RUN = 15 * 60 * SECONDS;
const CLEAR_KEYS = 40;
const LINE = 200;

export interface Smoke {
  aab: string;
  homeTab: string;
  reviewer: number;
  out?: string | undefined;
}

interface Reviewer {
  email: string;
  code: string;
}

interface Shown {
  xml: string;
  nodes: ScreenNode[];
}

function reviewerFrom({ REVIEWER_EMAILS: emails, REVIEWER_SIGN_IN_CODE: code = "" }: NodeJS.ProcessEnv, position: number): Reviewer {
  if (!emails) throw new Refused("REVIEWER_EMAILS is not set: add it as a repository secret, so the smoke test can sign in");
  const email = emails.split(",")[position - 1]?.trim();
  if (!email) throw new Refused(`REVIEWER_EMAILS names no reviewer ${position}: it is a comma separated list of addresses`);
  if (!SIX_DIGITS.test(code)) throw new Refused("REVIEWER_SIGN_IN_CODE is not set to six digits: add it as a repository secret");
  return { email, code };
}

function requireKvm(): void {
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
  } catch {
    throw new Refused(`/dev/kvm is not usable by ${userInfo().username}, so no emulator can boot: add that user to the kvm group and restart its runners`);
  }
}

const attempt = <Value>(run: () => Value): Value | null => {
  try {
    return run();
  } catch {
    return null;
  }
};

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const listenOn = (port: number) =>
  new Promise<number | null>((answer) => {
    const probe = createServer();
    probe.once("error", () => answer(null));
    probe.listen(port, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => answer(typeof address === "object" ? (address?.port ?? null) : null));
    });
  });

async function freePorts() {
  const adbPort = await listenOn(0);
  for (let consolePort = 5600; consolePort < 5680; consolePort += 2) {
    if ((await listenOn(consolePort)) && (await listenOn(consolePort + 1))) return { adbPort, consolePort };
  }
  throw new Refused("no free emulator port between 5600 and 5680");
}

export async function smoke({ aab: bundleFile, homeTab, reviewer: position, out: outDir }: Smoke): Promise<void> {
  const aab = resolve(bundleFile);
  if (!existsSync(aab)) throw new Refused(`${aab} does not exist`);
  const reviewer = reviewerFrom(process.env, position);
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Refused("ANDROID_HOME is not set: point it at an Android SDK");
  const app = applicationId();
  requireKvm();

  const out = resolve(outDir ?? mkdtempSync(join(tmpdir(), "android-smoke-out-")));
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "android-smoke-"));
  const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin") : undefined;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [javaBin, process.env.PATH].filter(Boolean).join(delimiter),
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    ANDROID_AVD_HOME: join(work, "avd"),
  };
  const tools = {
    sdkmanager: join(sdk, "cmdline-tools", "latest", "bin", "sdkmanager"),
    avdmanager: join(sdk, "cmdline-tools", "latest", "bin", "avdmanager"),
    emulator: join(sdk, "emulator", "emulator"),
    adb: join(sdk, "platform-tools", "adb"),
  };
  const sh = (command: string, args: string[], options: ExecFileSyncOptions = {}) =>
    String(execFileSync(command, args, { env, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...options }) ?? "");

  let emulator: ChildProcess | null = null;
  let serial: string | null = null;

  const adb = (args: string[], options: ExecFileSyncOptions = {}) => sh(tools.adb, ["-s", serial ?? "", ...args], { timeout: 60 * SECONDS, ...options });
  const tryAdb = (args: string[]) => attempt(() => adb(args, { timeout: 20 * SECONDS }));

  function stopEmulator(): void {
    if (serial) tryAdb(["emu", "kill"]);
    emulator?.kill("SIGKILL");
    if (env.ANDROID_ADB_SERVER_PORT) attempt(() => sh(tools.adb, ["kill-server"], { timeout: 10 * SECONDS }));
    rmSync(work, { recursive: true, force: true });
  }

  function snapshot(name: string, shown: Shown | null): void {
    const picture = attempt(() => execFileSync(tools.adb, ["-s", serial ?? "", "exec-out", "screencap", "-p"], { env, timeout: 60 * SECONDS, maxBuffer: 64 * 1024 * 1024 }));
    if (picture) writeFileSync(join(out, `${name}.png`), picture);
    if (shown) writeFileSync(join(out, `${name}.xml`), shown.xml);
  }

  function refusal(why: string, shown: Shown | null = null): Refused {
    if (serial) {
      snapshot("failed", shown);
      const log = tryAdb(["logcat", "-d", "-b", "main,system,crash"]);
      if (log) writeFileSync(join(out, "logcat.txt"), log);
    }
    const evidence = ` (evidence in ${out})`;
    return new Refused(`${why.slice(0, LINE - evidence.length - "android-release: ".length)}${evidence}`);
  }

  function installSdkParts(): void {
    const missing = (
      [
        [tools.emulator, "emulator"],
        [tools.adb, "platform-tools"],
        [join(sdk as string, ...IMAGE.split(";"), "system.img"), IMAGE],
      ] as const
    ).filter(([file]) => !existsSync(file));
    if (missing.length === 0) return;
    if (!existsSync(tools.sdkmanager)) throw new Refused(`${tools.sdkmanager} is missing, so the emulator cannot be installed`);
    sh(tools.sdkmanager, ["--install", ...missing.map(([, name]) => name)], { input: "y\n".repeat(50), stdio: ["pipe", "ignore", "inherit"] });
  }

  async function bundletool(): Promise<string> {
    const jar = join(sdk as string, "bundletool", `bundletool-all-${BUNDLETOOL_VERSION}.jar`);
    const matches = () => createHash("sha256").update(readFileSync(jar)).digest("hex") === BUNDLETOOL_SHA256;
    if (existsSync(jar) && matches()) return jar;
    const response = await fetch(BUNDLETOOL_URL);
    if (!response.ok) throw new Refused(`downloading bundletool: ${response.status}`);
    mkdirSync(dirname(jar), { recursive: true });
    writeFileSync(jar, Buffer.from(await response.arrayBuffer()));
    if (!matches()) throw new Refused(`${BUNDLETOOL_URL} does not match its pinned SHA-256`);
    return jar;
  }

  async function universalApk(): Promise<string> {
    const keystore = join(work, "throwaway.jks");
    const password = ["-storepass", THROWAWAY_PASSWORD, "-keypass", THROWAWAY_PASSWORD];
    sh("keytool", ["-genkeypair", "-keystore", keystore, ...password, "-alias", "smoke", "-keyalg", "RSA", "-keysize", "2048", "-validity", "1", "-dname", "CN=android-smoke"]);
    const apks = join(work, "app.apks");
    const key = ["--ks", keystore, "--ks-pass", `pass:${THROWAWAY_PASSWORD}`, "--ks-key-alias", "smoke", "--key-pass", `pass:${THROWAWAY_PASSWORD}`];
    sh("java", ["-jar", await bundletool(), "build-apks", "--bundle", aab, "--output", apks, "--mode", "universal", ...key]);
    sh("jar", ["xf", apks, "universal.apk"], { cwd: work });
    return join(work, "universal.apk");
  }

  async function boot(): Promise<void> {
    const { adbPort, consolePort } = await freePorts();
    env.ANDROID_ADB_SERVER_PORT = String(adbPort);
    mkdirSync(env.ANDROID_AVD_HOME as string, { recursive: true });
    const made = sh(tools.avdmanager, ["create", "avd", "--force", "--name", AVD, "--package", IMAGE, "--device", "pixel_7"], { input: "no\n" });
    if (!existsSync(join(env.ANDROID_AVD_HOME as string, `${AVD}.ini`))) throw new Refused(`avdmanager made no emulator: ${made.replaceAll(/\s+/g, " ")}`);
    sh(tools.adb, ["start-server"]);
    serial = `emulator-${consolePort}`;
    const log = openSync(join(out, "emulator.log"), "w");
    const flags = ["-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-gpu", "swiftshader_indirect", "-no-metrics"];
    emulator = spawn(tools.emulator, ["-avd", AVD, "-port", String(consolePort), ...flags], { env, stdio: ["ignore", log, log] });
    const deadline = Date.now() + BOOT_WITHIN;
    while (Date.now() < deadline) {
      if (emulator.exitCode !== null) throw refusal("the emulator quit while booting");
      if (tryAdb(["shell", "getprop", "sys.boot_completed"])?.trim() === "1") return;
      await pause(2 * SECONDS);
    }
    throw refusal(`the emulator did not boot within ${BOOT_WITHIN / SECONDS}s`);
  }

  async function online(): Promise<void> {
    const deadline = Date.now() + ONLINE_WITHIN;
    while (Date.now() < deadline) {
      if (hasInternet(tryAdb(["shell", "dumpsys", "connectivity"]) ?? "")) return;
      await pause(SECONDS);
    }
    throw refusal(`the emulator had no internet within ${ONLINE_WITHIN / SECONDS}s, so the app was never opened`);
  }

  function settle(): void {
    for (const scale of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) {
      tryAdb(["shell", "settings", "put", "global", scale, "0"]);
    }
    tryAdb(["shell", "settings", "put", "system", "screen_off_timeout", "2147483647"]);
    tryAdb(["shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
    tryAdb(["shell", "wm", "dismiss-keyguard"]);
  }

  function screen(): Shown | null {
    if (tryAdb(["shell", "uiautomator", "dump", "/sdcard/window.xml"]) === null) return null;
    const xml = tryAdb(["exec-out", "cat", "/sdcard/window.xml"]);
    return xml?.includes("<hierarchy") ? { xml, nodes: screenNodes(xml) } : null;
  }

  function crashed(): boolean {
    if (tryAdb(["logcat", "-b", "crash", "-d"])?.includes(app)) return true;
    return !tryAdb(["shell", "pidof", app])?.trim();
  }

  const tap = ({ x, y }: { x: number; y: number }) => adb(["shell", "input", "tap", String(x), String(y)]);

  async function reach(wanted: Screen, within: number, what: string): Promise<Shown> {
    const deadline = Date.now() + within;
    let shown: Shown | null = null;
    while (Date.now() < deadline) {
      if (crashed()) throw refusal(`the app crashed before ${what}`, shown);
      shown = screen() ?? shown;
      const at = shown ? whereIs(shown.nodes, homeTab) : "loading";
      if (at === "unreachable") throw refusal(`the app shows its offline page instead of ${what}: the shell loads nothing`, shown);
      if (at === "code-refused") throw refusal("the fixed sign-in code was refused: reviewer sign-in is off or REVIEWER_SIGN_IN_CODE is stale (bin/seed-reviewers)", shown);
      if (shown && at === wanted) return shown;
      const choice = shown && emailChoice(shown.nodes);
      if (at === "login-choice" && choice) tap(choice);
      await pause(1.5 * SECONDS);
    }
    throw refusal(`no ${what} within ${within / SECONDS}s; the screen said: ${(shown && shownText(shown.nodes)) || "nothing"}`, shown);
  }

  async function typeInto(first: Shown, asked: Screen, text: string, what: string): Promise<void> {
    const taken = await typeUntilTaken({
      first: first.nodes,
      asked,
      homeTab,
      text,
      type: async (field) => {
        tap(field);
        await pause(SECONDS);
        adb(["shell", "input", "keyevent", "KEYCODE_MOVE_END", ...Array<string>(CLEAR_KEYS).fill("KEYCODE_DEL")]);
        adb(["shell", "input", "text", text]);
        await pause(SECONDS / 2);
      },
      enter: () => void adb(["shell", "input", "keyevent", "KEYCODE_ENTER"]),
      read: () => screen()?.nodes ?? null,
      settle: () => pause(3 * SECONDS),
    });
    if (!taken) throw refusal(`typing ${what} into its field did not take`, screen());
  }

  async function signIn(): Promise<void> {
    installSdkParts();
    const apk = await universalApk();
    await boot();
    await online();
    settle();
    adb(["install", "-r", apk], { timeout: 180 * SECONDS });
    adb(["shell", "pm", "grant", app, "android.permission.POST_NOTIFICATIONS"]);
    adb(["logcat", "-c", "-b", "all"]);
    adb(["shell", "am", "start", "-W", "-n", `${app}/.MainActivity`]);
    const login = await reach("login", LOGIN_WITHIN, "the login screen");
    snapshot("1-login", login);
    await typeInto(login, "login", reviewer.email, "the email");
    const code = await reach("code", CODE_WITHIN, "the code screen");
    await typeInto(code, "code", reviewer.code, "the code");
    snapshot("2-home", await reach("home", HOME_WITHIN, `the ${homeTab} screen`));
    await pause(CRASH_WATCH);
    if (crashed()) throw refusal(`the app crashed on ${homeTab}`);
  }

  process.on("exit", stopEmulator);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(130));
  setTimeout(() => {
    console.error(`android-release: ${refusal(`the whole run passed ${WHOLE_RUN / 60 / SECONDS} minutes`).message}`);
    process.exit(1);
  }, WHOLE_RUN).unref();

  await signIn();
  markSmoked(aab, readFileSync(aab));
  console.log(`✓ the bundle opened ${app} and signed in as far as ${homeTab}`);
}
