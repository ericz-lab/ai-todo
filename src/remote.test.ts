import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStore } from "./blobs.ts";
import { openDb } from "./db.ts";
import { createServer } from "./index.ts";
import { callerAllowed, forwarder, GZIP_MARK, machineFinder, readEnvelope, remoteCallerAllowed, timeoutOf, TIMEOUTS } from "./remote.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

describe("readEnvelope", () => {
  test("only the page's routes, with their methods", () => {
    expect(readEnvelope({ method: "get", path: "/api/todos?status=active&fields=list" })).toEqual({ method: "GET", path: "/api/todos?status=active&fields=list" });
    expect(readEnvelope({ method: "PATCH", path: "/api/todos/3", contentType: "application/json", body64: "e30=" })).toMatchObject({ method: "PATCH", body64: "e30=" });
    expect(readEnvelope({ method: "GET", path: "/blobs/records/3/1-ab.png" })?.path).toBe("/blobs/records/3/1-ab.png");
    expect(readEnvelope({ method: "POST", path: "/api/todos/3/execute?detach=1" })?.path).toBe("/api/todos/3/execute?detach=1");
    expect(readEnvelope({ method: "GET", path: "/api/execute/models" })?.path).toBe("/api/execute/models");
    expect(readEnvelope({ method: "POST", path: "/api/todos/3/talk" })?.path).toBe("/api/todos/3/talk");
    // The hub's page sets a peer's scheduled sweep; the scheduler's own tick is not reachable from another machine.
    expect(readEnvelope({ method: "PATCH", path: "/api/sweep" })?.path).toBe("/api/sweep");
    expect(readEnvelope({ method: "POST", path: "/api/sweep/run" })?.path).toBe("/api/sweep/run");
    expect(readEnvelope({ method: "POST", path: "/jobs/sweep" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/runs/3/stream" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/changes" })?.path).toBe("/api/changes");
    expect(readEnvelope({ method: "POST", path: "/api/ai/apply" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/ai/context" })).toBeNull();
    expect(readEnvelope({ method: "POST", path: "/api/remote" })).toBeNull();
    expect(readEnvelope({ method: "POST", path: "/api/capabilities/create" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/m/x/api/todos" })).toBeNull();
    expect(readEnvelope({ method: "DELETE", path: "/api/todos" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/../healthz" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "//evil.example/api/todos" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/todos", body64: "eA==" })).toEqual({ method: "GET", path: "/api/todos" });
    // The ask for a packed answer: a boolean only.
    expect(readEnvelope({ method: "GET", path: "/api/todos", gzip: true })).toEqual({ method: "GET", path: "/api/todos", gzip: true });
    expect(readEnvelope({ method: "GET", path: "/api/todos", gzip: false })).toEqual({ method: "GET", path: "/api/todos" });
    expect(readEnvelope({ method: "GET", path: "/api/todos", gzip: "yes" })).toBeNull();
    expect(readEnvelope({ method: "GET", path: "/api/todos", gzip: 1 })).toBeNull();
  });

  test("callers: ai-todo here or on another space", () => {
    expect(callerAllowed("seoul/ai-todo", "ai-todo")).toBe(true);
    expect(callerAllowed("ai-todo", "ai-todo")).toBe(true);
    expect(callerAllowed("seoul/space", "ai-todo")).toBe(false);
    expect(callerAllowed(null, "ai-todo")).toBe(false);
  });

  test("machines: the peers whose ai-space lists ai-todo's ops, asked with the app token", async () => {
    const f = (async (_u: string, init: RequestInit) => (init.headers as Record<string, string>).authorization !== "Bearer t" ? new Response("{}", { status: 401 }) : Response.json({ ok: true, apps: [
      { app: "ai-todo", provides: [{ name: "ops" }] },
      { app: "thinkbook/ai-todo", peer: "thinkbook", provides: [{ name: "ops" }, { name: "add" }] },
      { app: "david/ai-todo", peer: "david", provides: [{ name: "ops" }] },
      { app: "old/ai-todo", peer: "old", provides: [{ name: "add" }] },
      { app: "x/keep", peer: "x", provides: [{ name: "ops" }] },
    ] })) as unknown as typeof fetch;
    expect(await machineFinder({ apiUrl: "http://s", app: "ai-todo", local: "seoul", token: "t", fetch: f })()).toEqual({ local: "seoul", peers: ["david", "thinkbook"], peerHealth: [{ name: "david", online: true }, { name: "thinkbook", online: true }], error: null });
  });

  test("machines: a peer ai-space marks down is listed offline; one without health (an older ai-space) is online", async () => {
    const f = (async () => Response.json({ apps: [
      { app: "asleep/ai-todo", peer: "asleep", provides: ["ops"], health: "down", asOf: "2026-11-11T08:00:00.000Z" },
      { app: "up/ai-todo", peer: "up", provides: ["ops"], health: "ok", asOf: "2026-11-11T09:00:00.000Z" },
      { app: "old/ai-todo", peer: "old", provides: ["ops"] },
      { app: "asleep/keep", peer: "asleep", provides: ["ops"], health: "ok" },
    ] })) as unknown as typeof fetch;
    expect(await machineFinder({ apiUrl: "http://s", app: "ai-todo", local: "hub", token: "t", fetch: f })()).toEqual({
      local: "hub", peers: ["asleep", "old", "up"], error: null,
      peerHealth: [{ name: "asleep", online: false, asOf: "2026-11-11T08:00:00.000Z" }, { name: "old", online: true }, { name: "up", online: true, asOf: "2026-11-11T09:00:00.000Z" }],
    });
  });

  test("machines: no ai-space answering leaves this machine alone, with the reason", async () => {
    const f = (async () => { throw new Error("connection refused"); }) as unknown as typeof fetch;
    expect(await machineFinder({ apiUrl: "http://s", app: "ai-todo", local: "solo", token: "", fetch: f })()).toEqual({ local: "solo", peers: [], peerHealth: [], error: "connection refused" });
  });

  test("forward waits: 12 s for a read, a minute for a write or a picture, the long wait for an execution and a parse", () => {
    expect(timeoutOf({ method: "GET", path: "/api/todos?status=active&fields=list&limit=1" })).toBe(12_000);
    expect(timeoutOf({ method: "GET", path: "/api/changes" })).toBe(12_000);
    expect(timeoutOf({ method: "GET", path: "/blobs/records/3/1-ab.png" })).toBe(60_000);
    expect(timeoutOf({ method: "PATCH", path: "/api/todos/3" })).toBe(60_000);
    expect(timeoutOf({ method: "POST", path: "/api/todos/3/records" })).toBe(60_000);
    expect(timeoutOf({ method: "POST", path: "/api/todos/3/execute?detach=1" })).toBe(TIMEOUTS.long);
    expect(timeoutOf({ method: "POST", path: "/api/ai/parse" })).toBe(TIMEOUTS.long);
    expect(timeoutOf({ method: "GET", path: "/api/todos/3" }, TIMEOUTS, true)).toBe(TIMEOUTS.long);
    expect(TIMEOUTS.long).toBeGreaterThanOrEqual(15 * 60_000);
  });

  test("forward waits: a counterpart's read gets 30 s, a bus read 12 s; writes and pictures as before", () => {
    expect(timeoutOf({ method: "GET", path: "/api/todos?status=all&limit=500" }, TIMEOUTS, false, "counterpart")).toBe(30_000);
    expect(timeoutOf({ method: "GET", path: "/api/todos?status=all&limit=500" }, TIMEOUTS, false, "bus")).toBe(12_000);
    expect(timeoutOf({ method: "GET", path: "/blobs/records/3/1-ab.png" }, TIMEOUTS, false, "counterpart")).toBe(60_000);
    expect(timeoutOf({ method: "PATCH", path: "/api/todos/3" }, TIMEOUTS, false, "counterpart")).toBe(60_000);
    expect(timeoutOf({ method: "GET", path: "/api/todos/3" }, TIMEOUTS, true, "counterpart")).toBe(TIMEOUTS.long);
  });

  test("forward waits: a silent counterpart read gives up after its own wait, a bus read after the shorter one", async () => {
    // Short waits stand in for 30 s and 12 s; the fake answers nothing until the wait aborts it.
    const silent = (async (u: string, init: RequestInit = {}) => {
      if (u.endsWith("/api/service-tokens")) return Response.json({ ok: true, url: "https://peer.example", token: "tok", expiresAt: new Date(Date.now() + 600_000).toISOString() });
      return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    const via = (kind: "counterpart" | "bus") => forwarder({ apiUrl: "http://space", app: "ai-todo", token: "t", fetch: silent, timeouts: { read: 20, counterpartRead: 50 }, transport: () => (kind === "bus" ? { kind } : { kind, space: "sp" }) });
    const cp = await via("counterpart")("laptop", { method: "GET", path: "/api/todos?status=all&limit=500" });
    expect(cp.status).toBe(504);
    expect(await cp.json()).toEqual({ ok: false, error: "machine laptop did not answer in 50 ms" });
    const bus = await via("bus")("old", { method: "GET", path: "/api/todos?status=all&limit=500" });
    expect(await bus.json()).toEqual({ ok: false, error: "machine old did not answer in 20 ms" });
  });

  test("machines: past 30 s the kept list answers at once while the catalogue is read again", async () => {
    let clock = 0;
    let peers = ["david"];
    let release = () => {};
    let reads = 0;
    const f = (async (u: string) => {
      if (u.endsWith("/api/app/counterparts")) return new Response("not found", { status: 404 });
      reads++;
      if (reads > 1) await new Promise<void>((r) => { release = r; });
      return Response.json({ apps: peers.map((p) => ({ app: `${p}/ai-todo`, peer: p, provides: ["ops"] })) });
    }) as unknown as typeof fetch;
    const find = machineFinder({ apiUrl: "http://s", app: "ai-todo", local: "seoul", token: "t", fetch: f, now: () => clock });
    expect((await find()).peers).toEqual(["david"]);
    clock = 31_000; peers = ["david", "thinkbook"];
    // The catalogue is slow now: the answer does not wait for it, and two requests read it once.
    expect((await find()).peers).toEqual(["david"]);
    expect((await find()).peers).toEqual(["david"]);
    expect(reads).toBe(2);
    release();
    await Bun.sleep(0);
    expect((await find()).peers).toEqual(["david", "thinkbook"]);
  });
});

describe("one page over two machines", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-todo-remote-"));
  const peer = createServer({ db: openDb(":memory:"), port: 0, web: false, blobs: fileStore(join(dir, "peer")), machine: "david" }).server;
  const peerBase = `http://127.0.0.1:${peer.port}`;
  // The bus between them: the hub's call reaches the peer's /api/remote as `<hub>/ai-todo`, the answer comes back whole.
  const busEnvelopes: Record<string, unknown>[] = [];
  const bus = (async (_url: string, init: RequestInit) => {
    busEnvelopes.push(JSON.parse(String(init.body)));
    const res = await fetch(`${peerBase}/api/remote`, { ...init, headers: { ...(init.headers as Record<string, string>), "x-space-caller": "seoul/ai-todo" } });
    return new Response(await res.arrayBuffer(), { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "" } });
  }) as unknown as typeof fetch;
  const hub = createServer({
    db: openDb(":memory:"), port: 0, web: false, blobs: fileStore(join(dir, "hub")), machine: "seoul",
    machines: async () => ({ local: "seoul", peers: ["david"], peerHealth: [{ name: "david", online: true }], error: null }),
    forward: forwarder({ apiUrl: "http://space", app: "ai-todo", token: "t", fetch: bus }),
  }).server;
  const base = `http://127.0.0.1:${hub.port}`;
  afterAll(() => { hub.stop(true); peer.stop(true); rmSync(dir, { recursive: true, force: true }); });
  const send = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  test("the hub lists its machines; a peer lists none", async () => {
    expect(await (await fetch(`${base}/api/machines`)).json()).toEqual({ ok: true, local: "seoul", peers: ["david"], peerHealth: [{ name: "david", online: true }], error: null });
    expect(await (await fetch(`${peerBase}/api/machines`)).json()).toEqual({ ok: true, local: "david", peers: [], peerHealth: [], error: null });
  });

  test("a task made on the hub's page for the peer lives on the peer, and changes there", async () => {
    const res = await send("/api/m/david/api/todos", "POST", { title: "Back up the GPU box" });
    expect(res.status).toBe(201);
    const { todo } = (await res.json()) as { todo: { id: number } };
    const there = (await (await fetch(`${peerBase}/api/todos?fields=list`)).json()) as { todos: { title: string }[] };
    expect(there.todos.map((t) => t.title)).toEqual(["Back up the GPU box"]);
    const here = (await (await fetch(`${base}/api/todos?fields=list`)).json()) as { todos: unknown[] };
    expect(here.todos).toEqual([]);
    const patched = (await (await send(`/api/m/david/api/todos/${todo.id}`, "PATCH", { status: "doing" })).json()) as { todo: { status: string } };
    expect(patched.todo.status).toBe("doing");
    expect((await send(`/api/m/david/api/todos/${todo.id}`, "DELETE")).status).toBe(200);
    expect((await fetch(`${peerBase}/api/todos/${todo.id}`)).status).toBe(404);
  });

  test("a record with a picture goes up as multipart, and the picture comes back", async () => {
    const { todo } = (await (await send("/api/m/david/api/todos", "POST", { title: "Screenshot" })).json()) as { todo: { id: number } };
    const form = new FormData();
    form.append("content", "see the picture");
    form.append("images", new File([png], "shot.png", { type: "image/png" }));
    const up = await fetch(`${base}/api/m/david/api/todos/${todo.id}/records`, { method: "POST", body: form });
    expect(up.status).toBe(201);
    const { record } = (await up.json()) as { record: { attachments: { key: string }[] } };
    const key = record.attachments[0]!.key;
    const img = await fetch(`${base}/api/m/david/blobs/${key}`);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await img.arrayBuffer())).toEqual(png);
  });

  test("refused: an unknown machine, a write from another site, a route outside the page, a body too large", async () => {
    expect((await fetch(`${base}/api/m/nowhere/api/todos`)).status).toBe(404);
    expect((await send("/api/m/david/api/todos", "POST", { title: "x" }, { origin: "https://evil.example", host: "todo.example" })).status).toBe(403);
    expect((await fetch(`${base}/api/m/david/healthz`)).status).toBe(404);
    expect((await fetch(`${base}/api/m/david/api/runs/1/stream`)).status).toBe(404);
    expect((await send("/api/m/david/api/todos", "POST", { title: "x", notes: "y".repeat(3_000_000) })).status).toBe(413);
  });

  test("ops answers only ai-todo", async () => {
    const call = (caller?: string, app?: string) => fetch(`${peerBase}/api/remote`, { method: "POST", headers: { "content-type": "application/json", ...(caller ? { "x-space-caller": caller } : {}), ...(app ? { "x-space-caller-app": app } : {}) }, body: JSON.stringify({ method: "GET", path: "/api/widget" }) });
    expect((await call("seoul/ai-todo")).status).toBe(200);
    expect((await call("seoul/keep")).status).toBe(403);
    expect((await call()).status).toBe(403);
    // A counterpart call: the platform names the calling app, and that name alone decides.
    expect((await call(undefined, "ai-todo")).status).toBe(200);
    expect((await call(undefined, "keep")).status).toBe(403);
    expect((await call("hub/ai-todo", "keep")).status).toBe(403);
    expect((await call(undefined, "")).status).toBe(403);
  });

  test("a large answer from the peer comes to the page gzipped", async () => {
    for (let i = 0; i < 6; i++) await fetch(`${peerBase}/api/todos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `Long ${i}`, notes: "note ".repeat(600) }) });
    const res = await fetch(`${base}/api/m/david/api/todos`, { headers: { "accept-encoding": "gzip" }, decompress: false } as RequestInit);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const body = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer())))) as { todos: unknown[] };
    expect(body.todos.length).toBeGreaterThanOrEqual(6);
    const small = await fetch(`${base}/api/m/david/api/runs/999`, { headers: { "accept-encoding": "gzip" }, decompress: false } as RequestInit);
    expect(small.headers.get("content-encoding")).toBeNull();
  });

  test("a task moves to the peer and back with its plan, stage, subtasks, records and pictures", async () => {
    type Detail = { todo: { id: number; title: string; status: string; plan: string; tags: string[] }; subtasks: { title: string; status: string }[]; records: { content: string; createdAt: string; attachments?: { key: string }[] }[] };
    const { todo } = (await (await send("/api/todos", "POST", { title: "Move me", notes: "n", plan: "# How", tags: ["ops"], priority: 2 })).json()) as { todo: { id: number } };
    await send(`/api/todos/${todo.id}`, "PATCH", { status: "doing" });
    const sub = (await (await send("/api/todos", "POST", { title: "Step one", parentId: todo.id })).json()) as { todo: { id: number } };
    await send(`/api/todos/${sub.todo.id}`, "PATCH", { status: "done" });
    await send(`/api/todos/${todo.id}/records`, "POST", { content: "first note", createdAt: "2026-01-02T03:04:05.000Z" });
    const form = new FormData();
    form.append("content", "with a picture");
    form.append("images", new File([png], "shot.png", { type: "image/png" }));
    expect((await fetch(`${base}/api/todos/${todo.id}/records`, { method: "POST", body: form })).status).toBe(201);

    const moved = await send("/api/transfer", "POST", { id: todo.id, from: "", to: "david" });
    expect(moved.status).toBe(200);
    const out = (await moved.json()) as { todo: { id: number }; machine: string };
    expect(out.machine).toBe("david");
    expect((await fetch(`${base}/api/todos/${todo.id}`)).status).toBe(404);
    const there = (await (await fetch(`${peerBase}/api/todos/${out.todo.id}`)).json()) as Detail;
    expect(there.todo).toMatchObject({ title: "Move me", status: "doing", plan: "# How", tags: ["ops"] });
    expect(there.subtasks).toMatchObject([{ title: "Step one", status: "done" }]);
    // Newest first: the note of the move, then the records in their order, the first with its own time.
    expect(there.records.map((r) => r.content)).toEqual(["从 seoul 转移而来（在那边是 #" + todo.id + "）。", "with a picture", "first note"]);
    expect(there.records[2]!.createdAt).toBe("2026-01-02T03:04:05.000Z");
    const img = await fetch(`${peerBase}/blobs/${there.records[1]!.attachments![0]!.key}`);
    expect(Buffer.from(await img.arrayBuffer())).toEqual(png);

    // And back to the hub from the peer, asked on the hub's page.
    const back = (await (await send("/api/transfer", "POST", { id: out.todo.id, from: "david", to: "", lang: "en" })).json()) as { todo: { id: number }; machine: string };
    expect(back.machine).toBe("");
    expect((await fetch(`${peerBase}/api/todos/${out.todo.id}`)).status).toBe(404);
    const here = (await (await fetch(`${base}/api/todos/${back.todo.id}`)).json()) as Detail;
    expect(here.todo).toMatchObject({ title: "Move me", status: "doing" });
    expect(here.records[0]!.content).toBe(`Moved here from david (it was #${out.todo.id} there).`);
    expect(here.records).toHaveLength(4);
  });

  test("a move is refused for a subtask, the same machine, an unknown machine or another site, and a failed one leaves nothing behind", async () => {
    const { todo } = (await (await send("/api/todos", "POST", { title: "Parent" })).json()) as { todo: { id: number } };
    const sub = (await (await send("/api/todos", "POST", { title: "Child", parentId: todo.id })).json()) as { todo: { id: number } };
    expect((await send("/api/transfer", "POST", { id: sub.todo.id, from: "", to: "david" })).status).toBe(400);
    expect((await send("/api/transfer", "POST", { id: todo.id, from: "", to: "" })).status).toBe(400);
    expect((await send("/api/transfer", "POST", { id: todo.id, from: "", to: "nowhere" })).status).toBe(404);
    expect((await send("/api/transfer", "POST", { id: 99999, from: "", to: "david" })).status).toBe(404);
    expect((await send("/api/transfer", "POST", { id: todo.id, from: "", to: "david" }, { origin: "https://evil.example", host: "todo.example" })).status).toBe(403);
    // A record too large for the bus stops the move: the task stays here and the peer keeps no copy.
    await send(`/api/todos/${todo.id}/records`, "POST", { content: "small" });
    const big = new FormData();
    big.append("content", "big picture");
    big.append("images", new File([Buffer.concat([png, Buffer.alloc(3_000_000)])], "big.png", { type: "image/png" }));
    expect((await fetch(`${base}/api/todos/${todo.id}/records`, { method: "POST", body: big })).status).toBe(201);
    const before = ((await (await fetch(`${peerBase}/api/todos?status=all`)).json()) as { todos: unknown[] }).todos.length;
    expect((await send("/api/transfer", "POST", { id: todo.id, from: "", to: "david" })).status).toBe(413);
    expect((await fetch(`${base}/api/todos/${todo.id}`)).status).toBe(200);
    expect(((await (await fetch(`${peerBase}/api/todos?status=all`)).json()) as { todos: unknown[] }).todos.length).toBe(before);
  });

  test("a run is read as it stands", async () => {
    expect((await fetch(`${base}/api/m/david/api/runs/999`)).status).toBe(404);
  });

  test("the bus is not asked for a packed answer", async () => {
    expect((await fetch(`${base}/api/m/david/api/todos?status=all&limit=500`)).status).toBe(200);
    expect(busEnvelopes.length).toBeGreaterThan(0);
    expect(busEnvelopes.some((e) => "gzip" in e)).toBe(false);
  });
});

describe("a machine that does not answer", () => {
  // ai-space for the hub: its catalogue lists a peer that is asleep, whose tunnel takes the call and never answers.
  let calls = 0;
  const space = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    routes: {
      // A Space from before counterparts.
      "/api/app/counterparts": () => Response.json({ ok: false, error: "not found" }, { status: 404 }),
      "/api/capabilities": () => Response.json({ apps: [
        { app: "asleep/ai-todo", peer: "asleep", provides: ["ops"], health: "down", asOf: "2026-11-11T08:00:00.000Z" },
        { app: "old/ai-todo", peer: "old", provides: ["ops"] },
      ] }),
    },
    fetch: () => { calls++; return new Promise<Response>(() => {}); },
  });
  const spaceUrl = `http://127.0.0.1:${space.port}`;
  const dir = mkdtempSync(join(tmpdir(), "ai-todo-silent-"));
  const hub = createServer({
    db: openDb(":memory:"), port: 0, web: false, blobs: fileStore(dir), machine: "hub",
    machines: machineFinder({ apiUrl: spaceUrl, app: "ai-todo", local: "hub", token: "t" }),
    // Short waits stand in for 12 s, a minute and the long wait.
    forward: forwarder({ apiUrl: spaceUrl, app: "ai-todo", token: "t", timeouts: { read: 60, write: 150, long: 300 } }),
  }).server;
  const base = `http://127.0.0.1:${hub.port}`;
  afterAll(() => { hub.stop(true); space.stop(true); rmSync(dir, { recursive: true, force: true }); });
  const timed = async (res: Promise<Response>) => { const t0 = performance.now(); const r = await res; return { r, ms: performance.now() - t0, body: (await r.json()) as { ok: boolean; error: string } }; };

  test("the machine list says which peer is offline", async () => {
    expect(await (await fetch(`${base}/api/machines`)).json()).toEqual({
      ok: true, local: "hub", peers: ["asleep", "old"], error: null,
      peerHealth: [{ name: "asleep", online: false, asOf: "2026-11-11T08:00:00.000Z" }, { name: "old", online: true }],
    });
  });

  test("a read gives up after its short wait with 504 and names the machine", async () => {
    const { r, ms, body } = await timed(fetch(`${base}/api/m/old/api/todos?status=active&fields=list&limit=1`));
    expect(r.status).toBe(504);
    expect(body).toEqual({ ok: false, error: "machine old did not answer in 60 ms" });
    expect(ms).toBeLessThan(140);
    expect(calls).toBeGreaterThan(0);
  });

  test("a write waits longer, an execution the longest", async () => {
    const w = await timed(fetch(`${base}/api/m/old/api/todos/1`, { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(w.r.status).toBe(504);
    expect(w.body.error).toBe("machine old did not answer in 150 ms");
    expect(w.ms).toBeGreaterThanOrEqual(140);
    const x = await timed(fetch(`${base}/api/m/old/api/todos/1/execute?detach=1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(x.r.status).toBe(504);
    expect(x.body.error).toBe("machine old did not answer in 300 ms");
  });

  test("a move's calls keep the long wait, and the task stays here", async () => {
    const { todo } = (await (await fetch(`${base}/api/todos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Stay" }) })).json()) as { todo: { id: number } };
    const { r, body } = await timed(fetch(`${base}/api/transfer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: todo.id, from: "", to: "old" }) }));
    expect(r.status).toBe(504);
    expect(body.error).toBe("old: machine old did not answer in 300 ms");
    expect((await fetch(`${base}/api/todos/${todo.id}`)).status).toBe(200);
  });
});

describe("counterparts", () => {
  type Cp = { space: string; name: string; online?: boolean; asOf?: string; protocol?: number };
  /** ai-space for the finder: its counterparts (or a status) and its catalogue (or a status). */
  const spaceFetch = (o: { counterparts?: Cp[] | number | Error; apps?: unknown[] | number | Error }) =>
    (async (u: string) => {
      const part = u.endsWith("/api/app/counterparts") ? o.counterparts : o.apps;
      if (part instanceof Error) throw part;
      if (typeof part === "number") return Response.json({ ok: false, error: "no" }, { status: part });
      return Response.json(u.endsWith("/api/app/counterparts") ? { ok: true, counterparts: part ?? [] } : { ok: true, apps: part ?? [] });
    }) as unknown as typeof fetch;
  const busPeer = (p: string, extra: Record<string, unknown> = {}) => ({ app: `${p}/ai-todo`, peer: p, provides: ["ops"], ...extra });
  const find = (f: typeof fetch, now?: () => number) => machineFinder({ apiUrl: "http://s", app: "ai-todo", local: "hub", token: "t", fetch: f, ...(now ? { now } : {}) });

  test("the list merges counterparts and bus peers by name; a name in both is the counterpart", async () => {
    const m = find(spaceFetch({
      counterparts: [
        { space: "sp-laptop", name: "laptop", online: true, asOf: "2026-12-15T08:00:00.000Z", protocol: 1 },
        { space: "sp-box", name: "box", online: false, asOf: "2026-12-15T07:00:00.000Z", protocol: 1 },
        { space: "sp-future", name: "future", online: true, protocol: 2 },
        { space: "sp-self", name: "hub", online: true, protocol: 1 },
      ],
      apps: [busPeer("box", { health: "ok" }), busPeer("old")],
    }));
    expect(await m()).toEqual({
      local: "hub", peers: ["box", "laptop", "old"], error: null,
      peerHealth: [{ name: "box", online: false, asOf: "2026-12-15T07:00:00.000Z" }, { name: "laptop", online: true, asOf: "2026-12-15T08:00:00.000Z" }, { name: "old", online: true }],
    });
    expect(await m.transport("box")).toEqual({ kind: "counterpart", space: "sp-box" });
    expect(await m.transport("laptop")).toEqual({ kind: "counterpart", space: "sp-laptop" });
    expect(await m.transport("old")).toEqual({ kind: "bus" });
  });

  test("a Space without counterparts (404) lists the bus peers, with no error", async () => {
    expect(await find(spaceFetch({ counterparts: 404, apps: [busPeer("old")] }))()).toEqual({ local: "hub", peers: ["old"], peerHealth: [{ name: "old", online: true }], error: null });
  });

  test("one source failing does not empty the other", async () => {
    expect(await find(spaceFetch({ counterparts: 500, apps: [busPeer("old")] }))()).toEqual({ local: "hub", peers: ["old"], peerHealth: [{ name: "old", online: true }], error: "ai-space answered HTTP 500 for counterparts" });
    expect(await find(spaceFetch({ counterparts: [{ space: "sp-l", name: "laptop", online: true }], apps: new Error("connection refused") }))()).toEqual({ local: "hub", peers: ["laptop"], peerHealth: [{ name: "laptop", online: true }], error: "connection refused" });
  });

  test("each source keeps its last good list through an outage", async () => {
    let clock = 0;
    const o: Parameters<typeof spaceFetch>[0] = { counterparts: [{ space: "sp-l", name: "laptop", online: true }], apps: [busPeer("old")] };
    const m = find(spaceFetch(o), () => clock);
    expect((await m()).peers).toEqual(["laptop", "old"]);
    o.counterparts = 502;
    clock = 31_000;
    await m(); await Bun.sleep(0);
    expect(await m()).toMatchObject({ peers: ["laptop", "old"], error: null });
    expect(await m.transport("laptop")).toEqual({ kind: "counterpart", space: "sp-l" });
  });

  test("the caller check: X-Space-Caller-App alone decides when present", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(remoteCallerAllowed(h({ "x-space-caller-app": "ai-todo" }), "ai-todo")).toBe(true);
    expect(remoteCallerAllowed(h({ "x-space-caller-app": "keep" }), "ai-todo")).toBe(false);
    expect(remoteCallerAllowed(h({ "x-space-caller-app": "keep", "x-space-caller": "hub/ai-todo" }), "ai-todo")).toBe(false);
    expect(remoteCallerAllowed(h({ "x-space-caller": "hub/ai-todo" }), "ai-todo")).toBe(true);
    expect(remoteCallerAllowed(h({}), "ai-todo")).toBe(false);
  });
});

describe("one page over a counterpart", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-todo-counterpart-"));
  const peer = createServer({ db: openDb(":memory:"), port: 0, web: false, blobs: fileStore(join(dir, "peer")), machine: "laptop" }).server;
  const peerBase = `http://127.0.0.1:${peer.port}`;
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  let issued = 0;
  let valid = new Set<string>();
  let refuseTokens = false;
  let remoteCalls = 0;
  /** `old`: the peer is an older ai-todo that ignores the ask for a packed answer; `answer`: the platform answers this instead. */
  const peerIs: { old?: boolean; answer?: () => Response } = {};
  const seen: { envelope?: unknown; service?: string | null; auth?: string | null; mark?: string | null; wireBytes?: number } = {};
  // ai-space on the hub (counterparts, service tokens) and the peer's platform (the service-token path to /api/remote).
  const f = (async (u: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (u === "http://space/api/app/counterparts") return Response.json({ ok: true, counterparts: [{ space: "sp-laptop", name: "laptop", connection: "c1", version: "0.2.3", protocol: 1, online: true, road: "direct" }] });
    if (u === "http://space/api/capabilities") return Response.json({ ok: true, apps: [] });
    if (u === "http://space/api/service-tokens") {
      seen.auth = headers.get("authorization");
      const { space } = JSON.parse(String(init.body)) as { space: string };
      if (refuseTokens || space !== "sp-laptop") return Response.json({ ok: false, error: "same-app access is off for this connection" }, { status: 403 });
      const token = `tok-${++issued}`;
      valid.add(token);
      return Response.json({ ok: true, url: "https://peer.example/", token, expiresAt: new Date(clock + 10 * 60_000).toISOString(), road: "direct" });
    }
    if (u === "https://peer.example/api/remote") {
      remoteCalls++;
      seen.service = headers.get("x-space-service");
      if (!valid.has(seen.service ?? "")) return Response.json({ ok: false, error: "service token expired" }, { status: 401 });
      seen.envelope = JSON.parse(String(init.body));
      if (peerIs.answer) return peerIs.answer();
      const envelope = { ...(seen.envelope as Record<string, unknown>) };
      if (peerIs.old) delete envelope.gzip;
      // The platform drops incoming X-Space-Caller-* and names the caller itself.
      const res = await fetch(`${peerBase}/api/remote`, { method: "POST", headers: { "content-type": "application/json", "x-space-caller-app": "ai-todo", "x-space-caller-space": "sp-hub", "x-space-caller-name": "hub" }, body: JSON.stringify(envelope) });
      const bytes = await res.arrayBuffer();
      seen.mark = res.headers.get(GZIP_MARK);
      seen.wireBytes = bytes.byteLength;
      return new Response(bytes, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "", ...(seen.mark ? { [GZIP_MARK]: seen.mark } : {}) } });
    }
    return new Response("unexpected " + u, { status: 599 });
  }) as unknown as typeof fetch;
  const machines = machineFinder({ apiUrl: "http://space", app: "ai-todo", local: "hub", token: "t", fetch: f });
  const hub = createServer({
    db: openDb(":memory:"), port: 0, web: false, blobs: fileStore(join(dir, "hub")), machine: "hub",
    machines, forward: forwarder({ apiUrl: "http://space", app: "ai-todo", token: "t", fetch: f, transport: machines.transport, now: () => clock }),
  }).server;
  const base = `http://127.0.0.1:${hub.port}`;
  afterAll(() => { hub.stop(true); peer.stop(true); rmSync(dir, { recursive: true, force: true }); });
  const send = (path: string, method: string, body?: unknown) =>
    fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  test("the hub lists the counterpart", async () => {
    expect(await (await fetch(`${base}/api/machines`)).json()).toEqual({ ok: true, local: "hub", peers: ["laptop"], peerHealth: [{ name: "laptop", online: true }], error: null });
  });

  test("requests go to the counterpart's /api/remote as the same envelope, with one kept token", async () => {
    const res = await send("/api/m/laptop/api/todos", "POST", { title: "On the laptop" });
    expect(res.status).toBe(201);
    expect(seen.auth).toBe("Bearer t");
    expect(seen.service).toBe("tok-1");
    expect(seen.envelope).toEqual({ method: "POST", path: "/api/todos", contentType: "application/json", body64: Buffer.from(JSON.stringify({ title: "On the laptop" })).toString("base64"), gzip: true });
    const { todo } = (await res.json()) as { todo: { id: number } };
    const there = (await (await fetch(`${peerBase}/api/todos?fields=list`)).json()) as { todos: { title: string }[] };
    expect(there.todos.map((t) => t.title)).toEqual(["On the laptop"]);
    expect(((await (await fetch(`${base}/api/m/laptop/api/todos/${todo.id}`)).json()) as { todo: { title: string } }).todo.title).toBe("On the laptop");
    expect((await fetch(`${base}/api/m/laptop/api/runs/999`)).status).toBe(404);
    expect(issued).toBe(1);
  });

  test("a picture goes up as multipart and comes back", async () => {
    const { todo } = (await (await send("/api/m/laptop/api/todos", "POST", { title: "Screenshot" })).json()) as { todo: { id: number } };
    const form = new FormData();
    form.append("content", "see the picture");
    form.append("images", new File([png], "shot.png", { type: "image/png" }));
    const up = await fetch(`${base}/api/m/laptop/api/todos/${todo.id}/records`, { method: "POST", body: form });
    expect(up.status).toBe(201);
    const key = ((await up.json()) as { record: { attachments: { key: string }[] } }).record.attachments[0]!.key;
    const img = await fetch(`${base}/api/m/laptop/blobs/${key}`);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await img.arrayBuffer())).toEqual(png);
    // A picture is not packed again.
    expect(seen.mark).toBeNull();
  });

  test("a large list comes over packed, and the page gets the very bytes and type the peer's route answers", async () => {
    for (let i = 0; i < 20; i++) await fetch(`${peerBase}/api/todos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `Long ${i}`, notes: "note ".repeat(400) }) });
    const path = "/api/todos?status=all&limit=500";
    const direct = await fetch(peerBase + path);
    const want = new Uint8Array(await direct.arrayBuffer());
    expect(want.byteLength).toBeGreaterThan(20_000);
    const res = await fetch(`${base}/api/m/laptop${path}`, { headers: { "accept-encoding": "identity" } });
    expect(res.status).toBe(200);
    expect(seen.mark).toBe("1");
    expect(seen.wireBytes!).toBeLessThan(want.byteLength / 4);
    expect(res.headers.get("content-type")).toBe(direct.headers.get("content-type"));
    expect(res.headers.has(GZIP_MARK)).toBe(false);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(want);
  });

  test("a small answer goes plain", async () => {
    expect((await fetch(`${base}/api/m/laptop/api/runs/999`)).status).toBe(404);
    expect(seen.mark).toBeNull();
  });

  test("an older peer that ignores the ask answers plain, and the page gets the same", async () => {
    peerIs.old = true;
    const path = "/api/todos?status=all&limit=500";
    const want = new Uint8Array(await (await fetch(peerBase + path)).arrayBuffer());
    const res = await fetch(`${base}/api/m/laptop${path}`);
    expect(seen.mark).toBeNull();
    expect(seen.wireBytes).toBe(want.byteLength);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(want);
    peerIs.old = false;
  });

  test("a packed answer that does not unpack, or unpacks past 64 MB, is a clean 502", async () => {
    peerIs.answer = () => new Response("not gzip at all", { headers: { "content-type": "application/json", [GZIP_MARK]: "1" } });
    const bad = await fetch(`${base}/api/m/laptop/api/todos`);
    expect(bad.status).toBe(502);
    const body = (await bad.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toStartWith("laptop sent a packed answer that does not unpack");
    const bomb = Bun.gzipSync(new Uint8Array(65 * 1024 * 1024));
    peerIs.answer = () => new Response(bomb, { headers: { "content-type": "application/json", [GZIP_MARK]: "1" } });
    const big = await fetch(`${base}/api/m/laptop/api/todos`);
    expect(big.status).toBe(502);
    expect(await big.json()).toEqual({ ok: false, error: "laptop sent an answer larger than 64 MB unpacked" });
    delete peerIs.answer;
  });

  test("a revoked token (401) is replaced once and the request retried", async () => {
    valid = new Set();
    const before = issued;
    const calls = remoteCalls;
    expect((await fetch(`${base}/api/m/laptop/api/widget`)).status).toBe(200);
    expect(issued).toBe(before + 1);
    expect(remoteCalls).toBe(calls + 2);
    expect(seen.service).toBe(`tok-${issued}`);
  });

  test("a token near its expiry is replaced before it is used", async () => {
    const before = issued;
    clock += 9.5 * 60_000;
    expect((await fetch(`${base}/api/m/laptop/api/widget`)).status).toBe(200);
    expect(issued).toBe(before + 1);
    expect((await fetch(`${base}/api/m/laptop/api/widget`)).status).toBe(200);
    expect(issued).toBe(before + 1);
  });

  test("a 401 after the new token is the answer; no second retry", async () => {
    // Tokens are issued but never accepted.
    const realAdd = valid.add.bind(valid);
    valid.add = () => valid;
    valid.clear();
    const calls = remoteCalls;
    const res = await fetch(`${base}/api/m/laptop/api/widget`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "service token expired" });
    expect(remoteCalls).toBe(calls + 2);
    valid.add = realAdd;
  });

  test("a refused service token is 502 with the Space's reason", async () => {
    refuseTokens = true;
    valid.clear();
    const res = await fetch(`${base}/api/m/laptop/api/widget`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: "laptop unreachable: no service token (same-app access is off for this connection)" });
    refuseTokens = false;
  });
});
