/**
 * One page over several machines. Every machine keeps its own list; the instance whose ai-space knows
 * other machines running ai-todo shows theirs too. Each instance answers `POST /api/remote`: one
 * request for one of its own page routes, sent by ai-todo on another machine. The page reaches a
 * machine as `/api/m/<name>/<route>`, which this module forwards over one of two transports:
 *
 * - `counterpart` (a package install, spec 2): the Space lists the same app on the machines of its
 *   connections (`GET /api/app/counterparts`) and hands out a short-lived service token for one of
 *   them (`POST /api/service-tokens`); the request goes to `${url}/api/remote` with `X-Space-Service`.
 * - `bus` (a git deployment, spec 1): the peer's catalogue lists the capability `ops`, and the request
 *   goes as `POST /api/call/<peer>/ai-todo/ops`.
 *
 * Both carry the same JSON envelope (method, path, body in base64 so a multipart upload survives),
 * and both bring `/api/remote`'s answer back whole: status, content type and bytes (an image too).
 * Streams do not cross: an execution on another machine is started detached (`?detach=1`) and
 * followed with `GET /api/runs/:id`. A conversation with the planner does not come
 * this way: ai-space runs it on a machine, and it changes that machine's list.
 */

import { gunzipSync } from "node:zlib";

export const CAPABILITY = "ops";

/** What one request may carry through the bus (its limit is 4 MiB, base64 adds a third). */
export const MAX_FORWARD_BYTES = 2_900_000;

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** The page's routes a remote request may reach. Not the run stream, the bus capabilities or this module's own. */
const ROUTES: [Method[], RegExp][] = [
  [["GET"], /^\/api\/widget$/],
  [["GET"], /^\/api\/changes$/],
  [["GET", "POST"], /^\/api\/todos$/],
  [["POST"], /^\/api\/todos\/bulk$/],
  [["POST"], /^\/api\/todos\/reorder$/],
  [["GET", "PATCH", "DELETE"], /^\/api\/todos\/\d+$/],
  [["POST"], /^\/api\/todos\/\d+\/review$/],
  [["GET", "POST"], /^\/api\/todos\/\d+\/records$/],
  [["GET", "PATCH", "DELETE"], /^\/api\/todos\/\d+\/records\/\d+$/],
  [["GET"], /^\/api\/todos\/\d+\/records\/\d+\/revisions$/],
  [["GET", "PUT"], /^\/api\/todos\/\d+\/plan$/],
  [["GET"], /^\/api\/todos\/\d+\/plan\/versions$/],
  [["POST"], /^\/api\/todos\/\d+\/execute$/],
  [["POST"], /^\/api\/todos\/\d+\/talk$/],
  [["GET"], /^\/api\/todos\/\d+\/runs$/],
  [["GET"], /^\/api\/runs\/\d+$/],
  [["GET"], /^\/api\/execute\/models$/],
  [["GET", "PATCH"], /^\/api\/sweep$/],
  [["POST"], /^\/api\/sweep\/run$/],
  [["POST"], /^\/api\/ai\/parse$/],
  [["GET"], /^\/blobs\/[A-Za-z0-9._\/-]+$/],
];

/**
 * One request for another machine. `gzip`: the caller unpacks a gzipped answer, so a large text
 * answer may come back packed (`remoteAnswer`); the hub sets it on the counterpart path only.
 */
export interface Envelope { method: Method; path: string; contentType?: string; body64?: string; gzip?: boolean }

/** The request in a call's body, or null when it names no allowed route. `path` keeps its query. */
export function readEnvelope(v: unknown): Envelope | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const method = typeof o.method === "string" ? o.method.toUpperCase() : "";
  const path = typeof o.path === "string" ? o.path : "";
  if (!path.startsWith("/") || path.includes("..") || path.includes("\\") || path.startsWith("//")) return null;
  let pathname: string;
  try { pathname = new URL(path, "http://x").pathname; } catch { return null; }
  if (!ROUTES.some(([methods, re]) => (methods as string[]).includes(method) && re.test(pathname))) return null;
  const contentType = typeof o.contentType === "string" ? o.contentType.slice(0, 200) : undefined;
  const body64 = typeof o.body64 === "string" && method !== "GET" ? o.body64 : undefined;
  if (o.gzip !== undefined && typeof o.gzip !== "boolean") return null;
  return { method: method as Method, path, ...(contentType ? { contentType } : {}), ...(body64 ? { body64 } : {}), ...(o.gzip ? { gzip: true } : {}) };
}

/**
 * A packed answer on the counterpart path. The marker header, not `Content-Encoding`: the platform
 * hops between the machines may or may not decode that, and the bytes must arrive as they were sent.
 */
export const GZIP_MARK = "x-ai-todo-gzip";
/** Below this an answer goes plain: packing would gain nothing. */
export const REMOTE_GZIP_MIN = 1024;
/** What a packed answer may unpack to; past it the answer is refused (a decompression bomb). */
export const MAX_UNPACKED = 64 * 1024 * 1024;

/** Text worth packing: JSON, text/*, XML, JavaScript. Not pictures or other already packed types. */
const compressible = (type: string | null): boolean =>
  Boolean(type) && /^(text\/|application\/(json|([\w.-]+\+)(json|xml)|xml|javascript)\b)/i.test(type!.trim());

/**
 * `/api/remote`'s answer: the route's status, content type and bytes. When the envelope asks for it
 * (`gzip`) and the answer is text above about 1 KB, the bytes go gzipped with `x-ai-todo-gzip: 1`.
 */
export function remoteAnswer(env: Envelope, status: number, type: string | null, bytes: ArrayBuffer): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  if (type) headers.set("content-type", type);
  if (env.gzip && bytes.byteLength > REMOTE_GZIP_MIN && compressible(type)) {
    headers.set(GZIP_MARK, "1");
    return new Response(Bun.gzipSync(new Uint8Array(bytes)), { status, headers });
  }
  return new Response(bytes, { status, headers });
}

/** A packed answer's bytes unpacked, at most `MAX_UNPACKED` of them (node:zlib's cap stops inflating there). */
export function unpack(bytes: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const out = gunzipSync(new Uint8Array(bytes), { maxOutputLength: MAX_UNPACKED });
  return new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.byteLength);
}

/** Only this app calls `ops`: here (`ai-todo`) or on a hub (`<hub>/ai-todo`). */
export function callerAllowed(caller: string | null, app: string): boolean {
  return Boolean(caller) && (caller === app || caller!.endsWith(`/${app}`));
}

/**
 * Whether a request to `/api/remote` comes from this app on another machine. Two ways in, both set
 * by ai-space and by nothing else: the service listens on loopback only (Rules 5), so a request
 * reaches it through the Space (the bus, the counterpart path) or from this machine itself.
 *
 * - A counterpart call carries `X-Space-Caller-App`: the platform drops every incoming
 *   `X-Space-Caller-*` header and sets it to the calling app's name. When it is present it alone
 *   decides, so another app cannot pass by adding a bus header of its own.
 * - A bus call carries `x-space-caller` (`ai-todo` or `<hub>/ai-todo`), written by the bus.
 */
export function remoteCallerAllowed(headers: Headers, app: string): boolean {
  const viaCounterpart = headers.get("x-space-caller-app");
  if (viaCounterpart !== null) return viaCounterpart.trim() === app;
  return callerAllowed(headers.get("x-space-caller"), app);
}

export interface Machines {
  /** This machine's SPACE_NAME. */
  local: string;
  /** The other machines running this app, by the name this space calls them (counterparts and bus peers); offline ones too. */
  peers: string[];
  /** One entry per peer, in the order of `peers`: whether its ai-space answers this one, and when it last did (when known). */
  peerHealth: PeerHealth[];
  error: string | null;
}

export interface PeerHealth { name: string; online: boolean; asOf?: string }

/** How a request reaches a machine: a counterpart (its Space id, for a service token) or the bus. */
export type Transport = { kind: "counterpart"; space: string } | { kind: "bus" };

/** The counterpart protocol this app speaks (`counterparts.protocol` in space.release.yaml). */
export const PROTOCOL = 1;

/**
 * A peer's app appears as `<peer>/<app>` with `peer` set. ai-space adds `health` (`down` when the
 * peer stopped answering it) and `asOf` (its last good snapshot); an older ai-space sends neither,
 * and such a peer counts as online.
 */
type CapabilityList = { apps?: { app?: string; peer?: string; provides?: unknown; health?: unknown; asOf?: unknown }[] };

/** `GET /api/app/counterparts`: this app on the machines of this Space's connections. */
type CounterpartList = { counterparts?: { space?: unknown; name?: unknown; protocol?: unknown; online?: unknown; asOf?: unknown }[] };

const provides = (p: unknown, name: string): boolean =>
  Array.isArray(p) ? p.some((x) => (typeof x === "string" ? x : (x as { name?: string })?.name) === name) : Boolean(p && typeof p === "object" && name in (p as object));

type Found = { health: PeerHealth; transport: Transport }[];

/**
 * The machines running this app, read with the app token from two sources and merged by name:
 * ai-space's counterparts (package installs) and its capability catalogue (git deployments that
 * provide `ops`). A name in both is the counterpart. Each source keeps its last good list through an
 * outage, so one failing does not empty the other. Kept for 30 s; past that the list kept is
 * answered at once and read again behind it, so no request waits for ai-space.
 * `transport(name)` says how a listed machine is reached.
 */
export function machineFinder(o: { apiUrl: string; app: string; local: string; token: string; fetch?: typeof fetch; now?: () => number }) {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const headers: Record<string, string> = o.token ? { authorization: `Bearer ${o.token}` } : {};
  let cache: { at: number; value: Machines; transports: Map<string, Transport> } | null = null;
  let reading: Promise<Machines> | null = null;
  const kept: { counterparts?: Found; bus?: Found } = {};

  const counterparts = async (): Promise<Found> => {
    const res = await f(`${o.apiUrl}/api/app/counterparts`, { headers, signal: AbortSignal.timeout(8_000) });
    // A Space without counterparts does not know the route.
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`ai-space answered HTTP ${res.status} for counterparts`);
    const d = (await res.json()) as CounterpartList;
    const out: Found = [];
    for (const c of d.counterparts ?? []) {
      if (typeof c.name !== "string" || !c.name || typeof c.space !== "string" || !c.space || c.name === o.local) continue;
      if (typeof c.protocol === "number" && c.protocol !== PROTOCOL) continue;
      out.push({ health: { name: c.name, online: c.online !== false, ...(typeof c.asOf === "string" ? { asOf: c.asOf } : {}) }, transport: { kind: "counterpart", space: c.space } });
    }
    return out;
  };

  const bus = async (): Promise<Found> => {
    const res = await f(`${o.apiUrl}/api/capabilities`, { headers, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`ai-space answered HTTP ${res.status}`);
    const d = (await res.json()) as CapabilityList;
    const out: Found = [];
    for (const a of d.apps ?? []) {
      if (!a.peer || (a.app !== o.app && a.app !== `${a.peer}/${o.app}`) || !provides(a.provides, CAPABILITY)) continue;
      out.push({ health: { name: a.peer, online: a.health !== "down", ...(typeof a.asOf === "string" ? { asOf: a.asOf } : {}) }, transport: { kind: "bus" } });
    }
    return out;
  };

  const read = async (): Promise<Machines> => {
    const errors: string[] = [];
    const settle = async (which: "counterparts" | "bus", get: () => Promise<Found>): Promise<Found> => {
      try { return (kept[which] = await get()); }
      catch (e) {
        // Keep the last good list through a short outage; this machine always works.
        if (kept[which]) return kept[which]!;
        errors.push((e as Error).message);
        return [];
      }
    };
    const [fromCounterparts, fromBus] = await Promise.all([settle("counterparts", counterparts), settle("bus", bus)]);
    const byName = new Map<string, Found[number]>();
    for (const m of fromBus) byName.set(m.health.name, m);
    for (const m of fromCounterparts) byName.set(m.health.name, m);
    const peers = [...byName.keys()].sort();
    const value: Machines = { local: o.local, peers, peerHealth: peers.map((p) => byName.get(p)!.health), error: errors.length ? [...new Set(errors)].join("; ") : null };
    cache = { at: now(), value, transports: new Map(peers.map((p) => [p, byName.get(p)!.transport])) };
    return value;
  };

  const find = async (): Promise<Machines> => {
    if (cache && now() - cache.at < 30_000) return cache.value;
    reading ??= read().finally(() => { reading = null; });
    return cache ? cache.value : reading;
  };
  /** How `name` is reached: as last listed (a name not listed goes by the bus, as before). */
  const transport = async (name: string): Promise<Transport> => {
    await find();
    return cache?.transports.get(name) ?? { kind: "bus" };
  };
  return Object.assign(find, { transport });
}

/**
 * How long a forwarded request waits for the peer. A machine that went to sleep can leave its tunnel
 * accepting connections that never answer, so a read gives up soon and the page shows the machine as
 * unread instead of waiting with it; a write or a picture gets a minute; an execution, the AI's parse
 * and the calls of a move (`long`) keep the long wait they need.
 */
export interface Timeouts { read: number; write: number; long: number; counterpartRead: number }
/** A counterpart's read gets longer: its connection channel may be slow (a full list is over a megabyte). */
export const TIMEOUTS: Timeouts = { read: 12_000, write: 60_000, long: 16 * 60_000, counterpartRead: 30_000 };

/**
 * The wait for one request: `long` for an execution, a parse and a move, `read` for a GET of the list
 * (`counterpartRead` when the machine is a counterpart), `write` for the rest (pictures too).
 */
export function timeoutOf(env: Envelope, t: Timeouts = TIMEOUTS, long = false, via: Transport["kind"] = "bus"): number {
  const pathname = env.path.split("?")[0]!;
  if (long || (env.method === "POST" && (/^\/api\/todos\/\d+\/execute$/.test(pathname) || pathname === "/api/ai/parse"))) return t.long;
  if (env.method !== "GET" || pathname.startsWith("/blobs/")) return t.write;
  return via === "counterpart" ? t.counterpartRead : t.read;
}

/** "12 s", or milliseconds under a second (the tests' short waits). */
const waited = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/** How a forwarded request is sent: `long` for the calls of a move, which carry pictures over a slow link. */
export type Forward = (peer: string, env: Envelope, o?: { long?: boolean }) => Promise<Response>;

/** A request's answer as the page gets it: the status, content type and bytes as the machine gave them (the marker header stays behind). */
function answerOf(res: Response, bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  const type = res.headers.get("content-type");
  if (type) headers.set("content-type", type);
  if (type?.startsWith("image/")) { headers.set("cache-control", "private, max-age=3600"); headers.set("x-content-type-options", "nosniff"); }
  return new Response(bytes, { status: res.status, headers });
}

/** A service token for one counterpart: where to send, what to send, until when (ms). */
type ServiceToken = { url: string; token: string; until: number };

/** A token is used until this long before its `expiresAt`, so it does not run out on the way. */
const TOKEN_MARGIN_MS = 60_000;

/**
 * Send one request to another machine's instance: to a counterpart with a service token, or through
 * ai-space's bus. Either way the answer is `/api/remote`'s, which is the route's own answer (the bus
 * passes a capability's status, content type and body through unchanged, and so does the counterpart
 * path); a failure of ai-space itself is its own `{ ok: false, error }` with its status, passed on the
 * same way. 504 when the machine is silent past its wait.
 */
export function forwarder(o: {
  apiUrl: string; app: string; token: string; fetch?: typeof fetch; timeouts?: Partial<Timeouts>;
  /** How a machine is reached (machineFinder's `transport`); without it every machine goes by the bus. */
  transport?: (peer: string) => Promise<Transport> | Transport;
  now?: () => number;
}): Forward {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const t = { ...TIMEOUTS, ...o.timeouts };
  const tokens = new Map<string, ServiceToken>();
  const asking = new Map<string, Promise<ServiceToken>>();

  /** A service token for `space`, kept until shortly before it expires; `fresh` drops the kept one. */
  const tokenFor = (space: string, fresh = false): Promise<ServiceToken> => {
    if (fresh) tokens.delete(space);
    const have = tokens.get(space);
    if (have && now() < have.until) return Promise.resolve(have);
    const inFlight = asking.get(space);
    if (inFlight) return inFlight;
    const p = (async () => {
      const res = await f(`${o.apiUrl}/api/service-tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
        body: JSON.stringify({ space }),
        // Its own wait: requests that share one token request must not share one request's wait.
        signal: AbortSignal.timeout(10_000),
      });
      const d = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: unknown; token?: unknown; expiresAt?: unknown; error?: unknown };
      if (!res.ok || d.ok === false || typeof d.url !== "string" || !d.url || typeof d.token !== "string" || !d.token) {
        throw new Error(`no service token (${typeof d.error === "string" ? d.error : `HTTP ${res.status}`})`);
      }
      const expires = typeof d.expiresAt === "string" ? Date.parse(d.expiresAt) : NaN;
      // Without a readable expiry the token is used for a minute; a 401 replaces it sooner anyway.
      const until = Number.isFinite(expires) ? expires - TOKEN_MARGIN_MS : now() + 60_000;
      const st = { url: d.url.replace(/\/+$/, ""), token: d.token, until };
      tokens.set(space, st);
      return st;
    })().finally(() => asking.delete(space));
    asking.set(space, p);
    return p;
  };

  const viaBus = async (peer: string, env: Envelope, signal: AbortSignal): Promise<[Response, ArrayBuffer]> => {
    // The bus answers plain: a capability's answer passes through as it is.
    const { gzip: _, ...plain } = env;
    const res = await f(`${o.apiUrl}/api/call/${encodeURIComponent(peer)}/${encodeURIComponent(o.app)}/${CAPABILITY}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
      body: JSON.stringify(plain),
      signal,
    });
    return [res, await res.arrayBuffer()];
  };

  const viaCounterpart = async (space: string, env: Envelope, signal: AbortSignal): Promise<[Response, ArrayBuffer]> => {
    const send = async (st: ServiceToken) => {
      const res = await f(`${st.url}/api/remote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-space-service": st.token },
        // The answer may come back gzipped (`remoteAnswer`); an older machine ignores the ask.
        body: JSON.stringify({ ...env, gzip: true }),
        signal,
      });
      return [res, await res.arrayBuffer()] as [Response, ArrayBuffer];
    };
    const first = await send(await tokenFor(space));
    // 401: the token expired or was revoked (ai-todo's own routes never answer 401). Once more with a new one.
    if (first[0].status !== 401) return first;
    return send(await tokenFor(space, true));
  };

  const unreachable = (peer: string, e: unknown) => Response.json({ ok: false, error: `${peer} unreachable: ${(e as Error).message}` }, { status: 502 });

  return async (peer, env, how = {}) => {
    let way: Transport;
    try { way = o.transport ? await o.transport(peer) : { kind: "bus" }; } catch (e) { return unreachable(peer, e); }
    const ms = timeoutOf(env, t, how.long, way.kind);
    // One wait for the call and the answer's body (a retry after a 401 included); a link that stalls
    // halfway is as silent as one that never starts. A service token has its own short wait.
    const signal = AbortSignal.timeout(ms);
    let res: Response;
    let bytes: ArrayBuffer;
    try {
      [res, bytes] = way.kind === "counterpart" ? await viaCounterpart(way.space, env, signal) : await viaBus(peer, env, signal);
    } catch (e) {
      const name = (e as Error).name;
      if (name === "TimeoutError" || name === "AbortError") return Response.json({ ok: false, error: `machine ${peer} did not answer in ${waited(ms)}` }, { status: 504, headers: { "cache-control": "no-store" } });
      return unreachable(peer, e);
    }
    // A packed answer (counterpart path, `remoteAnswer`); without the marker it is plain, as from an older machine.
    if (res.headers.get(GZIP_MARK) !== "1") return answerOf(res, bytes);
    try { return answerOf(res, unpack(bytes)); }
    catch (e) {
      const big = (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
      return Response.json({ ok: false, error: big ? `${peer} sent an answer larger than ${MAX_UNPACKED / 1024 / 1024} MB unpacked` : `${peer} sent a packed answer that does not unpack (${(e as Error).message})` }, { status: 502, headers: { "cache-control": "no-store" } });
    }
  };
}

/** The page's request as an envelope; null when its body is over what the bus carries. */
export async function envelopeOf(req: Request, path: string): Promise<Envelope | null | "too-large"> {
  const method = req.method.toUpperCase();
  const base = readEnvelope({ method, path });
  if (!base) return null;
  if (method === "GET") return base;
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > MAX_FORWARD_BYTES) return "too-large";
  const contentType = req.headers.get("content-type") ?? undefined;
  return { ...base, ...(contentType ? { contentType } : {}), ...(bytes.byteLength ? { body64: Buffer.from(bytes).toString("base64") } : {}) };
}
