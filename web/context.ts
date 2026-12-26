/**
 * What the page tells a conversation beside it (`spaceTalk.context`, ai-space docs/panel.md#page-context): ids, titles
 * and small scalars of what is on screen, never a text. ai-space keeps 20 items and 2,000 characters and counts what it
 * drops; the page keeps to the same limits, so the item it puts first is always there.
 */
export type ContextItem = { kind: string; id: string | number; title: string } & Record<string, string | number | boolean>;
export type PageContext = {
  /** One short line in the page's language, shown to the person above the message box. */
  summary: string;
  items?: ContextItem[];
  view?: { name?: string; filter?: string | Record<string, string | number | boolean>; count?: number };
  /** Items on screen that are not listed. */
  more?: number;
};

export const MAX_ITEMS = 20;
export const MAX_CHARS = 2_000;
const MAX_TITLE = 120;

/** The context with as many of its items, in order, as the limits take; the rest are counted in `more`. */
export function fitContext(c: PageContext): PageContext {
  const all = (c.items ?? []).map((i) => (i.title.length > MAX_TITLE ? { ...i, title: `${i.title.slice(0, MAX_TITLE - 1)}…` } : i));
  for (let n = Math.min(all.length, MAX_ITEMS); ; n--) {
    const more = (c.more ?? 0) + all.length - n;
    const { more: _, items: __, ...rest } = c;
    const out: PageContext = { ...rest, items: all.slice(0, n), ...(more ? { more } : {}) };
    if (!n || JSON.stringify(out).length <= MAX_CHARS) return out;
  }
}
