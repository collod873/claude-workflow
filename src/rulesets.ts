import { FAST_CHECK } from "./checks.ts";
import { APP_ID } from "./app-token.ts";
import { gh as github, MACHINE_REPO, MISSING } from "./post.ts";

const HOME = MACHINE_REPO;
const MAIN = "~DEFAULT_BRANCH";
export const RELEASE = "release";
const ON_RELEASE = `refs/heads/${RELEASE}`;
export const CHECK = FAST_CHECK;
export const ON_MAIN = ["pull_request", "non_fast_forward", "deletion", "required_status_checks"];

class NotFound extends Error {}

export interface Live {
  name: string;
  enforcement: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  bypass_actors?: { actor_id: number | null; actor_type: string; bypass_mode?: string }[];
  current_user_can_bypass?: string;
  rules: { type: string; parameters?: { strict_required_status_checks_policy?: boolean; required_status_checks?: { context: string }[] } }[];
}

export interface Ruled {
  ref: string;
  rules: string[];
  checks: string[];
  onlyTheApp: boolean;
}

export const RULED: Record<string, Ruled> = {
  "main lands only through a PR": { ref: MAIN, rules: ON_MAIN, checks: [CHECK], onlyTheApp: false },
  "release takes only checked commits": { ref: ON_RELEASE, rules: ["deletion", "required_status_checks"], checks: [CHECK], onlyTheApp: false },
  "release moves only by the machine's App": { ref: ON_RELEASE, rules: ["update"], checks: [], onlyTheApp: true },
};

function requiredIn(ruleset: Live): { contexts: string[]; strict: boolean } {
  const required = ruleset.rules.find((rule) => rule.type === "required_status_checks")?.parameters;
  return {
    contexts: (required?.required_status_checks ?? []).map(({ context }) => context),
    strict: required?.strict_required_status_checks_policy === true,
  };
}

const ruledOn = (ref: string) => Object.entries(RULED).filter(([, ruled]) => ruled.ref === ref);
export const RELEASE_RULED = ruledOn(ON_RELEASE);

const appBypass = { actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" };

function bypassFault({ bypass_actors: actors, current_user_can_bypass: mine }: Live, onlyTheApp: boolean): string | undefined {
  const others = (actors ?? []).filter(({ actor_id, actor_type }) => !onlyTheApp || actor_id !== APP_ID || actor_type !== appBypass.actor_type);
  if (others.length > 0) return `lets ${others.map(({ actor_type, actor_id }) => `${actor_type} ${actor_id}`).join(", ")} bypass it`;
  const appPasses = actors === undefined ? mine === "always" : actors.some(({ bypass_mode }) => bypass_mode === appBypass.bypass_mode);
  if (onlyTheApp && !appPasses) return "does not let the machine's App through, so no ship can move it";
  if (!onlyTheApp && actors === undefined && mine === "always") return "lets whoever is asking bypass it";
  return undefined;
}

function gaps(live: Live[], ref: string): string[] {
  return ruledOn(ref).flatMap(([name, ruled]) => {
    const ruleset = live.find((one) => one.name === name);
    if (ruleset === undefined) return [`no ruleset named ${name}`];
    const { contexts, strict } = requiredIn(ruleset);
    const held = new Set(ruleset.rules.map((rule) => rule.type));
    const bypass = bypassFault(ruleset, ruled.onlyTheApp);
    return [
      ...(ruleset.enforcement === "active" ? [] : [`${name} is ${ruleset.enforcement}, not active`]),
      ...(ruleset.conditions?.ref_name?.include?.includes(ruled.ref) === true && !ruleset.conditions.ref_name.exclude?.length ? [] : [`${name} does not cover ${ruled.ref}`]),
      ...ruled.rules.filter((rule) => !held.has(rule)).map((rule) => `${name} holds no ${rule} rule`),
      ...(contexts.join() === ruled.checks.join() ? [] : [`${name} requires ${contexts.join() || "no check"}, not ${ruled.checks.join() || "no check"}`]),
      ...(strict ? [`${name} requires an up-to-date branch, which reruns the full check each time main moves (agent-hooks#176)`] : []),
      ...(bypass === undefined ? [] : [`${name} ${bypass}`]),
    ];
  });
}

export const releaseRefusals = (live: Live[]): string[] => gaps(live, ON_RELEASE);

export function refusals(live: Live[], appliesToMe: string[]): string[] {
  const bypassed = ON_MAIN.filter((rule) => !appliesToMe.includes(rule)).map((rule) => `main's ${rule} rule does not apply to whoever is asking`);
  return [...gaps(live, MAIN), ...bypassed];
}

function gh(path: string): unknown {
  const ran = github(["--missing-answers", "api", path]);
  if (ran.status !== 0) throw new (MISSING.test(ran.stderr) ? NotFound : Error)(`gh api ${path}: ${ran.stderr.trim()}`);
  return JSON.parse(ran.stdout);
}

export const rulesetsOf = (repo: string, read: (path: string) => unknown): (Live & { id: number })[] =>
  (read(`repos/${repo}/rulesets`) as { id: number }[]).map(({ id }) => read(`repos/${repo}/rulesets/${id}`) as Live & { id: number });

function deploysFromRelease(repo: string): boolean {
  try {
    gh(`repos/${repo}/branches/${RELEASE}`);
    return true;
  } catch (error) {
    if (error instanceof NotFound) return false;
    throw error;
  }
}

const appliesToMe = () => (gh(`repos/${HOME}/rules/branches/main`) as { type: string }[]).map(({ type }) => type);

export const asRuled = (name: string, ruled: Ruled): Live & { target: string } => ({
  name,
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: [ruled.ref], exclude: [] } },
  bypass_actors: ruled.onlyTheApp ? [appBypass] : [],
  rules: ruled.rules.map((type) =>
    type === "required_status_checks"
      ? { type, parameters: { strict_required_status_checks_policy: false, required_status_checks: ruled.checks.map((context) => ({ context })) } }
      : { type },
  ),
});

if (import.meta.main) {
  const apps = process.argv.slice(2);
  const refused =
    apps.length === 0
      ? refusals(rulesetsOf(HOME, gh), appliesToMe())
      : apps.filter(deploysFromRelease).flatMap((app) => releaseRefusals(rulesetsOf(app, gh)).map((refusal) => `${app}: ${refusal}`));
  for (const refusal of refused) console.log(refusal);
  process.exit(refused.length > 0 ? 1 : 0);
}
