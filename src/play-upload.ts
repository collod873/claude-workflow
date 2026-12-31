import { readFileSync } from "node:fs";
import { applicationId, Refused } from "./android-app.ts";
import { openPlayEdit } from "./play-api.ts";
import { receiptPath, wasSmoked } from "./smoke-receipt.ts";

export async function playUpload({ aab, track, status }: { aab: string; track: string; status: string }): Promise<void> {
  const keyText = process.env.PLAY_SERVICE_ACCOUNT;
  if (!keyText) {
    console.log("::notice::PLAY_SERVICE_ACCOUNT is not set, so the bundle stays an artifact of this run");
    return;
  }
  const bundleBytes = readFileSync(aab);
  if (!wasSmoked(aab, bundleBytes)) throw new Refused(`${aab} has not passed the smoke test (no matching ${receiptPath(aab)}), so it does not go to Play`);
  const edit = await openPlayEdit({ keyText, packageId: applicationId(), permission: `the right to release to ${track}` });
  const bundle = await edit.upload<{ versionCode: number }>("bundles", "uploading the bundle", "application/octet-stream", bundleBytes);
  await edit.put(`tracks/${track}`, `putting it on ${track}`, { track, releases: [{ versionCodes: [String(bundle.versionCode)], status }] });
  await edit.commit();
  console.log(`✓ version ${bundle.versionCode} is on ${track} as ${status}`);
}
