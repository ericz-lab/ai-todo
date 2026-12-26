/**
 * AI 执行 as a conversation in ai-space (ai-space docs/talks.md): the page's button starts one about a todo
 * (`ref` is `todo/<id>`), the person goes on with it in the Space, and this app follows its state and its last words
 * into the todo's run row. The Space asks the person before the first one and approves nothing by itself; what this app
 * may do there is theirs to set, so a refusal is told, never gone round through the model service.
 *
 * Stays on the model service (index.ts `startExecution`): the scheduled sweep (nobody is there to answer), the CLI's
 * `execute` (it prints the answer), a Space without `/api/talks`, and a task whose text is over the talk's limit.
 */
import type { Database } from "bun:sqlite";
import { clockLine, type ExecuteKind, type ExecutePermission } from "./ai.ts";
import { followedRuns, syncTalkRun } from "./db.ts";
import type { OperationRecord, Run, Todo } from "./types.ts";

/** A talk's state in ai-space's words. */
export const TALK_STATES = ["working", "needs-you", "done", "idle", "failed"] as const;
export type TalkState = (typeof TALK_STATES)[number];
/** What ai-space answers of a talk this app started. `error`: it did not start, or is gone. */
export type SpaceTalk = { id: string; ref: string; title: string; state: TalkState; summary: string; url: string; updatedAt: string; error?: string };
export type TalkLevel = "plan" | "ask" | "edit" | "full";
export type TalkStart = { ref: string; title: string; text: string; model?: string; permission?: TalkLevel };
export type StartAnswer = { ok: true; talk: SpaceTalk } | { ok: false; status: number; error: string };

export type TalkClient = {
  start(input: TalkStart): Promise<StartAnswer>;
  /** This app's talks, newest first (200 at most); null when the Space did not answer. */
  list(): Promise<SpaceTalk[] | null>;
  /** Whether this Space has the API: an older one answers 404. */
  available(): Promise<boolean>;
};

/** ai-space's limits on a talk's title and first message. */
const TITLE_MAX = 200;
export const TEXT_MAX = 20_000;
/** How many talks one answer lists at most. */
const LIST_MAX = 200;

/** One talk from an answer; null for one that is not whole or in a state this version does not know. */
export function readSpaceTalk(v: unknown): SpaceTalk | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const text = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  if (!text("id") || !(TALK_STATES as readonly unknown[]).includes(o.state)) return null;
  // The page makes a link of it.
  const url = /^https?:\/\//.test(text("url")) ? text("url") : "";
  return { id: text("id"), ref: text("ref"), title: text("title"), state: o.state as TalkState, summary: text("summary"), url, updatedAt: text("updatedAt"), ...(text("error") ? { error: text("error") } : {}) };
}

export function talkClient(apiUrl: string, token: string): TalkClient {
  const call = (path: string, init: RequestInit = {}) => fetch(`${apiUrl}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  return {
    async start(input) {
      let res: Response;
      try { res = await call("/api/talks", { method: "POST", body: JSON.stringify(input) }); }
      catch (e) { return { ok: false, status: 502, error: `ai-space unreachable: ${(e as Error).message}` }; }
      const out = (await res.json().catch(() => ({}))) as { talk?: unknown; error?: unknown };
      const talk = res.ok ? readSpaceTalk(out.talk) : null;
      return talk ? { ok: true, talk } : { ok: false, status: res.ok ? 502 : res.status, error: typeof out.error === "string" ? out.error : `HTTP ${res.status}` };
    },
    async list() {
      try {
        const res = await call("/api/talks");
        const out = (await res.json()) as { talks?: unknown };
        return res.ok && Array.isArray(out.talks) ? out.talks.flatMap((t) => readSpaceTalk(t) ?? []) : null;
      } catch { return null; }
    },
    async available() {
      try { return (await call("/api/talks?ref=todo/0")).ok; } catch { return false; }
    },
  };
}

export const refOf = (todoId: number) => `todo/${todoId}`;

/** The run dialog's permission as a talk's level: the app asks for it, and ai-space holds it to the person's own. */
export const levelOf = (p: ExecutePermission | undefined): TalkLevel => (p === "bypassPermissions" ? "full" : p === "acceptEdits" ? "edit" : p === "plan" ? "plan" : "ask");

export const talkTitle = (todo: Todo) => todo.title.slice(0, TITLE_MAX);

const WORDS = {
  zh: {
    due: "截止", priority: "优先级", project: "项目", tags: "标签", notes: "备注", plan: "方案", parent: "这是一个更大任务里的一步", steps: "子任务", review: "这条任务正在等我验收；退回的原因可能在下面的记录里。",
    records: "最近的操作记录（从新到旧）", extra: "这次的补充说明", levels: ["", "低", "中", "高"], cut: (n: number, of: number) => `[… 只取了 ${of} 字里的前 ${n} 字]`,
    research: "这次只做调研：查资料、读代码，告诉我发现和建议，不要改动任何东西。",
    code: "这次要写代码：改完跑那个项目自己的检查，告诉我改了什么（文件、分支或提交）、验证了什么。",
    rules: "请直接做完，不要只说怎么做；没有明说的删除、发送、花钱、发布先问我。事实附来源，没核实的写明。最后先说结果，再说依据和只有我能做的事。",
    clock: "现在", answer: "请用中文回答。",
  },
  en: {
    due: "Due", priority: "Priority", project: "Project", tags: "Tags", notes: "Notes", plan: "Plan", parent: "This is one step of a larger task", steps: "Steps", review: "This task waits for my acceptance; why I sent it back may be in the records below.",
    records: "Recent records (newest first)", extra: "Instructions for this time", levels: ["", "low", "medium", "high"], cut: (n: number, of: number) => `[… cut at ${n} of ${of} characters]`,
    research: "Research only this time: look things up, read the code, and tell me what you found and recommend. Change nothing.",
    code: "Write the code this time: run that project's own checks after the change, and tell me what changed (files, branch or commit) and what was verified.",
    rules: "Do the task rather than say how; ask me before you delete, send, spend or publish anything the task does not name. Give sources for facts and say what is not verified. End with the result, then the evidence and what only I can do.",
    clock: "Now", answer: "Answer in English.",
  },
};

/**
 * The conversation's first message: the task as the person would hand it over, since they read it there. Records are
 * left out from the oldest on until it fits; null when it does not fit without any (index.ts then runs it the old way).
 */
export function talkText(todo: Todo, o: { now: Date; timezone: string; lang: string; extra?: string; kind?: ExecuteKind; parent?: Todo | null; subtasks?: Todo[]; records?: OperationRecord[] }): string | null {
  const w = o.lang === "en" ? WORDS.en : WORDS.zh;
  const colon = o.lang === "en" ? ": " : "：";
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n${w.cut(n, s.length)}` : s);
  const facts = [
    todo.due && `${w.due}${colon}${todo.due.replace("T", " ")}`,
    todo.priority && `${w.priority}${colon}${w.levels[todo.priority]}`,
    todo.project && `${w.project}${colon}${todo.project}`,
    todo.tags.length && `${w.tags}${colon}${todo.tags.join(", ")}`,
  ].filter(Boolean).join(" · ");
  const head = [todo.title, facts,
    todo.notes && `${w.notes}${colon}\n${todo.notes}`,
    todo.plan && `${w.plan} v${todo.planVersion}${colon}\n${clip(todo.plan, 8000)}`,
    o.parent && [`${w.parent}${colon}${o.parent.title}`, clip(o.parent.notes, 1000), clip(o.parent.plan, 1000)].filter(Boolean).join("\n"),
    o.subtasks?.length && [`${w.steps}${colon}`, ...o.subtasks.map((s) => `- [${s.status === "done" ? "x" : " "}] ${s.title}`)].join("\n"),
    todo.status === "review" && w.review];
  // The day and time as the clock on the wall has them, without clockLine's English weekday.
  const clock = clockLine(o.now, o.timezone).slice(0, 16).replace("T", " ");
  const tail = [o.extra?.trim() && `${w.extra}${colon}\n${o.extra.trim()}`, o.kind && w[o.kind], w.rules, `${w.clock}${colon}${clock} (${o.timezone})${o.lang === "en" ? ". " : "。"}${w.answer}`];
  const records = (o.records ?? []).map((r) => `[${r.createdAt}, ${r.source}] ${clip(r.content, 4000)}`);
  for (let n = records.length; n >= 0; n--) {
    const text = [...head, n > 0 && [`${w.records}${colon}`, ...records.slice(0, n)].join("\n"), ...tail].filter(Boolean).join("\n\n");
    if (text.length <= TEXT_MAX) return text;
  }
  return null;
}

/**
 * Keeps the runs that are talks as ai-space has them: every few seconds while one is going, and when somebody looks
 * (`look`), since the person may go on with an ended one in the Space. `onEnd` is told of each answer that came.
 */
export function followTalks(o: { db: Database; client: TalkClient; onEnd: (run: Run) => void; log: (m: string) => void; everyMs?: number }) {
  const every = o.everyMs ?? 4_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = -Infinity;
  let going: Promise<void> | null = null;
  let closed = false;
  const read = async () => {
    // Read before the question: a talk started meanwhile is not missing from the answer.
    const runs = followedRuns(o.db);
    const talks = await o.client.list();
    if (!talks || closed) return;
    const byId = new Map(talks.map((t) => [t.id, t]));
    for (const run of runs) {
      // A whole list without it: the Space does not know this conversation (any more), and nobody will end the run.
      const t = byId.get(run.talk!.id) ?? (talks.length < LIST_MAX && run.status === "running" ? { ...run.talk!, state: "failed" as const, summary: run.output, updatedAt: "", error: "ai-space no longer has this conversation" } : null);
      if (!t) continue;
      const r = syncTalkRun(o.db, run.id, t);
      if (r.ended) { o.log(`talk of #${run.todoId}, run ${run.id}: ${r.run.status}${r.run.error ? ` (${r.run.error})` : ""}`); o.onEnd(r.run); }
    }
  };
  const sync = (): Promise<void> => {
    asked = Date.now();
    going ??= read().catch((e) => o.log(`talks: ${(e as Error).message}`)).finally(() => { going = null; schedule(); });
    return going;
  };
  const schedule = () => {
    clearTimeout(timer);
    if (closed || !followedRuns(o.db).some((r) => r.status === "running")) return;
    timer = setTimeout(() => void sync(), every);
    timer.unref();
  };
  return {
    schedule,
    /** Somebody looks at a run or the list: ask again unless it was asked just now. */
    look(): Promise<void> {
      return going ?? (Date.now() - asked < every || !followedRuns(o.db).length ? Promise.resolve() : sync());
    },
    close() { closed = true; clearTimeout(timer); },
  };
}
