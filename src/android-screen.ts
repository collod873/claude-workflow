const NODE = /<node ([^>]*?)\/?>/g;
const ATTRIBUTE = /([\w-]+)="([^"]*)"/g;
const BOUNDS = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/;
const ENTITIES: Record<string, string> = { "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&", "&#10;": "\n" };
const ENTITY = /&(quot|apos|lt|gt|amp|#10);/g;
const SHELL_OFFLINE = /^\S.* could not reach [\w-]+(\.[\w-]+)+/;
const LOGIN_TITLE = /^Log in( to |$)/;
const EMAIL_CHOICE = "Continue with email";
const CODE_TITLE = "Check your email";
const CODE_REFUSALS = ["That code did not work", "That code has expired", "Too many tries"];
const DEFAULT_NETWORK = /Active default network: (\d+)/;
const VALIDATED = /[ &]VALIDATED\b/;
const GREETING = /^(Hello|Good (morning|afternoon|evening))\b/;

export interface Point {
  x: number;
  y: number;
}

export interface ScreenNode {
  kind: string;
  text: string;
  label: string;
  center: Point | null;
  clickable: boolean;
}

export type Screen = "unreachable" | "code-refused" | "home" | "code" | "login" | "login-choice" | "loading";

const decode = (value: string) => value.replace(ENTITY, (entity) => ENTITIES[entity] ?? entity);

function middle(bounds: string): Point | null {
  const found = BOUNDS.exec(bounds);
  if (!found) return null;
  const [left = 0, top = 0, right = 0, bottom = 0] = found.slice(1).map(Number);
  return right > left && bottom > top ? { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) } : null;
}

export function screenNodes(xml: string): ScreenNode[] {
  return [...xml.matchAll(NODE)].map(([, attributes = ""]) => {
    const read = new Map([...attributes.matchAll(ATTRIBUTE)].map(([, name = "", value = ""]) => [name, decode(value)]));
    return {
      kind: (read.get("class") ?? "").replace(/.*\./, ""),
      text: read.get("text") ?? "",
      label: read.get("content-desc") ?? "",
      center: middle(read.get("bounds") ?? ""),
      clickable: read.get("clickable") === "true",
    };
  });
}

const editable = (nodes: ScreenNode[]) => nodes.find((node) => node.kind === "EditText" && node.center);

export const inputField = (nodes: ScreenNode[]) => editable(nodes)?.center ?? null;

export const fieldText = (nodes: ScreenNode[]) => editable(nodes)?.text ?? null;

export const emailChoice = (nodes: ScreenNode[]) => nodes.find((node) => node.text === EMAIL_CHOICE && node.clickable && node.center)?.center ?? null;

export function whereIs(nodes: ScreenNode[], homeTab: string): Screen {
  const says = (wanted: (text: string) => boolean) => nodes.some(({ text }) => wanted(text));
  if (says((text) => SHELL_OFFLINE.test(text))) return "unreachable";
  if (says((text) => CODE_REFUSALS.some((refusal) => text.startsWith(refusal)))) return "code-refused";
  const tabShown = nodes.some((node) => node.label === homeTab && node.clickable && node.center);
  if (tabShown && says((text) => GREETING.test(text))) return "home";
  if (!inputField(nodes)) return emailChoice(nodes) ? "login-choice" : "loading";
  if (says((text) => text === CODE_TITLE)) return "code";
  if (says((text) => LOGIN_TITLE.test(text))) return "login";
  return "loading";
}

export function hasInternet(connectivity: string): boolean {
  const network = DEFAULT_NETWORK.exec(connectivity)?.[1];
  return network !== undefined && connectivity.split("\n").some((line) => line.includes(`network{${network}}`) && VALIDATED.test(line));
}

export const shownText = (nodes: ScreenNode[]) =>
  [...new Set(nodes.flatMap(({ text, label }) => [text, label]).filter(Boolean))].slice(0, 12).join(" | ").replaceAll(/\s+/g, " ");
