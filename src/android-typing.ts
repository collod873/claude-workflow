import { fieldText, inputField, type Point, type Screen, type ScreenNode, whereIs } from "./android-screen.ts";

const TYPING_TRIES = 3;

export interface Typing {
  first: ScreenNode[];
  asked: Screen;
  homeTab: string;
  text: string;
  type: (at: Point) => Promise<void>;
  enter: () => void;
  read: () => ScreenNode[] | null;
  settle: () => Promise<unknown>;
}

export async function typeUntilTaken({ first, asked, homeTab, text, type, enter, read, settle }: Typing): Promise<boolean> {
  const asking = (nodes: ScreenNode[] | null) => (nodes && whereIs(nodes, homeTab) === asked ? nodes : null);
  let nodes = first;
  for (let tries = 0; tries < TYPING_TRIES; tries += 1) {
    const field = inputField(nodes);
    if (!field) return true;
    await type(field);
    const typed = asking(read());
    if (typed && fieldText(typed) === text) {
      enter();
      return true;
    }
    await settle();
    const next = asking(read());
    if (!next) return true;
    nodes = next;
  }
  return false;
}
