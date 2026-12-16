/**
 * Everything the AI entry needs: the model-service client, the two prompts (parse free text into
 * drafts, execute one todo) and the reader of what the parse call sends back (a JSON array of
 * drafts). The page's assistant is ai-space's, talking to the planner agent (agents/planner.md).
 */
import { cleanDraft } from "./db.ts";
import type { Draft, Todo, OperationRecord } from "./types.ts";

// ---- the model service (docs/model.md)

/** `mode`: slim is a bare completion; full keeps the CLI's native agent context and tools (ai-space docs/model-tiers-and-modes.md). */
export type ModelRequest = { prompt: string; system?: string; tag: string; tools?: string[]; thinking?: number; timeoutMs?: number; model?: string; mode?: "slim" | "full"; permissionMode?: ExecutePermission };
/** Write tier of a full-mode call (ai-space docs/model.md): `bypassPermissions` is every tool and command without asking. */
export const EXECUTE_PERMISSIONS = ["acceptEdits", "bypassPermissions", "plan"] as const;
export type ExecutePermission = (typeof EXECUTE_PERMISSIONS)[number];
export type ModelCall = { id: number; model?: string; backend?: string; costUsd?: number | null; durationMs?: number };
export type ModelResult = { ok: true; text: string; call?: ModelCall } | { ok: false; error: string; call?: ModelCall };
export type ModelEvent = { event: "delta"; text: string } | { event: "done"; text: string; call?: ModelCall } | { event: "error"; error: string; call?: ModelCall };

export type ModelClient = {
  run(req: ModelRequest): Promise<ModelResult>;
  /** The same call as server-sent events; the `done` (or `error`) event is always the last. */
  stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelEvent>;
};

export function modelClient(apiUrl: string, token: string): ModelClient {
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const body = (req: ModelRequest, stream: boolean) => JSON.stringify({ ...req, model: req.model || undefined, stream });
  return {
    async run(req) {
      let res: Response;
      try {
        // Bun drops a connection idle for five minutes; a non-streamed call sends nothing until it answers.
        res = await fetch(`${apiUrl}/api/model/run`, { method: "POST", headers, body: body(req, false), timeout: false } as RequestInit);
      } catch (e) {
        return { ok: false, error: `ai-space unreachable: ${(e as Error).message}` };
      }
      const out = (await res.json().catch(() => ({}))) as { ok?: boolean; text?: string; error?: string; call?: ModelCall };
      if (!res.ok || !out.ok) return { ok: false, error: out.error ?? `HTTP ${res.status}`, call: out.call };
      return { ok: true, text: out.text ?? "", call: out.call };
    },
    async *stream(req, signal) {
      let res: Response;
      try {
        res = await fetch(`${apiUrl}/api/model/run`, { method: "POST", headers, body: body(req, true), signal, timeout: false } as RequestInit);
      } catch (e) {
        yield { event: "error", error: `ai-space unreachable: ${(e as Error).message}` };
        return;
      }
      if (!res.ok || !res.headers.get("content-type")?.includes("text/event-stream")) {
        const out = (await res.json().catch(() => ({}))) as { error?: string; call?: ModelCall };
        yield { event: "error", error: out.error ?? `HTTP ${res.status}`, call: out.call };
        return;
      }
      for await (const { event, data } of readSse(res.body!)) {
        const d = JSON.parse(data) as { text?: string; error?: string; call?: ModelCall };
        if (event === "delta") yield { event, text: d.text ?? "" };
        else if (event === "done") { yield { event, text: d.text ?? "", call: d.call }; return; }
        else if (event === "error") { yield { event, error: d.error ?? "model failed", call: d.call }; return; }
      }
      yield { event: "error", error: "the stream ended without an answer" };
    },
  };
}

/** Server-sent events from a body: `event:` and `data:` lines per blank-line block; comments skipped. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncIterable<{ event: string; data: string }> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      let event = "message"; const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  }
}

// ---- prompts

/** The clock the model reasons with: local wall time of the person, with the weekday, so "明天" and "周五" resolve. */
export function clockLine(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, weekday: "long" }).formatToParts(now);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour === "24" ? "00" : p.hour}:${p.minute} (${p.weekday}, ${timezone})`;
}

export const PARSE_SYSTEM = `You turn a person's free text into todo items. Answer with a JSON array only, no prose, no code fence.
Each element: {"title": string, "notes": string, "due": "YYYY-MM-DD" | "YYYY-MM-DDTHH:MM" | null, "priority": 0|1|2|3, "tags": string[], "project": string | null}.
Rules:
- One element per distinct task. A line that is not a task (a greeting, a question) yields nothing; an empty array is a valid answer.
- title: short, imperative, in the person's language; keep the essential object ("发周报给老板", not "周报"). Do not repeat the date or the tags in it.
- due: resolve relative dates ("明天", "周五", "下周一", "月底", "3 天后") against the clock given; a bare date with no time is "YYYY-MM-DD"; a time of day gives "YYYY-MM-DDTHH:MM"; nothing said means null. Never invent a date.
- priority: 3 only for words like 紧急/ASAP/must; 2 for 重要/尽快; 1 for 有空/顺便; else 0.
- tags: words marked with # and clear categories the text implies (购物, 出差, 家庭); reuse the known tags when they fit; keep them short; no #.
- project: the known project the task belongs to, or a project the text names; else null.
- notes: details the title does not carry (links, amounts, names, sub-steps as lines); "" when none.`;

export function parsePrompt(text: string, opts: { now: Date; timezone: string; tags: string[]; projects: string[]; lang: string }): string {
  return [
    `Clock: ${clockLine(opts.now, opts.timezone)}`,
    `Known tags: ${opts.tags.length ? opts.tags.join(", ") : "(none)"}`,
    `Known projects: ${opts.projects.length ? opts.projects.join(", ") : "(none)"}`,
    `Answer language for titles and notes: ${opts.lang}`,
    "",
    "Text:",
    text.trim(),
  ].join("\n");
}

/** The JSON array in a model answer, tolerant of a code fence or a sentence around it. */
export function extractJsonArray(text: string): unknown[] {
  const s = text.trim();
  const candidates = [s, s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")];
  const i = s.indexOf("["), j = s.lastIndexOf("]");
  if (i >= 0 && j > i) candidates.push(s.slice(i, j + 1));
  for (const c of candidates) {
    try { const v = JSON.parse(c); if (Array.isArray(v)) return v; } catch { /* next */ }
  }
  throw new Error("the model did not answer with a JSON array");
}

/** Drafts from a parse answer; an element that is not a usable task is dropped, the rest survive. */
export function draftsFromAnswer(text: string): Draft[] {
  const out: Draft[] = [];
  for (const el of extractJsonArray(text)) {
    try { out.push(cleanDraft(el)); } catch { /* skip the bad element */ }
  }
  return out.slice(0, 50);
}

/**
 * The executor's brief. The run is a full-mode agent (the CLI with its native tools), so the brief
 * goes at the head of the prompt instead of `system`: a `system` would replace the agent's own
 * base instructions.
 */
export const EXECUTE_SYSTEM = `You are the executor behind a todo app, running as a full agent with your native tools. A person hands you one task from their list: carry it out as far as you honestly can (research, compare, draft, plan, compute, inspect or change what the task names, write the text they will send) and list the steps they still have to take themselves.
Rules:
- Do the task, do not describe how one would do it. If it asks for a draft, write the draft. If it asks for a decision, make a recommendation with reasons.
- Stay inside the task: change nothing it does not ask for, and nothing irreversible (deleting data, sending messages, spending money, publishing) unless the task or the run's instructions say so explicitly.
- Facts you look up carry their source (a link or a path). Facts you cannot verify are marked as unverified. Never invent names, prices, dates or links.
- Actions only the person can take (pay, send, call, book, sign) are listed under a final heading as a short checklist; say clearly what is done and what is not.
- Your final answer is the run's report: in the person's language, in Markdown, concise: lead with the result, then the evidence (what you did and checked), then the checklist. No preamble.`;

/** What the full-mode agent reads: the brief, then the task. */
export const executeAgentPrompt = (task: string) => `${EXECUTE_SYSTEM}\n\n---\n\n${task}`;

/** What the person asked of a run in the page's dialog: look into it and report, or write the code. */
export const EXECUTE_KINDS = ["research", "code"] as const;
export type ExecuteKind = (typeof EXECUTE_KINDS)[number];
const KIND_BRIEF: Record<ExecuteKind, string> = {
  research: "Kind of run: research only. Investigate, read and compare, then report what you found and what you recommend. Change nothing: no file edits, no commits, no commands that alter data or systems.",
  code: "Kind of run: write code. Make the change the task asks for in the code it names, run that project's own checks, and report what changed (files, branch or commit) and what was verified.",
};

export function executePrompt(todo: Todo, opts: { now: Date; timezone: string; lang: string; extra?: string; kind?: ExecuteKind; parent?: Todo | null; subtasks?: Todo[]; records?: OperationRecord[] }): string {
  const lines = [
    `Clock: ${clockLine(opts.now, opts.timezone)}`,
    `Answer language: ${opts.lang}`,
    "",
    `Task: ${todo.title}`,
  ];
  if (todo.due) lines.push(`Due: ${todo.due}`);
  if (todo.priority) lines.push(`Priority: ${["", "low", "medium", "high"][todo.priority]}`);
  if (todo.project) lines.push(`Project: ${todo.project}`);
  if (todo.tags.length) lines.push(`Tags: ${todo.tags.join(", ")}`);
  if (todo.notes) lines.push("", "Notes from the person:", todo.notes);
  if (todo.plan) lines.push("", `Plan (v${todo.planVersion}, the current design; follow it unless told otherwise):`, clip(todo.plan, PLAN_PROMPT_CHARS));
  if (opts.parent) lines.push("", `This is one step of the larger task: ${opts.parent.title}${opts.parent.notes ? `\nIts notes: ${opts.parent.notes.slice(0, 1000)}` : ""}${opts.parent.plan ? `\nIts plan (excerpt): ${clip(opts.parent.plan, 1000)}` : ""}`);
  if (opts.subtasks?.length) lines.push("", "Its steps (subtasks):", ...opts.subtasks.map((s) => `- [${s.status === "done" ? "x" : " "}] ${s.title}`));
  if (todo.status === "review") lines.push("", "This task is awaiting the person's acceptance; a rejection reason may be in the records below.");
  if (opts.records?.length) lines.push("", "Recent operation records (newest first; older entries may be omitted):", ...opts.records.map((r) => `[${r.createdAt}, ${r.source}] ${r.content.slice(0, 4000)}`));
  if (opts.kind) lines.push("", KIND_BRIEF[opts.kind]);
  if (opts.extra?.trim()) lines.push("", "Instructions for this run:", opts.extra.trim());
  return lines.join("\n");
}

/** How much of a plan the executor reads; the rest is cut with a note saying so. */
export const PLAN_PROMPT_CHARS = 8000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[… cut at ${n} of ${s.length} characters]` : s);
