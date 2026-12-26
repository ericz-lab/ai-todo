/**
 * SQLite store: todos, their plans and records, their append-only history and their AI runs. Every
 * write logs an event, so a todo can always answer "where from, when". Plans and records may be
 * edited, but every earlier text is kept as a version (never lose history).
 */
import { Database } from "bun:sqlite";
import { PRIORITIES, SOURCES, STATUSES, type StatusCounts, type TodoSummary, type Draft, type Patch, type Priority, type Run, type Source, type Status, type Todo, type TodoEvent, type OperationRecord, type RecordImage, type PlanVersion, type RecordRevision, type RunTalk } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  priority INTEGER NOT NULL DEFAULT 0,
  due TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  project TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX IF NOT EXISTS todos_status ON todos(status, due);
CREATE TABLE IF NOT EXISTS todo_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS todo_events_todo ON todo_events(todo_id, id);
CREATE TABLE IF NOT EXISTS todo_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS todo_records_todo ON todo_records(todo_id, id);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  prompt TEXT NOT NULL,
  output TEXT NOT NULL DEFAULT '',
  error TEXT,
  call_id INTEGER,
  model TEXT,
  cost_usd REAL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_todo ON runs(todo_id, id);
`;

const VERSIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS todo_plan_versions (
  todo_id INTEGER NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  session TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (todo_id, version)
);
CREATE TABLE IF NOT EXISTS todo_record_revisions (
  record_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  content TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (record_id, revision)
);
`;

/**
 * The scheduled sweep (src/sweep.ts): its switch and interval (one row), one row per sweep that ran,
 * and the last judgement per todo, so a task is not judged again until it changes.
 */
const SWEEP_SCHEMA = `
CREATE TABLE IF NOT EXISTS sweep_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  interval_hours INTEGER NOT NULL DEFAULT 24,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS sweeps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  counts TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS sweep_verdicts (
  todo_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL,
  last_record_id INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL,
  kind TEXT,
  reason TEXT NOT NULL DEFAULT '',
  record_id INTEGER,
  run_id INTEGER,
  sweep_id INTEGER NOT NULL,
  judged_at TEXT NOT NULL
);
`;

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // Subtasks came later: a database from before them gets the column on open.
  const cols = db.query("PRAGMA table_info(todos)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "parent_id")) db.exec("ALTER TABLE todos ADD COLUMN parent_id INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS todos_parent ON todos(parent_id)");
  // Plans came later still: the current text and its version number on the todo, every version in its own table.
  if (!cols.some((c) => c.name === "plan")) db.exec("ALTER TABLE todos ADD COLUMN plan TEXT NOT NULL DEFAULT ''");
  if (!cols.some((c) => c.name === "plan_version")) db.exec("ALTER TABLE todos ADD COLUMN plan_version INTEGER NOT NULL DEFAULT 0");
  // A version per todo, for the chat cards' undo (it deletes only what was not changed since); existing todos start at 1.
  if (!cols.some((c) => c.name === "version")) db.exec("ALTER TABLE todos ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
  const recordCols = db.query("PRAGMA table_info(todo_records)").all() as { name: string }[];
  if (!recordCols.some(c => c.name === "attachments")) db.exec("ALTER TABLE todo_records ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
  // Editable records: the current revision on the record, every revision (0 = as appended) in its own table.
  if (!recordCols.some(c => c.name === "revision")) db.exec("ALTER TABLE todo_records ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
  if (!recordCols.some(c => c.name === "edited_at")) db.exec("ALTER TABLE todo_records ADD COLUMN edited_at TEXT");
  db.exec(VERSIONS_SCHEMA);
  // The done list pages newest first by when each was finished (keyset on done_at, id).
  db.exec("CREATE INDEX IF NOT EXISTS todos_done ON todos(status, done_at DESC, id DESC)");
  // The week's trend reads the done events by time; without this it scans every event.
  db.exec("CREATE INDEX IF NOT EXISTS todo_events_kind ON todo_events(kind, at)");
  db.exec(SWEEP_SCHEMA);
  // A run that is a conversation in ai-space (src/talks.ts): which one, and how it was when last read.
  const runCols = db.query("PRAGMA table_info(runs)").all() as { name: string }[];
  for (const c of ["talk_id", "talk_url", "talk_state", "talk_error", "talk_at", "talk_changed"]) if (!runCols.some((x) => x.name === c)) db.exec(`ALTER TABLE runs ADD COLUMN ${c} TEXT`);
  db.exec("CREATE INDEX IF NOT EXISTS runs_talk ON runs(talk_id) WHERE talk_id IS NOT NULL");
  return db;
}

/** Every read of todos goes through this, so each row carries its subtask counts. */
const SELECT_TODOS = `SELECT todos.*,
  (SELECT COUNT(*) FROM todos c WHERE c.parent_id = todos.id) AS sub_total,
  (SELECT COUNT(*) FROM todos c WHERE c.parent_id = todos.id AND c.status = 'done') AS sub_done
  FROM todos`;

/** How many characters of the notes a list row carries (the page shows 80, whitespace collapsed). */
export const NOTES_EXCERPT = 120;
/** Read a little more than the excerpt so collapsing whitespace still leaves NOTES_EXCERPT characters. */
const NOTES_EXCERPT_SCAN = 400;
/** The page's list: the same rows without the plan and with the first characters of the notes only. */
const SELECT_SUMMARIES = `SELECT todos.id, todos.title, substr(todos.notes, 1, ${NOTES_EXCERPT_SCAN}) AS notes_excerpt, todos.status, todos.priority, todos.due, todos.tags,
  todos.project, todos.parent_id, todos.plan_version, todos.created_at, todos.updated_at, todos.done_at,
  (SELECT COUNT(*) FROM todos c WHERE c.parent_id = todos.id) AS sub_total,
  (SELECT COUNT(*) FROM todos c WHERE c.parent_id = todos.id AND c.status = 'done') AS sub_done
  FROM todos`;

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

const toTodo = (r: Row): Todo => ({
  id: r.id as number,
  title: r.title as string,
  notes: r.notes as string,
  plan: (r.plan as string | undefined) ?? "",
  planVersion: (r.plan_version as number | undefined) ?? 0,
  status: r.status as Status,
  priority: r.priority as Priority,
  due: (r.due as string | null) ?? null,
  tags: JSON.parse(r.tags as string) as string[],
  project: (r.project as string | null) ?? null,
  source: r.source as Source,
  parentId: (r.parent_id as number | null) ?? null,
  subtasks: { total: (r.sub_total as number | undefined) ?? 0, done: (r.sub_done as number | undefined) ?? 0 },
  position: r.position as number,
  version: (r.version as number | undefined) ?? 1,
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
  doneAt: (r.done_at as string | null) ?? null,
});
const toSummary = (r: Row): TodoSummary => ({
  id: r.id as number,
  title: r.title as string,
  notesExcerpt: String(r.notes_excerpt ?? "").replace(/\s+/g, " ").trim().slice(0, NOTES_EXCERPT),
  planVersion: (r.plan_version as number | undefined) ?? 0,
  status: r.status as Status,
  priority: r.priority as Priority,
  due: (r.due as string | null) ?? null,
  tags: JSON.parse(r.tags as string) as string[],
  project: (r.project as string | null) ?? null,
  parentId: (r.parent_id as number | null) ?? null,
  subtasks: { total: (r.sub_total as number | undefined) ?? 0, done: (r.sub_done as number | undefined) ?? 0 },
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
  doneAt: (r.done_at as string | null) ?? null,
});
const toEvent = (r: Row): TodoEvent => ({ id: r.id as number, todoId: r.todo_id as number, kind: r.kind as string, data: JSON.parse(r.data as string), at: r.at as string });
const toRun = (r: Row): Run => ({
  id: r.id as number, todoId: r.todo_id as number, status: r.status as Run["status"], prompt: r.prompt as string, output: r.output as string,
  error: (r.error as string | null) ?? null, callId: (r.call_id as number | null) ?? null, model: (r.model as string | null) ?? null,
  costUsd: (r.cost_usd as number | null) ?? null, startedAt: r.started_at as string, finishedAt: (r.finished_at as string | null) ?? null,
  talk: r.talk_id ? { id: r.talk_id as string, url: (r.talk_url as string | null) ?? "", state: r.talk_state as RunTalk["state"], ...(r.talk_error ? { error: r.talk_error as string } : {}) } : null,
});

// ---- validation, shared by the API, the chat actions and the CLI

const DUE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;

export function cleanTitle(v: unknown): string {
  const t = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!t) throw new Error("title is required");
  return t.slice(0, 300);
}
export function cleanDue(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim();
  if (!DUE_RE.test(s) || Number.isNaN(Date.parse(s))) throw new Error(`due must be YYYY-MM-DD or YYYY-MM-DDTHH:MM, got ${s}`);
  return s;
}
export function cleanPriority(v: unknown): Priority {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  if (!PRIORITIES.includes(n as Priority)) throw new Error(`priority must be 0..3, got ${String(v)}`);
  return n as Priority;
}
export function cleanTags(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,，\s]+/) : [];
  const out: string[] = [];
  for (const t of list) {
    const s = String(t ?? "").trim().replace(/^#/, "").slice(0, 40);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 12);
}
export function cleanProject(v: unknown): string | null {
  const s = String(v ?? "").trim().slice(0, 80);
  return s || null;
}
export function cleanNotes(v: unknown): string {
  return String(v ?? "").trim().slice(0, 20_000);
}
export const PLAN_MAX = 50_000;
/** A plan may be empty (cleared); it must be text and is refused, not cut, past PLAN_MAX. */
export function cleanPlan(v: unknown): string {
  if (typeof v !== "string") throw new Error("plan content must be text");
  if (v.length > PLAN_MAX) throw new Error(`plan exceeds ${PLAN_MAX} characters`);
  return v.trim();
}
/** Reject invalid records instead of silently losing text. */
export function cleanRecord(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new Error("record content is required");
  if (v.length > 20_000) throw new Error("record content exceeds 20000 characters");
  return v.trim();
}

export function cleanStatus(v: unknown): Status {
  const s = String(v ?? "");
  if (!STATUSES.includes(s as Status)) throw new Error(`status must be one of ${STATUSES.join(", ")}, got ${s}`);
  return s as Status;
}
/** A parent reference: null for none, else a positive id; whether it may be a parent is checked on write. */
export function cleanParent(v: unknown): number | null {
  if (v === null || v === undefined || v === "" || v === 0) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`parentId must be a todo id, got ${String(v)}`);
  return n;
}
export function cleanDraft(v: unknown): Draft {
  const d = (v ?? {}) as Record<string, unknown>;
  const parentId = cleanParent(d.parentId);
  const plan = d.plan === undefined || d.plan === null ? "" : cleanPlan(d.plan);
  return { title: cleanTitle(d.title), notes: cleanNotes(d.notes), due: cleanDue(d.due), priority: cleanPriority(d.priority), tags: cleanTags(d.tags), project: cleanProject(d.project), ...(parentId ? { parentId } : {}), ...(plan ? { plan } : {}) };
}
export function cleanPatch(v: unknown): Patch {
  const p = (v ?? {}) as Record<string, unknown>;
  const out: Patch = {};
  if ("title" in p) out.title = cleanTitle(p.title);
  if ("notes" in p) out.notes = cleanNotes(p.notes);
  if ("status" in p) out.status = cleanStatus(p.status);
  if ("priority" in p) out.priority = cleanPriority(p.priority);
  if ("due" in p) out.due = cleanDue(p.due);
  if ("tags" in p) out.tags = cleanTags(p.tags);
  if ("project" in p) out.project = cleanProject(p.project);
  if ("parentId" in p) out.parentId = cleanParent(p.parentId);
  return out;
}

// ---- todos

/**
 * `before` pages the done list: the `nextBefore` of the previous page, `<doneAt>|<id>` of its last row
 * (only with status done, which is ordered by done_at then id, newest first).
 */
export type ListFilter = { status?: Status | "active" | "all"; q?: string; tag?: string; project?: string; limit?: number; before?: string };

const ACTIVE_WHERE = "status IN ('open','doing') AND NOT EXISTS (SELECT 1 FROM todos p WHERE p.id = todos.parent_id AND p.status = 'deferred')";

/** A done-list cursor `<doneAt>|<id>`; an empty doneAt is the zone of rows finished without a time. */
export function cleanCursor(v: unknown): { doneAt: string | null; id: number } {
  const m = /^([^|]*)\|(\d+)$/.exec(String(v ?? ""));
  if (!m || (m[1] && Number.isNaN(Date.parse(m[1]))) || !Number(m[2])) throw new Error("before must be <doneAt>|<id> from nextBefore");
  return { doneAt: m[1] || null, id: Number(m[2]) };
}
/** The cursor of a done row, for the page after it. */
export const cursorOf = (t: { doneAt: string | null; id: number }) => `${t.doneAt ?? ""}|${t.id}`;

function whereOf(f: ListFilter): { sql: string; args: (string | number)[]; status: string } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const status = f.status ?? "active";
  if (status === "active") where.push(ACTIVE_WHERE);
  else if (status !== "all") { where.push("status = ?"); args.push(status); }
  if (f.q) { where.push("(title LIKE ? OR notes LIKE ? OR plan LIKE ? OR tags LIKE ? OR project LIKE ?)"); const like = `%${f.q}%`; args.push(like, like, like, like, like); }
  if (f.tag) { where.push("tags LIKE ?"); args.push(`%${JSON.stringify(f.tag)}%`); }
  if (f.project) { where.push("project = ?"); args.push(f.project); }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args, status };
}

function queryTodos(db: Database, f: ListFilter, select: string): Row[] {
  const w = whereOf(f);
  const args = [...w.args];
  let where = w.sql;
  let order: string;
  if (w.status === "done") {
    // Newest finished first; NULL done_at (never expected) sorts last and is reachable by its own cursor zone.
    if (f.before !== undefined) {
      const c = cleanCursor(f.before);
      const cond = c.doneAt === null ? "(done_at IS NULL AND id < ?)" : "(done_at < ? OR (done_at = ? AND id < ?) OR done_at IS NULL)";
      where = `${where ? `${where} AND` : "WHERE"} ${cond}`;
      if (c.doneAt === null) args.push(c.id); else args.push(c.doneAt, c.doneAt, c.id);
    }
    order = "ORDER BY done_at DESC, id DESC";
  } else {
    if (f.before !== undefined) throw new Error("before pages the done list only (status=done)");
    order = `ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'review' THEN 1 WHEN 'open' THEN 2 WHEN 'done' THEN 3 ELSE 4 END,
      CASE WHEN status IN ('done','dropped') THEN updated_at END DESC,
      CASE WHEN due IS NULL THEN 1 ELSE 0 END, due, priority DESC, position, id`;
  }
  args.push(Math.min(Math.max(f.limit ?? 500, 1), 2000));
  return db.query(`${select} ${where} ${order} LIMIT ?`).all(...args) as Row[];
}

export function listTodos(db: Database, f: ListFilter = {}): Todo[] {
  return queryTodos(db, f, SELECT_TODOS).map(toTodo);
}

/** The lean rows of the page's list: no plan, notes cut to NOTES_EXCERPT characters. */
export function listTodoSummaries(db: Database, f: ListFilter = {}): TodoSummary[] {
  return queryTodos(db, f, SELECT_SUMMARIES).map(toSummary);
}

/** How many todos match a filter (the cursor and the limit aside), for "N of M" on a paged list. */
export function countTodos(db: Database, f: ListFilter = {}): number {
  const w = whereOf(f);
  return (db.query(`SELECT COUNT(*) AS n FROM todos ${w.sql}`).get(...w.args) as { n: number }).n;
}

/** The size of each stage, in one pass: the sidebar shows them whatever view is open. */
export function statusCounts(db: Database): StatusCounts {
  const rows = db.query("SELECT status, COUNT(*) AS n FROM todos GROUP BY status").all() as { status: string; n: number }[];
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const active = (db.query(`SELECT COUNT(*) AS n FROM todos WHERE ${ACTIVE_WHERE}`).get() as { n: number }).n;
  return { active, review: by.review ?? 0, deferred: by.deferred ?? 0, done: by.done ?? 0 };
}

export function getTodo(db: Database, id: number): Todo | null {
  const r = db.query(`${SELECT_TODOS} WHERE id = ?`).get(id) as Row | null;
  return r ? toTodo(r) : null;
}

/** The subtasks of a todo, every status: open ones first, then in the order they were made. */
export function listSubtasks(db: Database, parentId: number): Todo[] {
  return (db.query(`${SELECT_TODOS} WHERE parent_id = ?
    ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'review' THEN 1 WHEN 'open' THEN 2 WHEN 'done' THEN 3 ELSE 4 END, position, id`).all(parentId) as Row[]).map(toTodo);
}

/** A todo may become a subtask of `parentId` when that todo exists, is not itself a subtask, and is not the todo; a todo with subtasks stays on top. */
function checkParent(db: Database, parentId: number | null | undefined, childId?: number): void {
  if (parentId == null) return;
  if (childId !== undefined && parentId === childId) throw new Error("a todo cannot be its own subtask");
  const parent = db.query("SELECT parent_id FROM todos WHERE id = ?").get(parentId) as { parent_id: number | null } | null;
  if (!parent) throw new Error(`no todo #${parentId} to be the parent`);
  if (parent.parent_id != null) throw new Error(`#${parentId} is itself a subtask; subtasks go one level deep`);
  if (childId !== undefined && (db.query("SELECT 1 FROM todos WHERE parent_id = ? LIMIT 1").get(childId))) throw new Error(`#${childId} has subtasks of its own and cannot become one`);
}

export function addEvent(db: Database, todoId: number, kind: string, data: Record<string, unknown> = {}, at = now()): TodoEvent {
  const r = db.query("INSERT INTO todo_events (todo_id, kind, data, at) VALUES (?, ?, ?, ?) RETURNING *").get(todoId, kind, JSON.stringify(data), at) as Row;
  return toEvent(r);
}
export function listEvents(db: Database, todoId: number, limit = 100): TodoEvent[] {
  return (db.query("SELECT * FROM todo_events WHERE todo_id = ? ORDER BY id DESC LIMIT ?").all(todoId, limit) as Row[]).map(toEvent);
}

const toRecord = (r: Row): OperationRecord => ({
  id: r.id as number, todoId: r.todo_id as number, content: r.content as string,
  source: r.source as Source, createdAt: r.created_at as string, attachments: JSON.parse(r.attachments as string),
  revision: (r.revision as number | undefined) ?? 0, editedAt: (r.edited_at as string | null | undefined) ?? null,
});
const toRevision = (r: Row): RecordRevision => ({
  recordId: r.record_id as number, revision: r.revision as number, content: r.content as string,
  attachments: JSON.parse(r.attachments as string), source: r.source as Source, createdAt: r.created_at as string,
});
const toPlanVersion = (r: Row): PlanVersion => ({
  todoId: r.todo_id as number, version: r.version as number, content: r.content as string, source: r.source as Source, createdAt: r.created_at as string,
});

/** A write based on an older version or revision than the stored one; `current` is what is there now. */
export class ConflictError extends Error {
  constructor(message: string, public current: Record<string, unknown>) { super(message); }
}

/** One transaction per append: simultaneous writers never replace each other's entries. `origin` adds to the event (the sweep that wrote it). */
export function appendRecord(db: Database, todoId: number, content: unknown, source: Source = "manual", attachments: RecordImage[] = [], createdAt?: string, origin: Record<string, unknown> = {}): OperationRecord | null {
  const text = attachments.length && content === "" ? "" : cleanRecord(content);
  if (!SOURCES.includes(source)) throw new Error("invalid record source");
  return db.transaction(() => {
    if (!getTodo(db, todoId)) return null;
    const t = now();
    // A record moved from another machine keeps the time it was written; the event is of now.
    const row = db.query("INSERT INTO todo_records (todo_id, content, source, created_at, attachments) VALUES (?, ?, ?, ?, ?) RETURNING *")
      .get(todoId, text, source, createdAt ?? t, JSON.stringify(attachments)) as Row;
    db.query("UPDATE todos SET updated_at = ? WHERE id = ?").run(t, todoId);
    addEvent(db, todoId, "record-added", { source, recordId: row.id, ...origin }, t);
    return toRecord(row);
  })();
}

/** A record's own time as a request gives it (a move from another machine): a past ISO instant, else undefined. */
export function cleanRecordTime(v: unknown): string | undefined {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms <= Date.now() ? new Date(ms).toISOString() : undefined;
}

/** Newest first, with a stable id cursor so new appends cannot shift older pages. */
export function listRecords(db: Database, todoId: number, limit = 50, before?: number): OperationRecord[] {
  return (db.query("SELECT * FROM todo_records WHERE todo_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?")
    .all(todoId, before ?? null, before ?? null, Math.min(Math.max(limit, 1), 101)) as Row[]).map(toRecord);
}

export function getRecord(db: Database, todoId: number, recordId: number): OperationRecord | null {
  const r = db.query("SELECT * FROM todo_records WHERE id = ? AND todo_id = ?").get(recordId, todoId) as Row | null;
  return r ? toRecord(r) : null;
}

/**
 * Edit a record's text. The record keeps its id, time and author (`source`); the text it had is kept as a
 * revision (the first edit also keeps revision 0, the text as appended), and a `record-edited` event
 * names the new revision. `expectedRevision`, when given, must be the stored one, else ConflictError.
 * Returns null when the todo or the record is not there.
 */
export function editRecord(db: Database, todoId: number, recordId: number, content: unknown, source: Source = "manual", expectedRevision?: number): OperationRecord | null {
  if (!SOURCES.includes(source)) throw new Error("invalid record source");
  return db.transaction(() => {
    if (!getTodo(db, todoId)) return null;
    const before = getRecord(db, todoId, recordId);
    if (!before) return null;
    // An image record may lose its text, as it may be appended without one.
    const text = before.attachments?.length && typeof content === "string" && !content.trim() ? "" : cleanRecord(content);
    if (expectedRevision !== undefined && expectedRevision !== before.revision) {
      throw new ConflictError(`record #${recordId} was edited meanwhile (revision ${before.revision}, not ${expectedRevision})`, { record: before });
    }
    if (text === before.content) return before;
    const t = now();
    const attachments = JSON.stringify(before.attachments ?? []);
    const insert = db.query("INSERT OR IGNORE INTO todo_record_revisions (record_id, revision, content, attachments, source, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    if (before.revision === 0) insert.run(recordId, 0, before.content, attachments, before.source, before.createdAt);
    const revision = before.revision + 1;
    insert.run(recordId, revision, text, attachments, source, t);
    const row = db.query("UPDATE todo_records SET content = ?, revision = ?, edited_at = ? WHERE id = ? RETURNING *").get(text, revision, t, recordId) as Row;
    db.query("UPDATE todos SET updated_at = ? WHERE id = ?").run(t, todoId);
    addEvent(db, todoId, "record-edited", { source, recordId, revision }, t);
    return toRecord(row);
  })();
}

/** Every revision of a record, oldest first; a record never edited answers its one text as revision 0. */
export function listRecordRevisions(db: Database, todoId: number, recordId: number): RecordRevision[] | null {
  const record = getRecord(db, todoId, recordId);
  if (!record) return null;
  const rows = (db.query("SELECT * FROM todo_record_revisions WHERE record_id = ? ORDER BY revision").all(recordId) as Row[]).map(toRevision);
  return rows.length ? rows : [{ recordId, revision: 0, content: record.content, attachments: record.attachments ?? [], source: record.source, createdAt: record.createdAt }];
}

// ---- plans

/**
 * Write a todo's plan as a new version, in one transaction with the todo's cached copy and a
 * `plan-edited { source, version }` event (the event holds the number, the text is in the version).
 * `expectedVersion`, when given, must be the current version, else ConflictError (two windows, or the
 * AI and the person, never overwrite each other unseen). `session` names one editor's typing: a save
 * with the same session and source as the latest version, within EDIT_WINDOW_MS of it, rewrites that
 * version instead of adding one per pause, as `mergeEdit` does for notes. A save with the text already
 * there changes nothing. Returns null when there is no such todo.
 */
export function setPlan(db: Database, todoId: number, content: unknown, source: Source = "manual", opts: { expectedVersion?: number; session?: string; origin?: Record<string, unknown> } = {}): { todo: Todo; version: PlanVersion | null; merged: boolean } | null {
  if (!SOURCES.includes(source)) throw new Error(`bad source ${source}`);
  const text = cleanPlan(content);
  const session = opts.session ? String(opts.session).slice(0, 64) : null;
  return db.transaction(() => {
    const before = getTodo(db, todoId);
    if (!before) return null;
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== before.planVersion) {
      throw new ConflictError(`the plan of #${todoId} was changed meanwhile (version ${before.planVersion}, not ${opts.expectedVersion})`, { plan: before.plan, planVersion: before.planVersion });
    }
    if (text === before.plan) return { todo: before, version: getPlanVersion(db, todoId, before.planVersion), merged: false };
    const t = now();
    const last = before.planVersion ? db.query("SELECT * FROM todo_plan_versions WHERE todo_id = ? AND version = ?").get(todoId, before.planVersion) as Row | null : null;
    const merge = !!last && !!session && last.session === session && last.source === source && Date.parse(t) - Date.parse(last.created_at as string) <= EDIT_WINDOW_MS;
    let version: number;
    if (merge) {
      version = before.planVersion;
      db.query("UPDATE todo_plan_versions SET content = ?, created_at = ? WHERE todo_id = ? AND version = ?").run(text, t, todoId, version);
      const ev = db.query("SELECT id FROM todo_events WHERE todo_id = ? AND kind = 'plan-edited' AND json_extract(data, '$.version') = ? ORDER BY id DESC LIMIT 1").get(todoId, version) as { id: number } | null;
      if (ev) db.query("UPDATE todo_events SET at = ? WHERE id = ?").run(t, ev.id);
      else addEvent(db, todoId, "plan-edited", { source, version, ...opts.origin }, t);
    } else {
      version = before.planVersion + 1;
      db.query("INSERT INTO todo_plan_versions (todo_id, version, content, source, session, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(todoId, version, text, source, session, t);
      addEvent(db, todoId, "plan-edited", { source, version, ...opts.origin }, t);
    }
    db.query("UPDATE todos SET plan = ?, plan_version = ?, version = version + 1, updated_at = ? WHERE id = ?").run(text, version, t, todoId);
    return { todo: getTodo(db, todoId)!, version: getPlanVersion(db, todoId, version), merged: merge };
  })();
}

export function getPlanVersion(db: Database, todoId: number, version: number): PlanVersion | null {
  const r = db.query("SELECT * FROM todo_plan_versions WHERE todo_id = ? AND version = ?").get(todoId, version) as Row | null;
  return r ? toPlanVersion(r) : null;
}

/** Every version of a plan, newest first, without the text: its length and first line stand in for it. */
export function listPlanVersions(db: Database, todoId: number): (Omit<PlanVersion, "content"> & { chars: number; excerpt: string })[] {
  return (db.query("SELECT todo_id, version, source, created_at, length(content) AS chars, substr(content, 1, 120) AS excerpt FROM todo_plan_versions WHERE todo_id = ? ORDER BY version DESC").all(todoId) as Row[])
    .map((r) => ({ todoId: r.todo_id as number, version: r.version as number, source: r.source as Source, createdAt: r.created_at as string, chars: r.chars as number, excerpt: String(r.excerpt).replace(/\s+/g, " ").trim() }));
}

export function createTodo(db: Database, draft: Draft, source: Source = "manual", origin: Record<string, unknown> = {}): Todo {
  if (!SOURCES.includes(source)) throw new Error(`bad source ${source}`);
  const d = cleanDraft(draft);
  checkParent(db, d.parentId);
  const t = now();
  const pos = ((db.query("SELECT COALESCE(MAX(position), 0) AS m FROM todos").get() as { m: number }).m) + 1;
  const r = db.query(`INSERT INTO todos (title, notes, status, priority, due, tags, project, source, parent_id, position, created_at, updated_at)
    VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
    .get(d.title, d.notes ?? "", d.priority ?? 0, d.due ?? null, JSON.stringify(d.tags ?? []), d.project ?? null, source, d.parentId ?? null, pos, t, t) as Row;
  const todo = toTodo(r);
  addEvent(db, todo.id, "created", { source, ...(todo.parentId ? { parentId: todo.parentId } : {}), ...origin }, t);
  if (todo.parentId) addEvent(db, todo.parentId, "subtask-added", { source, id: todo.id, title: todo.title }, t);
  if (d.plan) return setPlan(db, todo.id, d.plan, source)!.todo;
  return todo;
}

/** Fields the page autosaves as they are typed. */
const TYPED = ["title", "notes"];
/** How long after the last keystroke-save a new save still belongs to the same edit. */
export const EDIT_WINDOW_MS = 60_000;
/**
 * A typing session is one change: the page saves the title and the notes every half second while
 * they are typed, so without this each pause (and each IME syllable) became its own history line.
 * A save of the same typed field(s), from the same source, within EDIT_WINDOW_MS of the todo's
 * latest event (itself such an edit) extends that event: `from` stays what it was before the
 * session, `to` and `at` move to now. Returns false when the save is a change of its own.
 */
function mergeEdit(db: Database, id: number, source: Source, changed: Record<string, unknown>, t: string): boolean {
  const keys = Object.keys(changed);
  if (!keys.every((k) => TYPED.includes(k))) return false;
  const last = db.query("SELECT * FROM todo_events WHERE todo_id = ? ORDER BY id DESC LIMIT 1").get(id) as Row | null;
  if (!last || last.kind !== "edited") return false;
  const e = toEvent(last);
  const prev = e.data.changed as Record<string, { from: unknown; to: unknown }> | undefined;
  if (e.data.source !== source || !prev || Object.keys(prev).sort().join() !== keys.sort().join()) return false;
  if (Date.parse(t) - Date.parse(e.at) > EDIT_WINDOW_MS) return false;
  const merged: Record<string, unknown> = {};
  for (const k of keys) merged[k] = { from: prev[k]!.from, to: (changed[k] as { to: unknown }).to };
  db.query("UPDATE todo_events SET data = ?, at = ? WHERE id = ?").run(JSON.stringify({ ...e.data, changed: merged }), t, e.id);
  return true;
}

/** `origin` adds to the event's data (the run that sent a todo to review, say). */
export function updateTodo(db: Database, id: number, patch: Patch, source: Source = "manual", origin: Record<string, unknown> = {}): Todo | null {
  const before = getTodo(db, id);
  if (!before) return null;
  const p = cleanPatch(patch);
  if ("parentId" in p) checkParent(db, p.parentId, id);
  const changed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    const old = before[k as keyof Patch];
    if (JSON.stringify(old) !== JSON.stringify(v)) changed[k] = { from: old, to: v };
  }
  if (!Object.keys(changed).length) return before;
  const t = now();
  const next = { ...before, ...p };
  const doneAt = next.status === "done" ? (before.status === "done" ? before.doneAt : t) : null;
  db.transaction(() => {
    db.query(`UPDATE todos SET title = ?, notes = ?, status = ?, priority = ?, due = ?, tags = ?, project = ?, parent_id = ?, version = version + 1, updated_at = ?, done_at = ? WHERE id = ?`)
      .run(next.title, next.notes, next.status, next.priority, next.due, JSON.stringify(next.tags), next.project, next.parentId, t, doneAt, id);
    const kind = "status" in changed ? String(next.status) : "edited";
    if (kind !== "edited" || !mergeEdit(db, id, source, changed, t)) addEvent(db, id, kind, { source, changed, ...origin }, t);
    // Finishing a todo finishes its steps still open; each gets its own history line.
    if (changed.status && next.status === "done") {
      for (const sub of listSubtasks(db, id)) if (sub.status === "open" || sub.status === "doing" || sub.status === "review" || sub.status === "deferred") updateTodo(db, sub.id, { status: "done" }, source);
    }
  })();
  return getTodo(db, id);
}

/** The prefix of the record a rejection appends; the reason follows it. */
export const REJECT_PREFIX = "验收不通过：";

/**
 * The person's verdict on a todo awaiting acceptance (status review), in one transaction.
 * accept: done (its unfinished subtasks with it), the `done` event as for any completion.
 * reject: the reason is required; it is appended as an operation record (so the next execution and the
 * chat see it), the todo goes back to doing, and a `review-rejected { source, reason, recordId }` event
 * keeps the round. A todo not in review is a ConflictError carrying it. Null when there is no such todo.
 */
export function reviewTodo(db: Database, id: number, verdict: unknown, reason: unknown, source: Source = "manual"): Todo | null {
  if (verdict !== "accept" && verdict !== "reject") throw new Error("verdict must be accept or reject");
  const why = verdict === "reject" ? cleanReason(reason) : "";
  return db.transaction(() => {
    const before = getTodo(db, id);
    if (!before) return null;
    if (before.status !== "review") throw new ConflictError(`#${id} is not awaiting acceptance (status ${before.status})`, { todo: before });
    if (verdict === "accept") return updateTodo(db, id, { status: "done" }, source, { verdict: "accept" });
    const record = appendRecord(db, id, `${REJECT_PREFIX}${why}`, source)!;
    updateTodo(db, id, { status: "doing" }, source, { verdict: "reject" });
    addEvent(db, id, "review-rejected", { source, reason: why, recordId: record.id });
    return getTodo(db, id);
  })();
}
/** A rejection must say why; the reason becomes a record, so the same limits apply. */
export function cleanReason(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new Error("a rejection needs a reason");
  if (s.length > 4000) throw new Error("reason exceeds 4000 characters");
  return s;
}

/** Deleting a todo deletes its subtasks with it; every one leaves a `deleted` line (`origin` adds to it: the caller, a card's undo). */
export function deleteTodo(db: Database, id: number, source: Source = "manual", origin: Record<string, unknown> = {}): boolean {
  const before = getTodo(db, id);
  if (!before) return false;
  db.transaction(() => {
    for (const sub of listSubtasks(db, id)) deleteTodo(db, sub.id, source, origin);
    db.query("DELETE FROM todos WHERE id = ?").run(id);
    addEvent(db, id, "deleted", { source, title: before.title, ...(before.parentId ? { parentId: before.parentId } : {}), ...origin });
  })();
  return true;
}

/**
 * A chat card's undo (ai-space docs/chat-cards.md), all in one transaction: each todo whose version is
 * still the one the card was printed with is deleted (its subtasks with it); one changed since, or
 * holding a subtask the request does not name or that changed, is left alone and answered as it is now with
 * `changed`; an id that no longer exists is answered `removed` (an undo is idempotent).
 */
export function undoTodos(db: Database, items: { id: number; version?: number }[], source: Source, origin: Record<string, unknown> = {}): ({ id: number; removed: true } | { id: number; removed: false; todo: Todo })[] {
  const named = new Map(items.map((i) => [i.id, i.version]));
  const changed = (t: Todo) => named.get(t.id) !== undefined && named.get(t.id) !== t.version;
  return db.transaction(() => items.map(({ id }) => {
    const todo = getTodo(db, id);
    if (!todo) return { id, removed: true as const };
    // Deleting a parent takes its subtasks along: each must be named and unchanged too.
    const stale = changed(todo) || listSubtasks(db, id).some((s) => !named.has(s.id) || changed(s));
    if (stale) return { id, removed: false as const, todo };
    deleteTodo(db, id, source, origin);
    return { id, removed: true as const };
  }))();
}

/** Explicit ordering among open todos: `ids` in the wanted order get positions 1..n. */
/**
 * A mark of the list as it stands, which moves whenever anything the page shows changes: a todo added,
 * edited, moved, reordered or deleted, a record or a plan written (every change writes or touches a
 * `todo_events` row, and an edit coalesced into the last event moves its `at`). The page polls it
 * (`GET /api/changes`) to show changes made elsewhere, such as the assistant's planner through the CLI.
 * Opaque: compare for equality only.
 */
export function changeMark(db: Database): string {
  const r = db.query(`SELECT (SELECT count(*) FROM todos) AS n, (SELECT max(updated_at) FROM todos) AS u, (SELECT total(position * id) FROM todos) AS p,
    (SELECT max(id) FROM todo_events) AS e, (SELECT max(at) FROM todo_events) AS a, (SELECT max(talk_changed) FROM runs WHERE talk_id IS NOT NULL) AS t`).get() as { n: number; u: string | null; p: number; e: number | null; a: string | null; t: string | null };
  return [r.n, r.u ?? "", r.p, r.e ?? 0, r.a ?? "", r.t ?? ""].join("|");
}

export function reorderTodos(db: Database, ids: number[]): void {
  const tx = db.transaction((list: number[]) => {
    list.forEach((id, i) => db.query("UPDATE todos SET position = ? WHERE id = ?").run(i + 1, id));
  });
  tx(ids);
}

export function tagCounts(db: Database, status: ListFilter["status"] = "active"): { tag: string; n: number }[] {
  // Only the tags column: the full rows carry every plan, and this runs on each list read.
  const counts = new Map<string, number>();
  for (const r of queryTodos(db, { status }, "SELECT tags FROM todos")) for (const tag of JSON.parse(r.tags as string) as string[]) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts].map(([tag, n]) => ({ tag, n })).sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
}
export function projectCounts(db: Database, status: ListFilter["status"] = "active"): { project: string; n: number }[] {
  const where = status === "active" ? ACTIVE_WHERE : status === "all" ? "1 = 1" : "status = ?";
  const args = status === "active" || status === "all" ? [] : [status];
  return db.query(`SELECT project, COUNT(*) AS n FROM todos WHERE ${where} AND project IS NOT NULL GROUP BY project ORDER BY n DESC, project`).all(...args) as { project: string; n: number }[];
}

// ---- runs

/** `origin` adds to the `run-started` event: what started the run when it was not the person (the scheduled sweep). */
export function createRun(db: Database, todoId: number, prompt: string, model: string | null, origin: Record<string, unknown> = {}): Run {
  const r = db.query("INSERT INTO runs (todo_id, prompt, model, started_at) VALUES (?, ?, ?, ?) RETURNING *").get(todoId, prompt, model, now()) as Row;
  addEvent(db, todoId, "run-started", { runId: r.id, ...origin });
  return toRun(r);
}
export function finishRun(db: Database, id: number, result: { ok: boolean; output: string; error?: string; callId?: number | null; model?: string | null; costUsd?: number | null }): Run {
  const r = db.query(`UPDATE runs SET status = ?, output = ?, error = ?, call_id = ?, model = COALESCE(?, model), cost_usd = ?, finished_at = ? WHERE id = ? RETURNING *`)
    .get(result.ok ? "ok" : "error", result.output, result.error ?? null, result.callId ?? null, result.model ?? null, result.costUsd ?? null, now(), id) as Row;
  const run = toRun(r);
  addEvent(db, run.todoId, result.ok ? "run-finished" : "run-failed", { runId: id, error: result.error ?? null, chars: result.output.length });
  return run;
}
export function listRuns(db: Database, todoId: number, limit = 20): Run[] {
  return (db.query("SELECT * FROM runs WHERE todo_id = ? ORDER BY id DESC LIMIT ?").all(todoId, limit) as Row[]).map(toRun);
}
export function getRun(db: Database, id: number): Run | null {
  const r = db.query("SELECT * FROM runs WHERE id = ?").get(id) as Row | null;
  return r ? toRun(r) : null;
}
export function runningRun(db: Database, todoId: number): Run | null {
  const r = db.query("SELECT * FROM runs WHERE todo_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(todoId) as Row | null;
  return r ? toRun(r) : null;
}
/** Runs left `running` by a crash are closed on boot so a todo can be executed again; a conversation goes on in ai-space without this process. */
export function abandonRuns(db: Database): number {
  const rows = db.query("SELECT * FROM runs WHERE status = 'running' AND talk_id IS NULL").all() as Row[];
  for (const r of rows) finishRun(db, r.id as number, { ok: false, output: r.output as string, error: "abandoned: the service restarted" });
  return rows.length;
}

// ---- runs that are conversations in ai-space (src/talks.ts)

type TalkNow = RunTalk & { summary: string; updatedAt: string };
const runStatusOf = (state: RunTalk["state"]): Run["status"] => (state === "working" || state === "needs-you" ? "running" : state === "failed" ? "error" : "ok");

export function createTalkRun(db: Database, todoId: number, prompt: string, model: string | null, talk: TalkNow): Run {
  return db.transaction(() => {
    const run = createRun(db, todoId, prompt, model, { talk: talk.id });
    db.query("UPDATE runs SET talk_id = ?, talk_url = ?, talk_state = 'working', talk_at = '', talk_changed = ? WHERE id = ?").run(talk.id, talk.url, now(), run.id);
    return syncTalkRun(db, run.id, talk).run;
  })();
}
/** The run a conversation is, if this app has one for it. */
export function runOfTalk(db: Database, talkId: string): Run | null {
  const r = db.query("SELECT * FROM runs WHERE talk_id = ?").get(talkId) as Row | null;
  return r ? toRun(r) : null;
}
/** The newest conversation of a todo, whatever became of it. */
export function latestTalkRun(db: Database, todoId: number): Run | null {
  const r = db.query("SELECT * FROM runs WHERE todo_id = ? AND talk_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(todoId) as Row | null;
  return r ? toRun(r) : null;
}
/** Each todo's newest conversation, for the list's rows. */
export function latestTalks(db: Database): Map<number, RunTalk> {
  const rows = db.query("SELECT * FROM runs WHERE id IN (SELECT max(id) FROM runs WHERE talk_id IS NOT NULL GROUP BY todo_id)").all() as Row[];
  return new Map(rows.map((r) => [r.todo_id as number, toRun(r).talk!]));
}
/** The conversations worth asking after: as many as ai-space lists, newest first. */
export function followedRuns(db: Database): Run[] {
  return (db.query("SELECT * FROM runs WHERE talk_id IS NOT NULL ORDER BY id DESC LIMIT 200").all() as Row[]).map(toRun);
}
/**
 * Bring a run to how its conversation is now. `ended`: an answer came since the last look, the first or a later one (the
 * person may go on with an ended conversation). A read that finds nothing new writes nothing.
 */
export function syncTalkRun(db: Database, id: number, t: TalkNow): { run: Run; ended: boolean } {
  return db.transaction(() => {
    const row = db.query("SELECT * FROM runs WHERE id = ?").get(id) as Row;
    const before = toRun(row);
    // One the person deleted takes nothing with it: the run keeps how it ended and what it said.
    const gone = Boolean(t.error) && before.status !== "running";
    // A new turn has said nothing yet: the last answer stands until there is another.
    const output = t.summary || before.output;
    // An ended conversation without a word in it was stopped before it said anything: not a result.
    const silent = runStatusOf(t.state) === "ok" && !output;
    const status = gone ? before.status : silent ? "error" : runStatusOf(t.state);
    const error = gone ? before.error : status === "error" ? (t.error ?? (silent ? "it ended without an answer" : "the conversation's turn failed")) : null;
    const url = t.url || (before.talk?.url ?? "");
    if (before.talk!.state === t.state && before.status === status && before.output === output && before.error === error && before.talk!.url === url && before.talk!.error === t.error) return { run: before, ended: false };
    // Between two looks a whole turn may have come and gone.
    const ended = !gone && status !== "running" && (before.status !== status || (t.updatedAt > String(row.talk_at ?? "") && before.output !== output));
    const at = now();
    // The list shows the state, not the words: only a new state moves the change mark, or a talk at work would redraw the page all the time.
    const changed = before.talk!.state !== t.state || before.status !== status ? at : (row.talk_changed as string | null);
    const run = toRun(db.query("UPDATE runs SET status = ?, output = ?, error = ?, finished_at = ?, talk_url = ?, talk_state = ?, talk_error = ?, talk_at = ?, talk_changed = ? WHERE id = ? RETURNING *")
      .get(status, output, error, status === "running" ? null : ended ? at : before.finishedAt, url, t.state, t.error ?? null, t.updatedAt, changed, id) as Row);
    if (ended) addEvent(db, run.todoId, status === "ok" ? "run-finished" : "run-failed", { runId: id, error, chars: run.output.length, talk: t.id });
    else if (status === "running" && before.status !== "running") addEvent(db, run.todoId, "run-resumed", { runId: id, talk: t.id });
    return { run, ended };
  })();
}
