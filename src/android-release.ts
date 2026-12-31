import { parseArgs } from "node:util";
import { Refused } from "./android-app.ts";
import { smoke } from "./android-smoke.ts";
import { playScreenshots } from "./play-screenshots.ts";
import { playUpload } from "./play-upload.ts";

const USAGE = `Usage: android-release smoke  --aab <file> --home-tab <name> --reviewer <n> [--out <dir>]
       android-release upload --aab <file> [--track internal] [--status draft]
       android-release screenshots --package <id> --language <code> --dir <folder>

The release steps of an Android app. android-release.yml runs smoke and upload from the app's
checkout, for the package android/app/build.gradle names as applicationId; screenshots is run by
hand, from anywhere, for the package it is given.

smoke proves the bundle opens the app's site and signs in on an Android 15 emulator, then writes
<file>.smoked, the bundle's SHA-256. It turns the bundle into one APK with bundletool under a
throwaway key, boots a fresh emulator on its own adb server, opens the app, signs in as the
reviewer at position <n> of REVIEWER_EMAILS with REVIEWER_SIGN_IN_CODE, waits for a greeting beside
the <name> tab and watches for a crash. The app takes that code only while reviewer sign-in is on.
Needs /dev/kvm, ANDROID_HOME, and java, keytool and jar from JAVA_HOME or PATH.

upload sends the bundle to a Play track through the Play Developer API, and refuses one smoke has
not passed. With no PLAY_SERVICE_ACCOUNT (the service account key's JSON) it uploads nothing and
says so. Play refuses any status but draft until the app has passed its first review.

screenshots replaces the phone screenshots of one language (such as en-US) on the app's Play listing
with every .png in <folder>, in name order. Tablet shots, the feature graphic, the icon and other
languages stay as they are. It checks every image before it touches the listing: 2 to 8 PNGs, no
alpha channel, sides 320 to 3840 px, the long side at most twice the short. It reads
PLAY_SERVICE_ACCOUNT too, and that account needs "Manage store presence" on the app in Play Console
(Users and permissions) beside its release rights; without it Play refuses with a 403 and the
listing stays as it was.`;

async function main(): Promise<void> {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      aab: { type: "string" },
      out: { type: "string" },
      "home-tab": { type: "string" },
      reviewer: { type: "string" },
      track: { type: "string", default: "internal" },
      status: { type: "string", default: "draft" },
      package: { type: "string" },
      language: { type: "string" },
      dir: { type: "string" },
    },
  });
  const [step] = positionals;
  const { aab, out, "home-tab": homeTab, track, status, package: packageId, language, dir } = flags;
  const reviewer = Number(flags.reviewer);
  if (flags.help) return console.log(USAGE);
  if (step === "smoke" && aab && homeTab && Number.isInteger(reviewer) && reviewer > 0) return smoke({ aab, homeTab, reviewer, out });
  if (step === "upload" && aab) return playUpload({ aab, track, status });
  if (step === "screenshots" && packageId && language && dir) return playScreenshots({ packageId, language, dir });
  throw new Refused("name a step, smoke, upload or screenshots, with its flags: see --help");
}

try {
  await main();
  process.exit(0);
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.error(`android-release: ${error.message}`);
  process.exit(1);
}
