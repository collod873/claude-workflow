import { expect, it } from "vitest";
import { type ScreenNode } from "./android-screen.ts";
import { typeUntilTaken } from "./android-typing.ts";

const node = (over: Partial<ScreenNode>): ScreenNode => ({ kind: "TextView", text: "", label: "", center: { x: 1, y: 1 }, clickable: false, ...over });
const codeScreen = (typed: string) => [node({ text: "Check your email" }), node({ kind: "EditText", text: typed, center: { x: 540, y: 741 } })];
const home = [node({ text: "Good morning, Jordan" }), node({ label: "Today", clickable: true })];
const profile = [node({ text: "Profile" }), node({ kind: "EditText", text: "Jordan", center: { x: 540, y: 730 } })];

function typing(screens: (ScreenNode[] | null)[]) {
  const did: string[] = [];
  const left = [...screens];
  const run = typeUntilTaken({
    first: codeScreen(""),
    asked: "code",
    homeTab: "Today",
    text: "123456",
    type: ({ x, y }) => Promise.resolve(void did.push(`type at ${x},${y}`)),
    enter: () => void did.push("enter"),
    read: () => left.shift() ?? null,
    settle: () => Promise.resolve(),
  });
  return { run, did };
}

it("submits once the field shows what was typed", async () => {
  const { run, did } = typing([codeScreen("123456")]);
  expect(await run).toBe(true);
  expect(did).toEqual(["type at 540,741", "enter"]);
});

it("types again when the same screen lost a keystroke", async () => {
  const { run, did } = typing([codeScreen("1234"), codeScreen("1234"), codeScreen("123456")]);
  expect(await run).toBe(true);
  expect(did).toEqual(["type at 540,741", "type at 540,741", "enter"]);
});

it.each([
  ["home", [home, home]],
  ["another page with a field of its own", [profile, profile]],
  ["a screen that could not be read", [null, null]],
  ["home, after a last look at the emptied code screen", [codeScreen(""), home]],
])("touches nothing more once the code screen submitted itself and gave way to %s", async (_, screens) => {
  const { run, did } = typing(screens);
  expect(await run).toBe(true);
  expect(did).toEqual(["type at 540,741"]);
});

it("gives up when the field never takes the text", async () => {
  const { run } = typing(Array<ScreenNode[]>(6).fill(codeScreen("")));
  expect(await run).toBe(false);
});
