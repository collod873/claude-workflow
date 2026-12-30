import { createSign } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { type Gh, unread } from "./post.ts";

const JWT_LIFE = 540;
const GITHUB_HEADER = "http.https://github.com/.extraheader";

export const APP_ID = 4977880;
const GITHUB_OVER_SSH = ["git@github.com:", "ssh://git@github.com/"];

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

function mintedAppToken(app: AppKey, gh: Gh, line: string): string {
  const answered = (request: string[], field: string, input?: string): string => {
    const got = gh(request, input);
    return (got.status === 0 ? fieldOf(got.stdout, field) : undefined) ?? unread(`a fresh App token could not be minted, ${line}`);
  };
  const asApp = (request: string[], field: string) => answered(request, field, appJwt(app));
  const repo = process.env.GH_REPO || answered(["api", "repos/{owner}/{repo}"], "full_name");
  const installation = asApp(appSigned("GET", `repos/${repo}/installation`), "id");
  return asApp(appSigned("POST", `app/installations/${installation}/access_tokens`), "token");
}

function gitConfigured(settings: [key: string, value: string][]): Record<string, string> {
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)], ...settings.flatMap(([key, value], at) => [[`GIT_CONFIG_KEY_${at}`, key], [`GIT_CONFIG_VALUE_${at}`, value]])]) as Record<string, string>;
}

const headerFor = (token: string): [string, string][] => [
  [GITHUB_HEADER, ""],
  [GITHUB_HEADER, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`],
];

export function freshAppToken(app: AppKey, gh: Gh, line: string): void {
  const token = mintedAppToken(app, gh, line);
  Object.assign(process.env, { GH_TOKEN: token, ...gitConfigured(headerFor(token)) });
}

export const ghTokenOfApp = (key: string, gh: Gh, line: string): string => mintedAppToken({ clientId: String(APP_ID), key }, gh, line);

export function gitAsApp(key: string, gh: Gh, line: string): Record<string, string> {
  const overHttps = GITHUB_OVER_SSH.map((remote): [string, string] => ["url.https://github.com/.insteadOf", remote]);
  return gitConfigured([...headerFor(ghTokenOfApp(key, gh, line)), ...overHttps]);
}
