import { describe, expect, test } from "bun:test";
import { clockLine, draftsFromAnswer, extractJsonArray, parsePrompt } from "./ai.ts";

describe("parse answers", () => {
  test("a bare array, a fenced one, and one inside a sentence", () => {
    expect(extractJsonArray('[{"title":"a"}]')).toEqual([{ title: "a" }]);
    expect(extractJsonArray('```json\n[{"title":"a"}]\n```')).toEqual([{ title: "a" }]);
    expect(extractJsonArray('Here you go: [{"title":"a"}] done.')).toEqual([{ title: "a" }]);
    expect(() => extractJsonArray("no tasks")).toThrow();
  });
  test("bad elements are dropped, good ones cleaned", () => {
    const d = draftsFromAnswer('[{"title":"发周报","due":"2026-09-23T15:00","priority":3,"tags":["#工作"]},{"title":""},{"title":"订机票","due":"周五"}]');
    expect(d).toEqual([{ title: "发周报", notes: "", due: "2026-09-23T15:00", priority: 3, tags: ["工作"], project: null }]);
  });
  test("the clock carries the weekday and the zone", () => {
    expect(clockLine(new Date("2026-09-22T02:30:00Z"), "Asia/Shanghai")).toBe("2026-09-22T10:30 (Tuesday, Asia/Shanghai)");
    expect(parsePrompt("明天开会", { now: new Date("2026-09-22T02:30:00Z"), timezone: "Asia/Shanghai", tags: ["工作"], projects: [], lang: "zh" })).toContain("Known tags: 工作");
  });
});
