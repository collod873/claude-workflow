import { createPrivateKey, sign } from "node:crypto";
import { Refused } from "./android-app.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const PLAY = "https://androidpublisher.googleapis.com";
const FORBIDDEN = 403;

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

async function answer<Body>(response: Response, what: string, lacking = ""): Promise<Body> {
  const text = await response.text();
  if (!response.ok) throw new Refused(`${what}: ${response.status}${response.status === FORBIDDEN ? lacking : ""} ${text.replaceAll(/\s+/g, " ")}`);
  return (text ? JSON.parse(text) : {}) as Body;
}

async function signedIn(keyText: string): Promise<string> {
  const granted = await answer<{ access_token: string }>(
    await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(keyText) }),
    }),
    "Google refused the service account",
  );
  return `Bearer ${granted.access_token}`;
}

export async function openPlayEdit({ keyText, packageId, permission }: { keyText: string; packageId: string; permission: string }) {
  const authorization = await signedIn(keyText);
  const lacking = `, the service account needs ${permission} on ${packageId} in Play Console;`;
  const edits = `androidpublisher/v3/applications/${packageId}/edits`;
  const call = async <Body>(url: string, what: string, method: string, contentType?: string, body?: string | Uint8Array<ArrayBuffer>) =>
    answer<Body>(await fetch(url, { method, headers: { authorization, ...(contentType && { "content-type": contentType }) }, ...(body && { body }) }), what, lacking);
  const { id } = await call<{ id: string }>(`${PLAY}/${edits}`, "opening an edit", "POST");
  return {
    clear: (path: string, what: string) => call(`${PLAY}/${edits}/${id}/${path}`, what, "DELETE"),
    put: (path: string, what: string, value: unknown) => call(`${PLAY}/${edits}/${id}/${path}`, what, "PUT", "application/json", JSON.stringify(value)),
    upload: <Body>(path: string, what: string, contentType: string, bytes: Buffer) =>
      call<Body>(`${PLAY}/upload/${edits}/${id}/${path}?uploadType=media`, what, "POST", contentType, new Uint8Array(bytes)),
    commit: () => call(`${PLAY}/${edits}/${id}:commit`, "committing the edit", "POST"),
  };
}
