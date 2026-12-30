import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCKFILES, stage } from "./stages.mjs";

const INSTALLERS = [
  {
    lockfile: "pnpm-lock.yaml",
    install: ["pnpm", "install", "--frozen-lockfile"],
    codegen: ["pnpm"],
  },
  { lockfile: "package-lock.json", install: ["npm", "ci"], codegen: ["npm", "run"] },
];
const QUICK = process.argv.includes("--quick");
const KEY = join("node_modules", ".shared-setup-key");
const PLAYWRIGHT_PACKAGES = ["playwright", "@playwright/test", "playwright-core"];
const PLAYWRIGHT_BROWSERS = ["chromium-headless-shell", "webkit"];

function ran(root, [tool, ...args]) {
  return stage(args[0], tool, args, root, {}, "setup");
}

function setup(root) {
  const lockfiles = LOCKFILES.filter((name) => existsSync(join(root, name)));
  if (lockfiles.length > 1) {
    console.error(
      `setup: ${lockfiles.join(" and ")} are both here, so nothing was installed; keep the one this repo installs from and delete the rest`,
    );
    return 1;
  }
  const installer = INSTALLERS.find(({ lockfile }) => existsSync(join(root, lockfile)));
  if (!installer) return 0;
  const manifest = readFileSync(join(root, "package.json"), "utf8");
  const wanted = createHash("sha256")
    .update(readFileSync(join(root, installer.lockfile)))
    .update(manifest)
    .digest("hex");
  const keyPath = join(root, KEY);
  if (!existsSync(keyPath) || readFileSync(keyPath, "utf8") !== wanted) {
    const modules = join(root, "node_modules");
    if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules);
    if (!ran(root, installer.install)) return 1;
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(keyPath, wanted);
  }
  const parsedManifest = JSON.parse(manifest);
  const generators = QUICK ? ["codegen:quick", "codegen"] : ["codegen"];
  const generator = generators.find((name) => parsedManifest.scripts?.[name]);
  if (generator && !ran(root, [...installer.codegen, generator])) return 1;
  return QUICK || installBrowsers(root, parsedManifest) ? 0 : 1;
}

function installBrowsers(root, manifest) {
  const dependedOn = { ...manifest.dependencies, ...manifest.devDependencies };
  const playwright = PLAYWRIGHT_PACKAGES.find((name) => name in dependedOn);
  if (!playwright) return true;
  return stage(
    "playwright browsers",
    process.execPath,
    [join("node_modules", playwright, "cli.js"), "install", ...PLAYWRIGHT_BROWSERS],
    root,
    {},
    "setup",
  );
}

process.exit(setup(process.cwd()));
