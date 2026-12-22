import { describe, expect, it } from "vitest";
import { releasing } from "./android-release.part.ts";

const REVIEWERS = { REVIEWER_EMAILS: "owner@example.com,tech@example.com", REVIEWER_SIGN_IN_CODE: "482913" };
const ACCOUNT = { PLAY_SERVICE_ACCOUNT: "not a key" };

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

  it("leaves the bundle as the run's artifact while the app has no Play account", () => {
    const kept = releasing().upload();

    expect(kept.status).toBe(0);
    expect(kept.stdout).toContain("::notice::PLAY_SERVICE_ACCOUNT is not set");
  });
});
