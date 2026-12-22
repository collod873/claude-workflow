import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BIN, execute, plant, scratch, type Run } from "./scenarios.ts";
import { declarePart } from "./part-files.ts";

export function releasing() {
  const app = scratch("android-release-");
  plant(app, "android/app/build.gradle", 'android {\n  defaultConfig {\n    applicationId "com.example.app"\n  }\n}\n');
  const aab = join(app, "app-release.aab");
  writeFileSync(aab, "the bundle that was built");
  const run = (args: string[], env: Record<string, string> = {}): Run =>
    execute(join(BIN, "android-release"), app, { REVIEWER_EMAILS: "", REVIEWER_SIGN_IN_CODE: "", PLAY_SERVICE_ACCOUNT: "", ANDROID_HOME: "", ANDROID_SDK_ROOT: "", ...env }, args);
  return {
    smoke: (env: Record<string, string> = {}) => run(["smoke", "--aab", aab, "--home-tab", "Home", "--reviewer", "2"], env),
    upload: (env: Record<string, string> = {}) => run(["upload", "--aab", aab], env),
    smoked: (bundle: string) => writeFileSync(`${aab}.smoked`, `${createHash("sha256").update(bundle).digest("hex")}\n`),
  };
}

declarePart({
  part: { name: "bin/android-release", file: "bin/android-release", stops: "https://github.com/collod873/Workout-Tracker/issues/1077" },
  scenarios: [
    { label: "keeping the bundle when there is no Play account", run: () => releasing().upload() },
    { label: "refusing to smoke test with no reviewer", run: () => releasing().smoke() },
  ],
});
