import { expect, test } from "bun:test";
import { fitContext, MAX_CHARS, MAX_ITEMS } from "./context.ts";

const item = (id: number, title = `Task ${id}`) => ({ kind: "todo", id, title });

test("a short context goes as it is", () => {
  const c = { summary: "Todo, All · 2 shown", items: [item(1), item(2)], view: { name: "all", count: 2 } };
  expect(fitContext(c)).toEqual(c);
});

test("at most 20 items, the first ones, the rest counted", () => {
  const out = fitContext({ summary: "x", items: Array.from({ length: 33 }, (_, i) => item(i + 1)) });
  expect(out.items!.map((i) => i.id)).toEqual(Array.from({ length: MAX_ITEMS }, (_, i) => i + 1));
  expect(out.more).toBe(13);
});

test("long titles are cut, and items past the size are left out from the end", () => {
  const out = fitContext({ summary: "x", items: [{ ...item(7, "长".repeat(300)), open: true }, ...Array.from({ length: 19 }, (_, i) => item(i + 10, "标题".repeat(60)))] });
  expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_CHARS);
  expect(out.items![0]).toMatchObject({ id: 7, open: true });
  expect(out.items![0]!.title.length).toBe(120);
  expect(out.items!.length + out.more!).toBe(20);
});
