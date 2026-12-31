import { gh, readOrStop, standingOn } from "./post.ts";
import { sessionStoodDown } from "./wake.ts";

function saidStanding(issue: string): number {
  const stood = sessionStoodDown(standingOn(issue, gh));
  if (stood !== undefined) console.log(stood);
  return 0;
}

const [issue] = process.argv.slice(2);
if (issue === undefined) throw new Error("no issue number in the arguments");
process.exit(await readOrStop("session-build", () => saidStanding(issue)));
