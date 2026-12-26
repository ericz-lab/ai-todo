# Todo · AI 待办

A todo list with an AI entry. Write what you have to do in one breath and the AI turns it into tasks with dates, priorities and tags; hand a task to the AI and it does what a model with the web can honestly do (research, draft, plan) and lists what is left for you; the assistant in the AI column changes the list on request and plans the day.

> **Works best with [ai-space](https://github.com/ericz-lab/ai-space) · 配合 ai-space 使用效果更佳.** Todo is an ai-space app: every AI feature (the assistant, parsing, **执行**) runs through the space, which also gives it the panel card, notifications, image storage, nightly backups and the lists of your other machines. On its own (`bun src/index.ts`) the list, the CLI and the API work; the AI column says the assistant did not load and the other AI features answer 502.

## Use

The AI column (AI 助手) is ai-space's assistant with the app's `planner` agent (ai-space `docs/assistant.md`). The agent changes the list itself through the CLI, and the list shows its changes within seconds, no reload. Three uses:

- **Add**: write what you have to do in one breath ("明天下午三点前发周报，周五订机票 #出差"). The planner adds the tasks with the dates resolved. They show under its reply as a card with Undo.
- **Change**: "把明天的都推到周五", "3 完成了", "把年终总结拆成三步". The planner edits the list and says what it changed; a split becomes subtasks of the task. It asks first when the request is unclear or touches many tasks.
- **Ask**: "今天先做什么", "这周压着什么". Presets under the box: 记成任务, 改清单, 排今天.

The first message of a conversation tells the planner what is on screen: the view and its filters, the tasks shown (id and title, at most 20) and the task open in the detail. No notes, plans or records go with it; the planner reads those through the CLI. Text you select in the list or the detail is offered as a chip you can attach. The assistant runs on the machine picked in its own menu (machine · runtime · tier), and its CLI changes that machine's list. When there is more than one machine, the line under the column's title names it, in amber when it is not the list shown.

On a task, `✦ 执行` (or the button in its detail) starts a conversation about it in ai-space and opens it beside the app: you see the work, answer its questions and go on with it there. The first time, ai-space asks whether Todo may. The task shows how it stands (AI 执行中, 等你回应, AI 已完成, AI 没做完), the button becomes **打开对话**, and **新对话** begins another. When the answer is there the task moves to **验收**. The settings are the ones below, except that 先问我 asks you before a change instead of being read only, and no permission goes beyond what you allow in ai-space.

A Space without conversations for apps, the scheduled sweep, `execute` on the command line and a task too long for a first message (20,000 characters) run in the background as before:

The task goes to a full-mode agent run through ai-space's model service (`mode: "full"`: the CLI with its native tools and context), on opus by default (`claude/intermediate`; `TODO_EXECUTE_MODEL` picks another `<runtime>/<tier>` or model). On the page a dialog comes first: what the run does (仅调研, research only, or 写代码, write code) and its permission mode (只读 read only, 可改文件 edit files, 全部权限 full permission: the agent writes files and runs any command without asking). The dialog also picks the model, from the ones the task's machine can run it on (its default first). Research starts on read only and code on full permission; the choice per kind is remembered in the browser. A call that names no permission (the CLI, another app) is read-only for research and otherwise uses `TODO_EXECUTE_PERMISSION` (default `bypassPermissions`; `acceptEdits`, `plan`, or `default` for the runtime's read-only headless tier). It is not a chat: the agent works the task and its report streams in, is kept as a run under the task, and survives closing the page.

Views: 今天 (doing, overdue, due today), 即将, 全部, 验收, 暂不处理, 已完成 (50 at a time, newest finished first, **加载更多** for the rest; search runs on the server); filter by project or tag on the left. Click a task for its detail: fields autosave; subtasks, operation records, runs and history are under it.

Subtasks: a task can have steps, one level deep. They sit indented under their task in the list, which shows `☑ done/total`; each is a full todo (due, execute, history). Add them in the detail (they keep the task's project and tags), from the assistant ("拆成三步"), or with `--parent`. Finishing a task finishes its open steps; deleting it deletes them.

The `todo` skill ships with the app: ai-space links it into the workspace, so any agent session there ("记一下明天要交报告", "今天要做什么") reaches the same list through the CLI.

## Scheduled sweep (定时清理)

Off by default. **定时清理** at the foot of the left column opens a small dialog: a switch, the interval (4, 8 or 24 hours), when the last sweep ran and what it did, when the next is due, and **立即清理** (sweep now). The setting belongs to the machine whose list is shown; every machine has its own.

When it is on, the AI looks at the tasks nobody has started (status 待办 / `open`; not doing, review, deferred or done) and sorts each into one of three in one model call (a few for a long list):

- **can do**: it starts the same execution as **AI 执行**, one task after another, at most `TODO_SWEEP_MAX_RUNS` (3) per sweep; the result is a run under the task and a successful one moves the task to **验收** for you to accept. Research runs read only; code runs get `TODO_SWEEP_PERMISSION` (default `acceptEdits`: edit files, no commands that are not pre-approved), not the full permission a manual run defaults to.
- **not sure**: one operation record (source `ai`) says what is unclear and what you need to decide. Nothing runs.
- **cannot**: nothing; no record, no history line.

Tasks needing your accounts, money, a physical action, a decision only you can make or information the AI does not have are never run. Never looked at: tasks tagged `#人工` (or under a parent tagged so), tasks with an AI run in flight, a task whose steps are not all finished (its steps are looked at one by one), and a task already judged that has not changed since and has no new record. So an "unsure" record is written once; add a record or change the task and the next sweep looks again. A run the sweep started that failed is not retried until the task changes. The history marks what the sweep did (`· 定时清理`).

```bash
bun src/cli.ts sweep                     # switch, interval, last result, next
bun src/cli.ts sweep on --every 8        # or: sweep off
bun src/cli.ts sweep run                 # one now (the switch must be on), waits and prints what it did
```

API: `GET /api/sweep`, `PATCH /api/sweep { enabled?, intervalHours? }`, `POST /api/sweep/run` (202; 409 when off or one is running). ai-space's scheduler calls `POST /jobs/sweep` every 15 minutes (`space.yaml` `tasks`); the sweep runs when the chosen hours have passed since the last one.

## Plan (方案)

Every task has a **方案**: one Markdown document with the design and how the task is done, always the latest. Notes stay the short description of the task; progress, actions and acceptance results go into operation records, not into the plan. In the detail the plan sits under the notes, read-only: two lines of it, **更多** (when it is longer) opens the whole plan in an overlay, and only **编辑** turns it into an editor until **完成** (or Esc), so a stray click never edits it. While editing it saves as you type (not while an IME composes), shows `v3 · 2 小时前 · manual`, and **版本** lists every version to read or restore (a restore is a new version; nothing is deleted). When another window or the AI changed the plan meanwhile the page says so and offers to load the latest or overwrite. Up to 50,000 characters.

```bash
bun src/cli.ts plan 3                          # print it
bun src/cli.ts plan 3 --file plan.md --expect 2   # replace it (old versions kept); --file - reads stdin
bun src/cli.ts plan-history 3 [--version 1]
```

- `PUT /api/todos/:id/plan { content, source, expectedVersion?, session? }` answers `{ ok, todo, planMeta }`, or 409 `{ conflict, plan, planVersion }` when `expectedVersion` is not the current version. `GET /api/todos/:id/plan/versions[?version=n]` lists the versions or answers one in full. `POST /api/todos` accepts `plan` as the first version.
- The planner: `plan <id> --set <text> --expect <version>`. The executor reads the plan.
- Other apps: the `plan` capability writes it, `task` reads it in full, `list` answers a 300-character `planExcerpt` unless `plan: true`.
- `bun src/migrate-plans.ts [--dry-run] [--db path]` copies, once, the newest `## AI 评估` record of every task without a plan into plan v1 (source `ai`, the record id in the event); the records stay and a rerun changes nothing.

## Operation records

Use the detail's **操作记录** section for progress, actions taken, verification evidence and remaining work. Each append stores its own timestamp and source (`manual`, `cli`, `chat`, or `ai`); it never replaces the editable notes or earlier records. A record can be edited (**编辑** on the record) to correct a fact; it keeps its id, time and author, every earlier revision is kept, and the record shows **已编辑 · time**, which opens the earlier revisions. A changed conclusion is a new entry, not an edit. Records support Markdown, up to 20,000 characters each; empty entries without images and oversized entries are rejected. Choose or paste up to six PNG, JPEG, GIF or WebP images (10 MB each), preview/remove them before submission, and click saved thumbnails to open originals. Image-only records are supported. Completed tasks also accept records.

The newest 50 entries appear first; **查看更早记录** loads older entries. Unsaved record drafts survive closing or switching tasks during the current page session. Audit history separately records each append. Upgrading creates the records table automatically and keeps existing notes and history unchanged; no text is automatically moved out of old notes. Records remain stored for audit when their todo is deleted, like events and AI runs, but deleted todos are not exposed by the records API.

```bash
bun src/cli.ts record 3 "Read-only verification passed; writes remain unverified"
bun src/cli.ts records 3                 # newest 50; recordsNextBefore is the next cursor
bun src/cli.ts records 3 --before 120
bun src/cli.ts show 3                    # includes recent records
```

- `POST /api/todos/:id/records` with `{ "content": "...", "source": "cli" }` appends one entry and returns `{ ok, record }`.
- `POST /api/todos/:id/records` also accepts multipart fields `content`, `source`, and repeated `images` files. The returned record includes `attachments` (`key`, `name`, `mime`, `size`); images are served through `GET /blobs/<key>`. Failed appends clean up staged images.
- `GET /api/todos/:id/records?before=<record-id>` returns `{ ok, records, recordsNextBefore }`, newest first, at most 50 entries.
- `GET /api/todos/:id` includes the first page as `records` and `recordsNextBefore`.
- The planner appends with `record <id> <content>` and reads them with `show` or `records`. Execution includes up to five recent records. Use the detail or CLI for the full history.

Another app reads the list through ai-space's bus (`POST /api/call/ai-todo/<capability>`): `list` answers tasks with their newest records (`{ status?, q?, tag?, project?, limit?, records? }`) and `task` one task in full (`{ id }`), both without changing anything. product-desk's board shows the specs this way.

`PATCH /api/todos/:id/records/:rid { content, source, expectedRevision? }` edits one (409 when edited meanwhile), `GET /api/todos/:id/records/:rid/revisions` lists its revisions, `bun src/cli.ts record-edit <id> <rid> <content>` from the shell or the planner. There is no delete. Each append or edit and its audit event are committed together. A POST is one new entry; callers should check recent records before retrying after an uncertain network response.

## Install

On an ai-space Space, from the panel's app catalog, or:

```sh
space app install ai-todo            # the signed package
space app install ai-todo --source   # cloned to <workspace>/app-src/ai-todo and built on your machine
```

The list, its records, plans and pictures work without the internet. Parsing, the assistant and executions need a model configured in the Space (an execution needs a signed-in Claude Code or Codex runtime there); set `TODO_EXECUTE_MODEL` and other settings in `<workspace>/data/ai-todo/.env`.

## Run locally

```bash
bun install
cp .env.example .env      # fill in real values; never commit .env
PORT=8970 bun src/index.ts
curl -s http://127.0.0.1:8970/healthz
```

Without `SPACE_API_URL` and `SPACE_APP_TOKEN` the list works and parsing and execution answer 502. The assistant needs ai-space's router in front of the page (`/_space/assistant*` on the app's hostname); on the app's own port the AI column says it did not load. Inside an ai-space workspace both come from `<workspace>/data/ai-todo/space.env`, with `DATABASE_URL`.

CLI over the running service (also what the `planner` agent uses):

```bash
bun src/cli.ts list [--all|--done|--review|--deferred] [--q text] [--tag t] [--project p] [--no-card]   # --no-card: no chat card
bun src/cli.ts add "订机票" --due 2026-09-26 --priority 2 --tags 出差
bun src/cli.ts add "订酒店" --parent 3                 # a subtask of #3
bun src/cli.ts add --drafts '[{"title":"订机票"},{"title":"订酒店"}]'   # several at once (or a file, or - for stdin)
bun src/cli.ts edit 3 --due 2026-09-27 --priority 3 --tags none   # change fields; none clears one
bun src/cli.ts move 5 3 | move 5 none                 # make #5 a subtask of #3, or take it out
bun src/cli.ts done 3 | start 3 | reopen 3 | rm 3 | show 3
bun src/cli.ts review 3 | accept 3 | reject 3 "缺少截图"   # 验收: hand over, accept, send back with a reason
bun src/cli.ts parse "明天下午三点前发周报"      # drafts, not added
bun src/cli.ts execute 3 --extra "只要一页"
bun src/cli.ts sweep [on|off] [--every 4|8|24] | sweep run   # the scheduled sweep
```

## Several machines

Install it on every machine that should keep its own list. Where it is an installed package, the
machines find each other through the connections between their spaces: on each machine turn on
same-app access for the connection (`space connection same-app <connection id> on`). A git deployment is
found through its peer's catalogue as before. On a space that sees other machines running it (the hub)
the sidebar gains a 机器 section: pick a machine to see and change its list, and run its tasks. The
assistant keeps its own machine (its menu); pick the same machine there to have it change that list. A task's detail there has 转移到… (Move to…): it moves the task, with its plan, subtasks, records and pictures, to another machine's list. A peer's page shows only its own list. A machine that is asleep or offline is marked 离线 and not asked; one that does not answer in time gets a row at the top of the list with 重试 (Retry), and the other machines' lists show without waiting for it. See [AGENTS.md](AGENTS.md#several-machines).

## Deploy

A bare repository with `deploy/post-receive` on the host (`git push <machine> main`), or `DEPLOY_HOST=<ssh host> ./deploy.sh`. See [AGENTS.md](AGENTS.md#deployment).

This is an [ai-space](https://github.com/ericz-lab/ai-space) app; the contract is its `docs/app-spec.md`.

All AI features inherit the default model selected in ai-space Settings. Legacy `TODO_MODEL` values are ignored.

## Review (验收)

Finished work waits for the person instead of closing itself. A successful **AI 执行** of an open or doing task moves it to **验收** (`TODO_AUTO_REVIEW=0` keeps the status); an agent (the planner too) ends with `review <id>`, the detail with **提交验收**. The sidebar's **验收** view (`/?view=review`, its count always shown) lists them; the row and the detail offer **通过** (done, with its unfinished subtasks) and **退回**, which asks for a reason: the reason becomes an operation record (`验收不通过：…`, so the next execution and the planner see it), the task goes back to doing and the history keeps a `review-rejected` line. Tasks in review leave the active list, Today and AI daily plans; the planner lists them apart (`list --review`), the panel card (Todo · Review) counts and lists them, links the view, and accepts one with its check. Entering review sends one notification through ai-space (`notify` in `space.yaml`, ai-space `docs/notify.md`); without a configured channel it is recorded and skipped. API: `POST /api/todos/:id/review { verdict: "accept" | "reject", reason? }` (409 when the task is not in review).

## Deferred tasks

Use **暂不处理** beside **开始做** in task details to keep a task without putting it on the daily agenda. The sidebar's **暂不处理** view sits between **全部** and **已完成**, with project and tag filters. Details offer **恢复待办** to reopen the task. The former **暂停** action is now **返回待办** and still returns a doing task to the active list.

Deferred tasks retain dates, notes, records and execution history, but leave Today, Upcoming, the active list/counts, overdue totals and the Space widget. Restoration keeps the original due date and warns in the page when it is overdue. There is no automatic resumption; append an operation record for an optional reason.

Deferring a parent hides its active children from daily lists and AI plans without changing their stored statuses. Reopening the parent reveals those children again; independently deferred children stay deferred. A child can be deferred on its own. Completing a parent completes all unfinished children, including deferred ones, with individual history events.

CLI: `bun src/cli.ts defer <id>`, `list --deferred`, and `reopen <id>`. API: `PATCH /api/todos/:id` with `{ "status": "deferred" }` or `{ "status": "open" }`; `GET /api/todos?status=deferred` lists explicitly deferred tasks. The planner uses the same `defer` and `reopen`, and leaves deferred tasks and children hidden by their parent out of daily plans unless asked. Existing databases accept the new text status without a schema migration.

Image storage follows ai-notes and trade-journal: `BLOB_URL=s3://bucket/prefix/` uses Bun’s S3 client with `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT` and optional `S3_REGION`; `file:///absolute/path` uses a local directory. Without `BLOB_URL`, files go under `<SPACE_APP_DATA_DIR or data>/blobs`. The manifest requests `storage.blobs: s3` from Space. Only metadata is stored in SQLite; buckets stay private and the app streams images. Records and images are retained for audit after task deletion, but their URLs become unavailable. AI context currently includes record text only, not image contents.

## License

[MIT](LICENSE)
