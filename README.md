# pi-todo-ledger

A todo list for [pi](https://github.com/earendil-works/pi) agents that other extensions can read and check without importing it.
It is a fork of [`@juicesharp/rpiv-todo`](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-todo) 2.15.0: the `todo` tool, the `/todos` command, and the live panel above the editor work as they do in rpiv-todo.
On top of them it publishes a bookkeeping contract, [CONTRACT.md](CONTRACT.md):

- **Session journal.** Each change writes a full `todo/v1` checkpoint or a `todo/delta-v1` entry with just the changed tasks.
  [The schema](schema/todo-v1.schema.json) defines both records.
- **Change event.** `todo:changed` on `pi.events` carries `{ v: 1, sessionId, tasks }` after every change and when a session's list is restored.
- **Move import.** An extension in the destination session can emit [`todo:import`](CONTRACT.md#event-todoimport-a-reply-slot) with `{ v: 1, sessionId, path, append: true }` and await `out` for the new local ids, an empty list on a confirmed retry, or a refusal.
- **Check probe.** A launcher emits `todo:check` with `{ v: 1, item, cwd, out? }` before it binds a todo; the ledger fills `out` synchronously with the todo's check instructions, or why the launch's repository refuses its commands.
- **Phase query.** A close guard emits `todo:phase` with `{ v: 1, session, items, fresh?, out? }`; the ledger sets `out` to a promise of each todo's phase, what its check still lacks, and whether a completion would be accepted now, judged by the same function as a real completion.
- **Nested ledger.** A subagent launched on a todo links its own list to that todo (`parent` on its snapshot), shows the todo as a read-only header, and writes a small rollup file the parent shows as one line (`child: 3/5, shown`); `get` on the parent expands the child's todos and witnessed runs.
- **Namespace validators.** An extension that owns `metadata.<ns>` registers a validator with `todo:namespace`; the tool runs it before committing and returns its refusal as a tool error.
- **Change guards.** An extension that must approve whole calls (including creates without metadata, batches, deletes, and `clear`) registers an async guard with `todo:guard`; the tool awaits it before committing.
- **Stable identity.** Each new task gets a `uid` that survives replay and import. Imported tasks also name their source session when the snapshot records it.
- **Bookkeeping fields.** Tasks gain `points` (effort, 0 to 10), `anchor` (the check that shows the task is done), and `evidence` (an append-only list of check runs, each `{ command, sha?, ref?, result, at }`).
- **Work graph.** A task can name the graph of the plan it belongs to: `single-loop`, `fan-out/fan-in`, or `orchestrator-worker`.
- **Task order.** Use [`before`](#place-an-open-task) to insert or reposition work without renumbering tasks.

## Replaces rpiv-todo

Install this package or its predecessor, `@juicesharp/rpiv-todo`, not both. At startup the ledger warns if another extension owns the `todo` tool or registers `/todo` or `/todos`. It also checks personal and project package settings and installation paths for rpiv-todo. The warning names the active tool provider and gives the removal command for a matching package declaration. For an extension loaded with `-e`, omit it on the next launch. Pi does not expose losing tool registrations: a later, unknown extension that only registers `todo` cannot be detected.
With both installed, the two `todo` tools clash.

Switching keeps your lists.
On a session started under rpiv-todo, the extension restores the list from rpiv-todo's records (`rpiv-todo-state` entries, else `todo` tool results) and writes a `todo/v1` checkpoint on the next change.
It reads rpiv-todo's config file too, until you create one of its own (see [Configuration](#configuration)).

```sh
pi remove npm:@juicesharp/rpiv-todo
pi install npm:pi-todo-ledger
```

Then run `/reload` or restart pi.

## Using it

Nothing changes for the agent: it calls `todo` with the same actions and parameters as before (`create`, `update`, `list`, `get`, `delete`, `clear`, with `blockedBy`, `owner`, `activeForm`, and `metadata`).
The new fields are optional parameters of `create` (and of each `tasks[]` item) and `update`:

```text
{ "action": "create", "subject": "Fix replay of old sessions", "points": 2, "anchor": "npm test -- replay" }
{ "action": "update", "id": 1, "evidence": [{ "command": "npm test -- replay", "sha": "f503b7f", "result": "pass" }] }
```

`points` and `anchor` are replaced by an update that sets them.
`evidence` items are appended after the existing ones; `at` defaults to the time of the call.
`get` shows all three fields.

A todo can instead carry a [`check`](CONTRACT.md#task-check), which says how done is shown in fields rather than prose:

```text
{ "action": "create", "subject": "Port the parser", "check": {
  "setup": ["npm ci"], "commands": ["npm test -- parser", "npm run check"], "new": [0],
  "verdicts": [{ "kind": "review", "text": "fresh reviewer, P0/P1 = 0" }] } }
{ "action": "update", "id": 1, "verdict": { "index": 0, "who": "reviewer", "result": "pass", "head": "5f0c2a9" } }
```

The ledger renders `anchor` from it, and the result of setting it (and of `get`) shows the steps to run it, with its phase: `draft`, `locked`, `armed` or `shown`.
Each command must be one command and, when it names a package script, Makefile target or `./path`, must exist in the repository: a bound todo is refused with the closest match, an unbound one gets a warning.
Once the todo is bound or in progress its commands lock; one re-anchor (`check.reanchor: { why }`) is allowed before their first witnessed run. `setup` stays editable, and removing a verdict is named as a gate change.
A `new` command (one written for this todo) must be seen failing once, on a commit after the launch's start, before its green counts.
A todo with a string `anchor` reads as a check: its commands in backticks, and the rest as one verdict that gates only when there is no command.
A check another runner runs, such as a pi-straw-boss train step, is a [runner check](CONTRACT.md#runner-checks): `"check": { "runner": "sb", "result": "metadata.sb.result" }`. It has no commands; the ledger reads the outcome the runner writes there, and a `passed` outcome on the bound head shows it.

`create`, `update`, `get`, and `list` print each task's stable `uid` if it has one (for example, `t_k7wrx2jzfq`).
Pass that value as a Herdr `subagent`'s `item` (or use `<session8>#<id>` from the same session).
Once the launch is acknowledged, the ledger sets `owner` to the child's full name and records its run id in [`metadata.herdr`](CONTRACT.md#optional-herdr-launch-identity-metadataherdr).
Use `metadata.herdr.id` to resolve or message the worker by its run key.
When a bound run ends, the ledger adds its tokens, cost, wall time, and models to [`metadata.herdr.spend`](CONTRACT.md#run-spend-metadataherdrspend), summed over the todo's runs; `get` shows them. The figures are an estimate from the child's transcript, not a bill.
Use a name with `/boss send` only if it matches the name Straw Boss shows; a launch named `API worker` may appear there as `api-worker`.
You can still set `owner` by hand.

A launch whose `cwd` is a linked git worktree on a branch also binds the todo to that branch, in [`metadata.boundBranch`](CONTRACT.md#branch-binding-metadataboundbranch), with the head it started on.
Once the ledger can verify every check on the bound head, complete the todo:

```text
{ "action": "update", "id": 3, "status": "completed" }
```

There is no need to copy a witnessed check into `evidence`. An earlier worker report stays in the history; it neither proves nor invalidates the session's own run.
While a bound todo is open, the ledger watches the session's `bash` calls and `MonitorCreate` monitors (for checks longer than a bash call may run).
A run is recorded in a [`todo/witness`](CONTRACT.md#witnessed-runs-todowitness) entry when it ran in a checkout of the bound branch at its head with no uncommitted change and no untracked file, ended with exit 0, and left the head and tracked files as they were (new untracked output, such as a coverage report, is allowed).
It runs in the session's directory, or in the one a single leading `cd <dir> &&` names.
A check may have extra arguments: `npm test -- parser` counts for `npm test`, but `npm test | tail`, `npm test || true`, `echo npm test` and `npm test --help` do not.
A bound todo's anchor must name its check as commands in code spans, one command with its arguments per span (`` `npm test` and `npm run check` ``).
One-word spans such as `` `main` `` are no command.
You can run the checks separately or join declared `npm` or `pnpm` checks with `&&`, for example `pnpm typecheck && pnpm test`. A nonzero exit records none of the batch.
The batch may start with `test "$(git rev-parse HEAD)" = <full-sha>` after the optional `cd`; other shell substitutions do not count.
Completing a bound todo lists the witnessed runs that tested it.
A bound todo whose check has only verdicts (or whose anchor names no command) completes once each verdict is recorded as passing, with no run. A bound todo with no check completes only while its branch has no commits since the launch's start.
A bound todo with commands also needs its verdicts recorded and each `new` command seen failing first.
A bound anchor without a command may gain its commands once (a launch into a worktree that binds such a todo says it reads as a verdict-only check, and how to name a command instead); after that they cannot change while the todo is open.
A clean linked worktree of the same repository counts, even with a detached HEAD at the bound commit.
If you need to switch commits, do so in a separate call before running the check; do not pipe the check to `tail`, whose success can hide a failure.
A failed run or a result an agent relays cannot establish a pass.
The ledger can verify a run in this session, a child launched on the todo, or a [predecessor session](CONTRACT.md#rotation-entries-and-proof) whose transfer it confirmed.
An ordinary import does not transfer proof.

After a fix, `get` shows which checks still need to run.
If the project declares an [impact analyzer](CONTRACT.md#project-impact-proof-todoimpact), run the suggested command to test whether an earlier pass still covers the new head.
The ledger never runs the analyzer for you.
Rerun each check that lacks a direct pass or a verified `reused from` result.
A carry cannot replace a required failing run or a verdict.
A launched branch merged into its base completes without evidence on its head only when the base also holds a commit made after launch and tested by a recorded run.
If work merges into `develop` before release, run `git config --local pi-todo-ledger.base develop` in that repository (inside the submodule if it has its own branches).
The ledger then checks `origin/develop` as last fetched, not local `develop`.
A base already recorded in the binding wins; without either setting, the order stays `origin/HEAD`, `main`, `master`.
A branch deleted after a squash or rebase merge is refused with the `git branch` command that restores it at its last head.
A repository or branch that cannot be read, or a git command that times out, is refused with the reason.
While the todo is open its binding stays. A later launch onto another branch, such as a reviewer's worktree, rebinds it only once the bound branch is deleted or merged; `repo` may move to another clone only when the bound one cannot be read.
There is no force flag; deleting the todo stays allowed.
If the work was abandoned, set `status` to `"completed"` and `metadata.void` to `{ "why": "Superseded by round 2" }` in the same update to close it without claiming a pass.
To bind a todo by hand, set `metadata.boundBranch` to `{ "repo": "<path in the repository>", "ref": "<branch>" }`; such a binding completes only on evidence for the head.
Todos without a binding complete as before.
`get`, and `list` for each todo it lists, show a bound todo's branch as `unpushed`, `pushed`, `merged into <base>` or `deleted`, read when you ask and cached for a minute. For a completed todo whose branch merged, `get` adds the lines that clean it up (`git -C '<repo>' worktree remove '<worktree>'`, `git -C '<repo>' branch -d '<ref>'`, never a force form); pi-straw-boss's wrap reads them through the [`todo:branches`](CONTRACT.md#branch-state-and-cleanup) event.

### Place an open task

Suppose #1, #2 and #3 are independent pending tasks.
The first call puts #3 ahead of #1, and the second inserts a new task in the gap:

```ts
todo({ action: "update", id: 3, before: 1 })                    // #3, #1, #2
todo({ action: "create", subject: "Review patch", before: 1 })  // #3, #4, #1, #2
```

For a batch, put `before` beside `tasks`, once for the whole batch.
The [saved order](CONTRACT.md#open-task-order) belongs to this branch.
Open prerequisites still appear ahead of their dependents, and each returns to its saved place when the dependency goes away.
A placement leaves running jobs and waits alone.

### Nested ledger

A subagent launched on a todo keeps its own list, linked to that todo, so neither side copies the other's work (see [Nested ledger](CONTRACT.md#nested-ledger)).
pi-straw-boss sets `PI_SUBAGENT_PARENT_ITEM` (the todo's uid) and `PI_SUBAGENT_PARENT_SESSION` (the parent's session file) at a launch or resume with `item`; the child's ledger writes `parent: { session, item }` once on its snapshot, keeps it on a resume with the same values, and refuses another with a note.
The child's `list` and `get` open with the parent item, read from the parent's session file and never copied: its subject, status and check instructions.
The child's own todos only subdivide that item; a child doing the whole item creates none and works the parent's check.
After each change of its list or witnessed runs, the child writes `<agent dir>/todo-ledger/rollup/<parent uid>/<child session>.json` with its done and total counts and the parent check's phase as its runs stand.
The parent's `list` and panel show one line on the launched todo (`child: 3/5, shown`); `get` on it reads the child's todos, their phases and its witnessed runs from the child's session file.
A child's witnessed run of the parent's own check commands on the bound head counts for the parent's completion, as does a witnessed failing run of a `new` command; a relayed claim never does. The ledger reads them only from the child session files it saw the launch acknowledge, and only when the child's list links to that todo.
The rollup files are removed when the parent todo completes or is deleted, and stay on this device.
A child's session file is read incrementally, only from where the last read stopped, so a long child session does not slow the parent's `todo` calls.

The panel lists each task's live bound runs under it.
A run that belongs to no task, such as a scout sent out on the side, is listed under an `Other workers` group (`其他 worker` in zh-TW) after the tasks, in the same row format; the panel shows that group even when the list is empty.
The panel claims every run row it paints, so the host's Subagents box shows only the runs the panel does not.
See [docs/overlay.md](docs/overlay.md#other-workers).
With pi-straw-boss loaded, the panel also shows the merge-train cars the session sent (`🚂 1128c ▰▰▰▱▱▱▱ merge 12m`) and the questions it asked that wait on you (`⏸ 等你：…`), each under the todo it belongs to, else in a group; see [docs/overlay.md](docs/overlay.md#cars-and-questions-pi-straw-boss).

`/todos` and the panel's full view indent each open task under its first unfinished blocker; the panel's default focus view lists tasks flat and names every unfinished blocker after the subject. Both show the owner as `@owner`. `/todos` counts the completed todos; `/todos all` lists them.
To mark a task as waiting, pass `waitsOn` with what it waits on (a person, CI, `trains to end`); to defer it until a particular time, pass `until` with an ISO timestamp, e.g. `2027-01-15T09:00:00+08:00`.
`create` and `update` take both, `update` with `null` clears one, and completing or deleting the task clears both.
An open task shows `⏸` with what it waits on or the future deadline in local time.
The ledger records the wait without changing the task's `status` or scheduling a wake-up.

For a monitor or loop, set `waitsOn` to `monitor:<uuid>` or `loop:<uuid>` alone, using the stable lowercase UUIDv4 rather than a local number.
For example, `monitor:254e8f04-84f2-4af2-b1f7-3b256156cc64` is valid, but enclosing it in quotes or parentheses or adding another link makes it invalid.
On `create` (including batches) and `update`, the ledger checks the reference in `metadata.waitsOn` if the call omits the top-level `waitsOn`.
It leaves existing waits alone on unrelated edits, imports, moves and replay.
The monitor extension handles notifications; extensions can query the active session's waits synchronously through [`todo:waits`](CONTRACT.md#event-todowaits-a-synchronous-reply-slot).
Free text such as `check CI at 09:00` requires manual follow-up.

The ledger stores the two fields as `metadata.waitsOn` and `metadata.until`.
A wait with only `until` ends when that time passes; a `waitsOn` wait lasts until it is cleared, so to end a wait early clear both fields you set.
`until` takes an ISO date or date-time with a `T` on a real calendar day, the form pi-straw-boss reads; `2099-02-30` and `2099-12-01 09:00` are refused, and such a value written straight into metadata does not mark the task as waiting.

`graph` names the work graph of the plan a task belongs to, one of `single-loop`, `fan-out/fan-in`, and `orchestrator-worker`; any other value is refused.
One session often runs several plans, so each task carries its own.
An update replaces it and `graph: null` clears it.
By default, when an open task names a graph, `list` groups tasks under one `<graph>:` header per graph, then `no graph:`, then `closed:` for the closed rows it shows.
Completed todos are only counted, in one last line; `status: "completed"` lists them, and `includeDeleted: true` lists everything.
With a saved order, `list` repeats the header whenever the sequence returns to a graph.
A `metadata.graph` holding one of the three names, as earlier sessions wrote it, is read as `graph` when the list is restored or imported.

```text
{ "action": "create", "tasks": [{ "subject": "Port the parser", "graph": "fan-out/fan-in" }, { "subject": "Port the printer", "graph": "fan-out/fan-in" }] }
```

To pick up another session's list, for example after its pane died, call `todo` in the new session before creating any tasks and name the old session by its id, a unique prefix of it, or its `.jsonl` file:

```json
{ "action": "import", "session": "01a2130c" }
```

The tool looks the id up in pi's session directories (`PI_CODING_AGENT_SESSION_DIR` when set, and `sessions` under the agent directory, `PI_CODING_AGENT_DIR` or `~/.pi/agent`) and restores the list from the latest checkpoint and subsequent deltas on that session's current branch.
An id that matches several sessions, or none, is refused.

To copy a past checkpoint, save the `data` from that `todo/v1` entry as JSON and import it by path.
A delta alone cannot serve as a snapshot file.

```json
{ "action": "import", "path": "handover.json" }
```

A relative path starts in the new session's working directory.
Import keeps the task ids, dependencies, evidence, tombstones, and next id; it never merges with or replaces an existing list.

### Move selected todos to another session

To hand off two tasks without copying the rest of the plan, call `todo` once in each session:

```ts
// Source: use the exact id of the destination, even if it has not started yet.
const sent = await todo({ action: "move", ids: [2, 5], to: targetSessionId });
// Destination: pass sent.details.movePath across the process boundary.
await todo({ action: "import", path: movePath, append: true });
```

The source lists both tasks as `[moved]`, with the destination and time; they no longer appear in its panel or count as open.
If a dependency crosses the selection, include both ends, or pass `dropBlockers: true` to remove that edge.
The destination keeps its existing list and assigns new local ids, retaining the moved tasks' uids, statuses and evidence.
Repeating the import does not add another copy.
Send the import call to the pi process that owns the destination session; do not open a second pi on its journal.
Both sessions must have written their first message to disk.
Keep the move file until the destination confirms receipt, then remove it if you no longer need it.
See the [move contract](CONTRACT.md#move-selected-tasks) for retries and extension hooks.

### Todos handed to another owner

An extension can close a todo because another owner took the work, for example when a merge train receives your branch as a car.
The todo then shows `⇢ handed over · train 1224ha, car 817d7ebf1` (`已交車` in zh-TW) instead of `✓`: its check was not judged, and nothing claims it passed.
If the car comes back, the extension reopens the same todo as `in_progress` with the reason.
Tasks blocked by it stay blocked until the car lands, shown as `⛓ #1 handed over, not landed`.
Only an extension can do this, never a `todo` call; see [Hand a todo over](CONTRACT.md#hand-a-todo-over-reply-slots).

### Flow templates

A fixed procedure, such as a release followed by a pin and an install, can be written once as a YAML template and expanded into chained todos with one `flow` call.
Put templates in `~/.pi/agent/flows/<name>.yaml`, or in `<repo>/.pi/flows/<name>.yaml` for one project (read only when pi trusts the project); the file name is the flow's name.

```text
flow({})                                                   // list the templates and their params
flow({ name: "release-pin-install", params: { pkg: "pi-todo-ledger", version: "0.11.0", panes: "w1:p1" }, auth: "<the user's words>", dryRun: true })
```

Each step names its check with `setup:`, `commands:` (one command per entry) and `verdicts:` (`{ kind, text }`), which become the todo's [`check`](CONTRACT.md#task-check); a step's `anchor:` string still works for this release, and the result warns about it.
The tool checks the template, the params, and the list before it writes anything, then appends every step as a pending todo in one write: ids continue the list, each step's `after` becomes `blockedBy`, and each todo keeps its check.
After that the todos are the only record of the run. The format and the checks are in [CONTRACT.md](CONTRACT.md#5-flow-templates).

## Reading the list from another extension

Listen for `todo:changed` to get the whole list after each change and on session restore:

```ts
pi.events.on("todo:changed", (data) => {
  const { sessionId, tasks, phases } = data as { v: 1; sessionId: string; tasks: Array<{ id: number; status: string }>; phases?: Record<string, string> };
});
```

If you read the journal directly, [replay the active branch](CONTRACT.md#1-snapshot-entry-todov1) from its newest valid checkpoint through its deltas.
Upgrade journal readers before enabling storage version 2: a reader that looks only for `todo/v1` can miss up to 31 changes.
New tool result `details` hold only display data and cannot restore a list.

`phases` holds the check phase (`none`, `draft`, `locked`, `armed`, `shown`) of each task the change touched, by uid. The payload is open for extension: ignore keys you do not know.
[CONTRACT.md](CONTRACT.md) describes when each fires, how validators and guards register, and what a refusal looks like.

## Configuration

Optional. Create `~/.config/pi-todo-ledger/config.json`, or `$XDG_CONFIG_HOME/pi-todo-ledger/config.json` if you set that variable.
Without one, the extension reads `rpiv-todo/config.json` from the same directories.

```json
{
  "maxWidgetLines": 8,
  "collapseKey": "alt+t",
  "view": "full"
}
```

| Setting | What it does | Default |
| --- | --- | --- |
| `view` | The panel's starting state. `"focus"` lists the tasks in progress and the next open ones, and folds the rest into one summary row. `"full"` shows the whole dependency tree. | `"focus"` |
| `maxWidgetLines` | Content rows the panel may use, heading included. Minimum `3`. Pi's tool-output expansion mode lifts the limit. | `12` |
| `collapseKey` | Key that cycles the panel focus → full → collapsed → focus, starting from `view`, in pi keybinding form (`alt+o`, `ctrl+shift+t`). A dim hint such as `+5 pending · ctrl+shift+t full` names the next state. `"off"` registers no shortcut and shows no hint. Needs `/reload` to rebind. | `"ctrl+shift+t"` |
| `guidance` | Replaces the built-in instructions the extension gives the model about the todo list (`promptSnippet`, `promptGuidelines`). Needs `/reload`. | built-ins |

More detail: [Configuration](docs/configuration.md), [`todo` tool reference](docs/tool-schema.md), [Panel and `/todos`](docs/overlay.md).
The panel's text follows the locale chosen in [`@juicesharp/rpiv-i18n`](https://www.npmjs.com/package/@juicesharp/rpiv-i18n) when it is installed.
Traditional Chinese needs `--locale zh-TW` or a `zh_TW` system locale, because the `/languages` picker offers only Simplified `zh`.
Without rpiv-i18n the panel is Traditional Chinese under a `zh_TW` or `zh_Hant` system locale and English otherwise; see [Localization](docs/overlay.md#localization).

## License

MIT. Copyright juicesharp (rpiv-todo) and wayne930242 (this fork); see [LICENSE](LICENSE) and [NOTICE](NOTICE).
