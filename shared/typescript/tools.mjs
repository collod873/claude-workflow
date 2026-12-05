import { existsSync, readFileSync } from "node:fs";

const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));
const stamp = new URL("../STAMP.json", import.meta.url);

const fromSource = () => {
  const { devDependencies = {}, dependencies = {} } = readJson(
    new URL("../package.json", import.meta.url),
  );
  const versions = { ...dependencies, ...devDependencies };
  return Object.fromEntries(
    ["typescript", "next"]
      .map((layer) => new URL(`../${layer}/tools.json`, import.meta.url))
      .filter((url) => existsSync(url))
      .flatMap(readJson)
      .map((name) => [name, versions[name]]),
  );
};

export const pinnedTools = Object.freeze(existsSync(stamp) ? readJson(stamp).tools : fromSource());
