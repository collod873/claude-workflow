import { describe, expect, it } from "vitest";
import { listingOf, png, releasing, screenshotting } from "./android-release.part.ts";

const REVIEWERS = { REVIEWER_EMAILS: "owner@example.com,tech@example.com", REVIEWER_SIGN_IN_CODE: "482913" };
const ACCOUNT = { PLAY_SERVICE_ACCOUNT: "not a key" };

const PAIR = { "02-progress.png": png("progress"), "01-today.png": png("today") };
const RGBA = 6;
const GRAY_ALPHA = 4;

const numbered = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`${at}.png`, png(`${at}`)]));

describe("bin/android-release sends an app's bundle to Play only once it has signed in on an emulator", () => {
  it("fails the smoke test naming the reviewer secret that is missing, rather than skipping it", () => {
    const app = releasing();
    const refusals = [
      app.smoke(),
      app.smoke({ ...REVIEWERS, REVIEWER_EMAILS: "owner@example.com" }),
      app.smoke({ ...REVIEWERS, REVIEWER_SIGN_IN_CODE: "" }),
    ];

    expect(refusals.map(({ status }) => status)).toEqual([1, 1, 1]);
    expect(refusals[0]?.stderr).toContain("REVIEWER_EMAILS is not set");
    expect(refusals[1]?.stderr).toContain("REVIEWER_EMAILS names no reviewer 2");
    expect(refusals[2]?.stderr).toContain("REVIEWER_SIGN_IN_CODE");
    expect(app.smoke(REVIEWERS).stderr).toContain("ANDROID_HOME");
  });

  it("uploads nothing for a bundle other than the one the smoke test passed", () => {
    const app = releasing();
    const never = app.upload(ACCOUNT);
    app.smoked("a bundle built before this one");
    const stale = app.upload(ACCOUNT);
    app.smoked("the bundle that was built");
    const passed = app.upload(ACCOUNT);

    expect([never.status, stale.status]).toEqual([1, 1]);
    expect(never.stderr).toContain("has not passed the smoke test");
    expect(stale.stderr).toContain("has not passed the smoke test");
    expect(passed.stderr).toContain("PLAY_SERVICE_ACCOUNT is not a service account key");
  });

  it("puts the bundle the smoke test passed on the internal track as a draft", () => {
    const app = releasing();
    app.smoked("the bundle that was built");

    expect(app.uploadToPlay()).toMatchObject({ status: 0, stdout: "✓ version 1 is on internal as draft\n" });
    expect(app.play()).toMatchObject({
      commits: 1,
      apps: { "com.example.app": { bundles: ["the bundle that was built"], tracks: { internal: [{ versionCodes: ["1"], status: "draft" }] } } },
    });
  });

  it("leaves the bundle as the run's artifact while the app has no Play account", () => {
    const kept = releasing().upload();

    expect(kept.status).toBe(0);
    expect(kept.stdout).toContain("::notice::PLAY_SERVICE_ACCOUNT is not set");
  });
});

describe("bin/android-release replaces the phone screenshots on a Google Play listing", () => {
  it.each([
    ["com.example.training", "en-US"],
    ["com.example.electric", "es-419"],
  ])("puts the folder on %s's %s listing in name order, in one commit", (app, language) => {
    const listing = screenshotting(PAIR, { apps: listingOf(app, { [language]: ["old"], "fr-FR": ["kept"] }) });

    expect(listing.replace(app, { language })).toMatchObject({ status: 0, stderr: "" });
    expect(listing.play().apps[app]?.shots).toEqual({ [language]: ["today", "progress"], "fr-FR": ["kept"] });
    expect(listing.play().commits).toBe(1);
  });

  it.each([
    ["one screenshot", numbered(1), "holds 1 PNGs"],
    ["nine screenshots", numbered(9), "holds 9 PNGs"],
    ["a file that is no PNG", { ...PAIR, "03.png": Buffer.from("a JPEG, renamed to pass as something else") }, "03.png is not a PNG"],
    ["a PNG cut off in its header", { ...PAIR, "03.png": png("").subarray(0, 12) }, "03.png is not a PNG"],
    ["an RGBA image", { ...PAIR, "03.png": png("", { colorType: RGBA }) }, "03.png has an alpha channel"],
    ["a gray image with alpha", { ...PAIR, "03.png": png("", { colorType: GRAY_ALPHA }) }, "03.png has an alpha channel"],
    ["a side under 320 px", { ...PAIR, "03.png": png("", { width: 319, height: 600 }) }, "03.png is 319x600"],
    ["a side over 3840 px", { ...PAIR, "03.png": png("", { width: 3841, height: 2000 }) }, "03.png is 3841x2000"],
    ["a long side over twice the short", { ...PAIR, "03.png": png("", { width: 1000, height: 2001 }) }, "03.png is 1000x2001"],
  ])("refuses %s before it calls Google", (_, images: Record<string, Buffer>, why) => {
    const listing = screenshotting(images);
    const refusal = listing.replace("com.example.app");

    expect(refusal.status).toBe(1);
    expect(refusal.stderr).toContain(why);
    expect(listing.play().calls).toBe(0);
  });

  it("takes eight images at the edges of what Play allows", () => {
    const listing = screenshotting({ ...numbered(6), "6.png": png("6", { width: 320, height: 640 }), "7.png": png("7", { width: 3840, height: 1920 }) });

    expect(listing.replace("com.example.app").status).toBe(0);
    expect(listing.play().apps["com.example.app"]?.shots["en-US"]).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
  });

  it("leaves the listing as it was when Play refuses the commit, naming the permission it lacks", () => {
    const before = listingOf("com.example.app", { "en-US": ["old"] });
    const listing = screenshotting(PAIR, { refusesCommit: true, apps: before });
    const refusal = listing.replace("com.example.app");

    expect(refusal.status).toBe(1);
    expect(refusal.stderr).toContain('needs "Manage store presence" on com.example.app');
    expect(refusal.stderr).toContain("403");
    expect(listing.play().apps).toEqual(before);
  });

  it("names a missing key or folder before it calls Google", () => {
    const listing = screenshotting(PAIR);
    const refusals = [listing.replace("com.example.app", { env: { PLAY_SERVICE_ACCOUNT: "" } }), listing.replace("com.example.app", { from: "gone" })];

    expect(refusals.map(({ status, stderr }) => [status, stderr])).toEqual([
      [1, "android-release: PLAY_SERVICE_ACCOUNT is not set\n"],
      [1, "android-release: gone is not a folder\n"],
    ]);
    expect(listing.play().calls).toBe(0);
  });
});
