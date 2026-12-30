import { createSign } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { type Gh, unread } from "./post.ts";

const JWT_LIFE = 540;
const GITHUB_HEADER = "http.https://github.com/.extraheader";

export interface AppKey {
  clientId: string;
  key: string;
}

const url64 = (text: string) => Buffer.from(text).toString("base64url");

export function appJwt({ clientId, key }: AppKey): string {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${url64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${url64(JSON.stringify({ iat: now - 60, exp: now + JWT_LIFE, iss: clientId }))}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}

export function takenAppKey(): AppKey | undefined {
  const file = process.env.APP_KEY_FILE;
  if (file === undefined || file === "") return undefined;
  const held = JSON.parse(readFileSync(file, "utf8")) as AppKey;
  rmSync(file);
  return held;
}

export const appSigned = (method: "GET" | "POST", path: string): string[] => ["--app-signed", method, path];

function fieldOf(answer: string, field: string): string | undefined {
  try {
    const held = (JSON.parse(answer) as Record<string, string | number | undefined>)[field];
    return held === undefined ? undefined : String(held);
  } catch {
    return undefined;
  }
}

export function freshAppToken(app: AppKey, gh: Gh, line: string): void {
  const asApp = (request: string[], field: string): string => {
    const got = gh(request, appJwt(app));
    return (got.status === 0 ? fieldOf(got.stdout, field) : undefined) ?? unread(`a fresh App token could not be minted, ${line}`);
  };
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  const installation = asApp(appSigned("GET", `repos/${repo}/installation`), "id");
  const token = asApp(appSigned("POST", `app/installations/${installation}/access_tokens`), "token");
  Object.assign(process.env, {
    GH_TOKEN: token,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: GITHUB_HEADER,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: GITHUB_HEADER,
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  });
}
