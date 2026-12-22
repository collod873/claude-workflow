import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { applicationId, Refused } from "./android-app.ts";
import { receiptPath, wasSmoked } from "./smoke-receipt.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const PLAY = "https://androidpublisher.googleapis.com";

interface Account {
  client_email: string;
  private_key: string;
}

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function assertion(keyText: string): string {
  let account: Account;
  let key;
  try {
    account = JSON.parse(keyText) as Account;
    key = createPrivateKey(account.private_key);
  } catch {
    throw new Refused("PLAY_SERVICE_ACCOUNT is not a service account key's JSON");
  }
  const issued = Math.floor(Date.now() / 1000);
  const input = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: issued, exp: issued + 3600 })}`;
  return `${input}.${sign("sha256", Buffer.from(input), key).toString("base64url")}`;
}

async function answer<Body>(response: Response, what: string): Promise<Body> {
  const text = await response.text();
  if (!response.ok) throw new Refused(`${what}: ${response.status} ${text.replaceAll(/\s+/g, " ")}`);
  return (text ? JSON.parse(text) : {}) as Body;
}

async function playCalls(keyText: string) {
  const granted = await answer<{ access_token: string }>(
    await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(keyText) }),
    }),
    "Google refused the service account",
  );
  const authorization = `Bearer ${granted.access_token}`;
  return async <Body>(url: string, what: string, init: RequestInit = {}) =>
    answer<Body>(await fetch(url, { ...init, headers: { authorization, ...(init.headers as Record<string, string> | undefined) } }), what);
}

export async function playUpload({ aab, track, status }: { aab: string; track: string; status: string }): Promise<void> {
  const keyText = process.env.PLAY_SERVICE_ACCOUNT;
  if (!keyText) {
    console.log("::notice::PLAY_SERVICE_ACCOUNT is not set, so the bundle stays an artifact of this run");
    return;
  }
  const bundleBytes = readFileSync(aab);
  if (!wasSmoked(aab, bundleBytes)) throw new Refused(`${aab} has not passed the smoke test (no matching ${receiptPath(aab)}), so it does not go to Play`);
  const app = `androidpublisher/v3/applications/${applicationId()}`;
  const api = `${PLAY}/${app}`;
  const call = await playCalls(keyText);
  const edit = await call<{ id: string }>(`${api}/edits`, "opening an edit", { method: "POST" });
  const bundle = await call<{ versionCode: number }>(`${PLAY}/upload/${app}/edits/${edit.id}/bundles?uploadType=media`, "uploading the bundle", {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(bundleBytes),
  });
  await call(`${api}/edits/${edit.id}/tracks/${track}`, `putting it on ${track}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ track, releases: [{ versionCodes: [String(bundle.versionCode)], status }] }),
  });
  await call(`${api}/edits/${edit.id}:commit`, "committing the edit", { method: "POST" });
  console.log(`✓ version ${bundle.versionCode} is on ${track} as ${status}`);
}
