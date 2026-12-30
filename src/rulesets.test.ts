import { describe, expect, it } from "vitest";
import { APP_ID } from "./app-token.ts";
import { asRuled, CHECK, ON_MAIN, refusals, RELEASE_RULED, releaseRefusals, RULED } from "./rulesets.ts";

describe("GitHub holds main, and this reads the ruleset it holds it with (#652)", () => {
  it("names a ruleset that is missing, switched off, weakened, bypassed, or requiring an up-to-date branch", () => {
    const [main] = Object.entries(RULED).map(([name, ruled]) => asRuled(name, ruled));
    if (main === undefined) throw new Error("no ruleset in RULED");

    expect(refusals([main], ON_MAIN)).toEqual([]);
    expect(refusals([], ON_MAIN)).toEqual(["no ruleset named main lands only through a PR"]);
    expect(refusals([{ ...main, enforcement: "evaluate" }], ON_MAIN)).toEqual(["main lands only through a PR is evaluate, not active"]);
    expect(refusals([{ ...main, rules: main.rules.filter((rule) => rule.type !== "non_fast_forward") }], ON_MAIN)).toEqual([
      "main lands only through a PR holds no non_fast_forward rule",
    ]);
    expect(refusals([{ ...main, rules: main.rules.map((rule) => (rule.type === "required_status_checks" ? { ...rule, parameters: {} } : rule)) }], ON_MAIN)).toEqual([
      `main lands only through a PR requires no check, not ${CHECK}`,
    ]);
    expect(refusals([{ ...main, rules: main.rules.map((rule) => (rule.type === "required_status_checks" ? { ...rule, parameters: { ...rule.parameters, strict_required_status_checks_policy: true } } : rule)) }], ON_MAIN)).toEqual([
      "main lands only through a PR requires an up-to-date branch, which reruns the full check each time main moves (agent-hooks#176)",
    ]);
    expect(refusals([main], ["pull_request", "deletion"])).toEqual([
      "main's non_fast_forward rule does not apply to whoever is asking",
      "main's required_status_checks rule does not apply to whoever is asking",
    ]);
  });

  it("names a release rule that is missing, lets someone past it, or shuts the App out (#1857)", () => {
    const [checked, appOnly] = RELEASE_RULED.map(([name, ruled]) => asRuled(name, ruled));
    if (checked === undefined || appOnly === undefined) throw new Error("a release ruleset is missing from RULED");
    const app = { actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" };
    const asked = ({ bypass_actors: _unseen, ...ruleset }: typeof checked, mine: string) => ({ ...ruleset, current_user_can_bypass: mine });

    expect(releaseRefusals([checked, appOnly])).toEqual([]);
    expect(releaseRefusals([checked])).toEqual(["no ruleset named release moves only by the machine's App"]);
    expect(releaseRefusals([appOnly])).toEqual(["no ruleset named release takes only checked commits"]);
    expect(releaseRefusals([{ ...checked, bypass_actors: [app] }, appOnly])).toEqual([`release takes only checked commits lets Integration ${APP_ID} bypass it`]);
    expect(releaseRefusals([checked, { ...appOnly, bypass_actors: [app, { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }] }])).toEqual([
      "release moves only by the machine's App lets RepositoryRole 5 bypass it",
    ]);
    expect(releaseRefusals([checked, { ...appOnly, bypass_actors: [] }])).toEqual(["release moves only by the machine's App does not let the machine's App through, so no ship can move it"]);
    expect(releaseRefusals([asked(checked, "never"), asked(appOnly, "always")])).toEqual([]);
    expect(releaseRefusals([asked(checked, "always"), asked(appOnly, "never")])).toEqual([
      "release takes only checked commits lets whoever is asking bypass it",
      "release moves only by the machine's App does not let the machine's App through, so no ship can move it",
    ]);
  });
});
