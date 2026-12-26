import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abandonRuns, createRun, createTodo, finishRun, listRuns, openDb } from "./db.ts";
import { createServer, type ServerOptions } from "./index.ts";
import { levelOf, readSpaceTalk, talkText, TEXT_MAX, type SpaceTalk } from "./talks.ts";
import type { Run, Todo, TodoEvent } from "./types.ts";

/** A stand-in for ai-space with the talks API; `old` answers 404 as a Space without it does. */
const asked: { path: string; auth: string | null; body: Record<string, unknown> }[] = [];
let talks: SpaceTalk[] = [];
let old = false;
let refuse: { status: number; error: string } | null = null;
const space = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const { pathname } = new URL(req.url);
    const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
    if (req.method === "POST") asked.push({ path: pathname, auth: req.headers.get("authorization"), body });
    if (pathname === "/api/notify") return Response.json({ ok: true });
    if (pathname === "/api/model/run") return new Response('event: done\ndata: {"ok":true,"text":"old way","call":{"id":1}}\n\n', { headers: { "content-type": "text/event-stream" } });
    if (pathname !== "/api/talks" || old) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (req.method === "GET") return Response.json({ ok: true, talks });
    if (refuse) return Response.json({ ok: false, error: refuse.error }, { status: refuse.status });
    await Bun.sleep(5);
    const talk: SpaceTalk = { id: `t${talks.length + 1}`, ref: String(body.ref), title: String(body.title), state: "needs-you", summary: "", url: `https://space.test/?talk=t${talks.length + 1}`, updatedAt: "2026-09-22T02:30:00Z" };
    talks = [talk, ...talks];
    return Response.json({ ok: true, talk });
  },
});
const stops: (() => void)[] = [];
afterEach(() => { for (const s of stops.splice(0)) s(); asked.length = 0; talks = []; old = false; refuse = null; });
afterAll(() => { space.stop(true); });

function service(o: Partial<ServerOptions> = {}) {
  const db = o.db ?? openDb(":memory:");
  const { server, follow } = createServer({ db, port: 0, web: false, spaceApiUrl: `http://127.0.0.1:${space.port}`, spaceAppToken: "sat_todo", timezone: "Asia/Shanghai", now: () => new Date("2026-09-22T02:30:00Z"), talkPollMs: 10, ...o });
  stops.push(() => { follow?.close(); server.stop(true); });
  const j = async (path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  /** What the Space says of a conversation now, and the run once the app has read it. */
  const becomes = async (id: string, to: Partial<SpaceTalk>, run: number, until: (r: Run) => boolean): Promise<Run> => {
    talks = talks.map((t) => (t.id === id ? { ...t, ...to } : t));
    for (let i = 0; i < 200; i++) {
      const r = (await j(`/api/runs/${run}`)).body.run as Run;
      if (until(r)) return r;
      await Bun.sleep(10);
    }
    throw new Error("the run never got there");
  };
  return { db, j, becomes };
}
const kinds = async (j: ReturnType<typeof service>["j"], id: number) => ((await j(`/api/todos/${id}`)).body.events as TodoEvent[]).map((e) => e.kind).reverse();

describe("a todo as a conversation in ai-space", () => {
  test("starts one with the task in it, follows it, and hands the result over", async () => {
    const { db, j, becomes } = service();
    const todo = createTodo(db, { title: "订会场", notes: "四十人", project: "聚会" }, "manual");
    const r = await j(`/api/todos/${todo.id}/talk`, { extra: "只看市区", kind: "code", model: "claude/basic", permission: "acceptEdits", lang: "zh" });
    expect(r.body).toMatchObject({ ok: true, created: true, run: { status: "running", model: "claude/basic", talk: { id: "t1", state: "needs-you", url: "https://space.test/?talk=t1" } } });
    const run = r.body.run as Run;
    expect(asked[0]).toMatchObject({ path: "/api/talks", auth: "Bearer sat_todo", body: { ref: `todo/${todo.id}`, title: "订会场", model: "claude/basic", permission: "edit" } });
    expect(Object.keys(asked[0]!.body).sort()).toEqual(["model", "permission", "ref", "text", "title"]);
    for (const part of ["订会场", "四十人", "项目：聚会", "只看市区", "这次要写代码"]) expect(asked[0]!.body.text).toContain(part);
    // The list's row knows it, and the mark moves with the state, so the page reads the list again.
    const mark = (await j("/api/changes")).body.mark;
    expect((await j("/api/todos?fields=list")).body.todos).toMatchObject([{ id: todo.id, talk: { id: "t1", state: "needs-you" } }]);
    await becomes("t1", { state: "working" }, run.id, (x) => x.talk!.state === "working");
    expect((await j("/api/changes")).body.mark).not.toBe(mark);

    const done = await becomes("t1", { state: "done", summary: "订好了。", updatedAt: "2026-09-22T03:00:00Z" }, run.id, (x) => x.status === "ok");
    expect(done).toMatchObject({ output: "订好了。", error: null, talk: { state: "done" } });
    expect(done.finishedAt).toBeString();
    const after = await j(`/api/todos/${todo.id}`);
    expect((after.body.todo as Todo).status).toBe("review");
    expect(asked.filter((a) => a.path === "/api/notify").length).toBe(1);
    expect(await kinds(j, todo.id)).toEqual(["created", "run-started", "run-finished", "review"]);
    // Read by the person: another word for the same end.
    await becomes("t1", { state: "idle" }, run.id, (x) => x.talk!.state === "idle");
    expect((await kinds(j, todo.id)).length).toBe(4);
  });

  test("a second press opens the one there is; `again` begins another", async () => {
    const { db, j } = service();
    const todo = createTodo(db, { title: "a" }, "manual");
    const both = await Promise.all([j(`/api/todos/${todo.id}/talk`, {}), j(`/api/todos/${todo.id}/talk`, {})]);
    expect(both.map((r) => (r.body.run as Run).talk!.id)).toEqual(["t1", "t1"]);
    expect((await j(`/api/todos/${todo.id}/talk`, {})).body).toMatchObject({ created: false, run: { talk: { id: "t1" } } });
    expect(asked.length).toBe(1);
    expect((await j(`/api/todos/${todo.id}/talk`, { again: true })).body).toMatchObject({ created: true, run: { talk: { id: "t2" } } });
    // Ended ones are gone back to as well, and it is the newest.
    talks = talks.map((t) => ({ ...t, state: "idle", summary: "ok" }));
    expect((await j(`/api/todos/${todo.id}/talk`, {})).body).toMatchObject({ created: false, run: { talk: { id: "t2" } } });
    expect(listRuns(db, todo.id).length).toBe(2);
  });

  test("the person goes on with an ended conversation: the run goes on, and its new answer is kept", async () => {
    const { db, j, becomes } = service();
    const todo = createTodo(db, { title: "a" }, "manual");
    const run = (await j(`/api/todos/${todo.id}/talk`, {})).body.run as Run;
    await becomes("t1", { state: "idle", summary: "first", updatedAt: "2026-09-22T03:00:00Z" }, run.id, (x) => x.status === "ok");
    await becomes("t1", { state: "working" }, run.id, (x) => x.status === "running");
    await becomes("t1", { state: "done", summary: "second", updatedAt: "2026-09-22T04:00:00Z" }, run.id, (x) => x.output === "second" && x.status === "ok");
    expect((await kinds(j, todo.id)).filter((k) => k.startsWith("run-"))).toEqual(["run-started", "run-finished", "run-resumed", "run-finished"]);
    // Deleted in the Space: the answer stays here, only the way back is gone.
    const left = await becomes("t1", { state: "failed", summary: "", error: "the conversation is gone" }, run.id, (x) => Boolean(x.talk!.error));
    expect(left).toMatchObject({ status: "ok", output: "second", error: null });
    expect((await kinds(j, todo.id)).at(-1)).not.toBe("run-failed");
  });

  test("failed, stopped before a word, and unknown to the Space are failures with a reason", async () => {
    const { db, j, becomes } = service();
    const start = async () => { const t = createTodo(db, { title: "a" }, "manual"); return (await j(`/api/todos/${t.id}/talk`, {})).body.run as Run; };
    const [a, b, c] = [await start(), await start(), await start()];
    expect(await becomes("t1", { state: "failed", error: "you said no" }, a.id, (x) => x.status === "error")).toMatchObject({ error: "you said no", talk: { error: "you said no" } });
    expect((await becomes("t2", { state: "idle" }, b.id, (x) => x.status === "error")).error).toBe("it ended without an answer");
    talks = talks.filter((t) => t.id !== "t3");
    expect((await becomes("t3", {}, c.id, (x) => x.status === "error")).error).toContain("no longer has");
    // None of them sent its task to review, and a press on the one that never started begins another.
    expect(((await j("/api/todos?status=review")).body.todos as Todo[]).length).toBe(0);
    expect((await j(`/api/todos/${a.todoId}/talk`, {})).body.created).toBe(true);
  });

  test("what cannot be a conversation is told, and the old way still runs it", async () => {
    const { db, j } = service();
    const todo = createTodo(db, { title: "a" }, "manual");
    expect((await j("/api/execute/models")).body.talks).toBe(true);
    old = true;
    expect((await j("/api/execute/models")).body.talks).toBe(false);
    expect((await j(`/api/todos/${todo.id}/talk`, {})).body).toEqual({ ok: true, run: null, reason: "no-talks" });
    expect((await j(`/api/todos/${todo.id}/execute?detach=1`, {})).body).toMatchObject({ ok: true, run: { talk: null } });
    old = false;
    const long = createTodo(db, { title: "b", notes: "x".repeat(20_000) }, "manual");
    expect((await j(`/api/todos/${long.id}/talk`, {})).body).toEqual({ ok: true, run: null, reason: "too-long" });
    // The person's own no is not gone round: the refusal is passed on and nothing is stored.
    refuse = { status: 403, error: "todo may not start conversations" };
    const no = createTodo(db, { title: "c" }, "manual");
    expect(await j(`/api/todos/${no.id}/talk`, {})).toEqual({ status: 403, body: { ok: false, error: "todo may not start conversations" } });
    expect(listRuns(db, no.id)).toEqual([]);
    expect((await j(`/api/todos/${no.id}/talk`, { model: "david:codex/basic" })).status).toBe(400);
    expect((await j("/api/todos/999/talk", {})).status).toBe(404);
  });

  test("the old way does not start beside a conversation that is going", async () => {
    const { db, j } = service();
    const todo = createTodo(db, { title: "a" }, "manual");
    await j(`/api/todos/${todo.id}/talk`, {});
    const r = await j(`/api/todos/${todo.id}/execute?detach=1`, {});
    expect(r.status).toBe(409);
    expect(r.body.error).toContain("https://space.test/?talk=t1");
    expect(asked.some((a) => a.path === "/api/model/run")).toBe(false);
  });

  test("a restart closes what ran here and goes on following a conversation", async () => {
    const db = openDb(":memory:");
    const one = service({ db });
    const todo = createTodo(db, { title: "a" }, "manual");
    const run = (await one.j(`/api/todos/${todo.id}/talk`, {})).body.run as Run;
    for (const s of stops.splice(0)) s();
    const other = createTodo(db, { title: "b" }, "manual");
    createRun(db, other.id, "p", null);
    expect(abandonRuns(db)).toBe(1);
    const two = service({ db });
    expect(await two.becomes("t1", { state: "done", summary: "ok" }, run.id, (x) => x.status === "ok")).toMatchObject({ output: "ok" });
  });
});

test("a database from before keeps its runs, each without a conversation", () => {
  const dir = mkdtempSync(join(tmpdir(), "todo-talks-"));
  try {
    const path = join(dir, "todo.db");
    const db = openDb(path);
    const todo = createTodo(db, { title: "a" }, "manual");
    finishRun(db, createRun(db, todo.id, "p", null).id, { ok: true, output: "the old result" });
    db.exec("DROP INDEX runs_talk");
    for (const c of ["id", "url", "state", "error", "at", "changed"]) db.exec(`ALTER TABLE runs DROP COLUMN talk_${c}`);
    db.close();
    const again = openDb(path);
    expect(listRuns(again, todo.id)).toMatchObject([{ status: "ok", output: "the old result", talk: null }]);
    again.close();
    expect((new Database(path).query("PRAGMA table_info(runs)").all() as { name: string }[]).some((c) => c.name === "talk_id")).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("the first message", () => {
  const db = openDb(":memory:");
  const o = { now: new Date("2026-09-22T02:30:00Z"), timezone: "Asia/Shanghai" };
  test("leaves the oldest records out until it fits", () => {
    const todo = createTodo(db, { title: "a", notes: "n".repeat(12_000) }, "manual");
    const records = [1, 2, 3].map((i) => ({ id: i, todoId: todo.id, content: `r${i} ${"x".repeat(3500)}`, source: "manual" as const, createdAt: "2026-09-21T00:00:00Z", revision: 0, editedAt: null }));
    const text = talkText(todo, { ...o, lang: "en", records })!;
    expect(text.length).toBeLessThanOrEqual(TEXT_MAX);
    expect(text).toContain("r1 ");
    expect(text).not.toContain("r3 ");
    expect(text).toContain("Answer in English.");
  });
  test("a permission is asked for in the Space's words", () => {
    expect([undefined, "plan", "acceptEdits", "bypassPermissions"].map((p) => levelOf(p as undefined))).toEqual(["ask", "plan", "edit", "full"]);
  });
  test("an answer that is not a talk, or a link that is not one, is not taken", () => {
    expect(readSpaceTalk({ id: "x", state: "asleep" })).toBeNull();
    expect(readSpaceTalk({ id: "x", state: "done", url: "javascript:alert(1)" })).toMatchObject({ url: "" });
  });
});
