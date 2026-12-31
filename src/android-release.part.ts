import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BIN, execute, key, plant, scratch, script, type Run } from "./scenarios.ts";
import { declarePart } from "./part-files.ts";

const ANDROID_RELEASE = join(BIN, "android-release");

const PLAY_STAND_IN = `
import { createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const file = process.env.PLAY_STATE;
const held = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const state = { apps: {}, edits: {}, calls: 0, commits: 0, refusesCommit: false, ...held };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const refused = (status, message) => json({ error: { code: status, message } }, status);
function signIn(form) {
  const [head, claims, signature] = form.get("assertion").split(".");
  const account = JSON.parse(process.env.PLAY_SERVICE_ACCOUNT);
  const signed = verify("sha256", Buffer.from(head + "." + claims), createPublicKey(account.private_key), Buffer.from(signature, "base64url"));
  const { iss } = JSON.parse(Buffer.from(claims, "base64url").toString());
  return signed && iss === account.client_email ? json({ access_token: "granted" }) : refused(401, "invalid_grant");
}
function answered(method, url, init) {
  if (url.host === "oauth2.googleapis.com") return signIn(init.body);
  if (new Headers(init.headers).get("authorization") !== "Bearer granted") return refused(401, "not signed in");
  const [, upload, app, rest] = url.pathname.match(/^(\\/upload)?\\/androidpublisher\\/v3\\/applications\\/([^/]+)\\/edits(.*)$/) ?? [];
  if (method === "POST" && rest === "") {
    const id = "edit-" + (Object.keys(state.edits).length + 1);
    state.edits[id] = { app, listing: structuredClone(state.apps[app] ?? { shots: {}, tracks: {}, bundles: [] }) };
    return json({ id });
  }
  const [, id, action] = rest.match(/^\\/([^/:]+)(.*)$/) ?? [];
  const edit = state.edits[id];
  if (edit?.app !== app) return refused(404, "no such edit");
  const route = method + " " + (upload ?? "") + action;
  if (route === "POST :commit") {
    if (state.refusesCommit) return refused(403, "The caller does not have permission");
    state.apps[app] = edit.listing;
    state.commits += 1;
    return json({ id });
  }
  const [, shots] = action.match(/^\\/listings\\/([^/]+)\\/phoneScreenshots$/) ?? [];
  if (shots && method === "DELETE") {
    edit.listing.shots[shots] = [];
    return new Response(null, { status: 204 });
  }
  if (shots && upload && method === "POST") {
    (edit.listing.shots[shots] ??= []).push(Buffer.from(init.body).subarray(33).toString());
    return json({ image: {} });
  }
  if (route === "POST /upload/bundles") return json({ versionCode: edit.listing.bundles.push(Buffer.from(init.body).toString()) });
  const [, track] = action.match(/^\\/tracks\\/([^/]+)$/) ?? [];
  if (track && method === "PUT") {
    edit.listing.tracks[track] = JSON.parse(init.body).releases;
    return json({ track });
  }
  return refused(404, "no route " + route);
}
globalThis.fetch = async (address, init = {}) => {
  state.calls += 1;
  const response = answered(init.method ?? "GET", new URL(address), init);
  writeFileSync(file, JSON.stringify(state));
  return response;
};
`;

interface PlayState {
  apps: Record<string, { shots: Record<string, string[]>; tracks: Record<string, unknown>; bundles: string[] }>;
  calls: number;
  commits: number;
  refusesCommit: boolean;
}

function standInPlay(root: string, starting: Partial<PlayState> = {}) {
  const file = join(root, "play-state.json");
  const state = (): PlayState => ({ apps: {}, calls: 0, commits: 0, refusesCommit: false, ...(existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<PlayState>) : {}) });
  plant(root, "play-stand-in.mjs", PLAY_STAND_IN);
  script(join(root, "bin", "node"), `exec ${JSON.stringify(process.execPath)} --import=${JSON.stringify(join(root, "play-stand-in.mjs"))} "$@"\n`);
  writeFileSync(file, JSON.stringify(starting));
  return {
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      PLAY_STATE: file,
      PLAY_SERVICE_ACCOUNT: JSON.stringify({ client_email: "play@example.iam.gserviceaccount.com", private_key: key() }),
    },
    state,
  };
}

const RGB = 2;

export function png(mark: string, { width = 1080, height = 1920, colorType = RGB } = {}): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(header);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header.set([8, colorType], 24);
  return Buffer.concat([header, Buffer.from(mark)]);
}

export function listingOf(app: string, shots: Record<string, string[]>): PlayState["apps"] {
  return { [app]: { shots, tracks: {}, bundles: [] } };
}

export function screenshotting(images: Record<string, Buffer>, starting: Partial<PlayState> = {}) {
  const root = scratch("play-screenshots-");
  const play = standInPlay(root, starting);
  const dir = join(root, "shots");
  plant(root, "shots/notes.md", "how these were shot");
  for (const [name, bytes] of Object.entries(images)) writeFileSync(join(dir, name), bytes);
  return {
    play: play.state,
    replace: (app: string, { language = "en-US", from = dir, env = {} }: { language?: string; from?: string; env?: Record<string, string> } = {}): Run =>
      execute(ANDROID_RELEASE, root, { ...play.env, ...env }, ["screenshots", "--package", app, "--language", language, "--dir", from]),
  };
}

export function releasing() {
  const app = scratch("android-release-");
  plant(app, "android/app/build.gradle", 'android {\n  defaultConfig {\n    applicationId "com.example.app"\n  }\n}\n');
  const aab = join(app, "app-release.aab");
  writeFileSync(aab, "the bundle that was built");
  const run = (args: string[], env: Record<string, string> = {}): Run =>
    execute(ANDROID_RELEASE, app, { REVIEWER_EMAILS: "", REVIEWER_SIGN_IN_CODE: "", PLAY_SERVICE_ACCOUNT: "", ANDROID_HOME: "", ANDROID_SDK_ROOT: "", ...env }, args);
  const play = standInPlay(app);
  return {
    play: play.state,
    uploadToPlay: () => run(["upload", "--aab", aab], play.env),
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
    { label: "replacing the screenshots", run: () => screenshotting({ "01.png": png("one"), "02.png": png("two") }).replace("com.example.app") },
    { label: "refusing a folder of one screenshot", run: () => screenshotting({ "01.png": png("one") }).replace("com.example.app") },
  ],
});
