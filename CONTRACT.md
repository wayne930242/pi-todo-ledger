# Bookkeeping contract: storage version 2, events and guards version 1

Storage version 2 adds `todo/delta-v1` entries between `todo/v1` checkpoints.
Upgrade journal readers first: a version 1 reader sees only the list at the last checkpoint.
The checkpoint format, change event, namespace validators and change guards remain at version 1.
They depend on this document and on [`schema/todo-v1.schema.json`](schema/todo-v1.schema.json), never on this package's code, so they need no import from it and keep working when its internals change.

Both journal formats carry `v: 1` in `data`; the entry's `customType` tells them apart.
Within each format, later releases may add optional properties; readers ignore properties they do not know.
Any other change to a name or shape below raises the version.

## Task

A task in a snapshot or an event has these properties.
The schema's `$defs/task` is the exact definition.

| Property | Type | Meaning |
| --- | --- | --- |
| `id` | integer ≥ 1 | Unique within one list, that is one branch of one session. Ids are not stable identities: `clear` restarts them at 1, and two branches of a session (after `/tree`) can give the same id to different tasks. |
| `order` | finite number, optional | [Saved position](#open-task-order) on this branch. The position can change without changing the task's id or uid. |
| `uid` | string, optional | A random `t_` plus ten lowercase base32 characters. Create assigns it once; update, replay, and import retain it. Older tasks keep no uid. |
| `origin` | object, optional | On import from a known session, `{ session }` identifies the session that wrote the imported snapshot. A move records `{ session, id }`, the immediate source and its local id. |
| `moved` | object, optional | Source tombstone: `{ moveId, from, to, at, status }`; `at` is UTC and the inner `status` is the status to restore at the destination. The task's wire status is `deleted`. |
| `subject` | string | Short imperative line. |
| `status` | `pending`, `in_progress`, `completed`, `deleted` | `deleted` is a tombstone that stays in the list. |
| `description` | string, optional | Long-form detail. |
| `activeForm` | string, optional | Present-continuous label shown while in progress. |
| `blockedBy` | integer[], optional | Ids of tasks this task waits on. |
| `owner` | string, optional | Who works on the task. |
| `metadata` | object, optional | Free-form fields; each top-level key is a namespace (see [Namespaces](#3-namespaces)). |
| `points` | number from 0 to 10, optional | Effort estimate. |
| `anchor` | non-empty string, optional | The check that shows the task is done, such as a test command. On a task with a `check`, the ledger renders it from the check. |
| `check` | object, optional | How the task shows it is done, as witnessed commands and recorded verdicts (see [Task check](#task-check)). |
| `graph` | `single-loop`, `fan-out/fan-in`, `orchestrator-worker`, optional | Since 0.4.0: the work graph of the plan the task belongs to. Update replaces it; `null` on update clears it. A reader that finds no `graph` but a `metadata.graph` holding one of these names may treat it as the graph, as this extension does on replay and import. |
| `evidence` | Evidence[], optional | Runs of checks, oldest first. |
| `handedOver` | object, optional | On a `completed` task: another owner holds the work and no pass is claimed. `{ to, receipt, line, at }`; see [Hand a todo over](#hand-a-todo-over-reply-slots). |
| `returned` | object[], optional | The cars or other links that came back to this task, in the order they were recorded: `{ link, reason, at }`. |
| `settled` | object[], optional | Links of this task that have happened, such as a car that landed: `{ link, line, at }`. A later return of the link removes its entry. |
| `source` | string, optional | The links a follow-up task came from. |

An evidence entry is `{ command, sha?, ref?, result, at }`:

| Property | Type | Meaning |
| --- | --- | --- |
| `command` | non-empty string | The check that ran. |
| `ref` | string, optional | Tool call id of the run, or `child:<id>`; up to 64 characters without whitespace. |
| `sha` | string, optional | Revision the check ran on, such as a git commit SHA. |
| `result` | `pass` or `fail` | How the run ended. |
| `at` | string | ISO 8601 time of the run in UTC, as `Date.prototype.toISOString` writes it. The tool converts the caller's time to that form, fills in the call time when the caller leaves it out, and rejects a time more than five minutes after the call. |

`evidence` is append-only.
A `todo` `update` call adds its `evidence` items after the existing ones, and no call removes or rewrites an entry; only `clear`, which empties the whole list, drops them.
`points` and `anchor` are replaced by an update that sets them, and cannot be removed. A `check`, once set, cannot be removed either.

> [!IMPORTANT]
> Evidence is self-reported bookkeeping, not proof.
> When recording new evidence, the extension checks its shape and time; when importing or replaying a snapshot, it preserves the recorded time.
> It runs nothing and cannot tell whether the command ran or how it ended.
> A branch-bound todo's completion uses [witnessed runs](#witnessed-runs-todowitness), not an agent's report.
> The ledger also checks runs of a child launched on that todo and runs linked by a [verified rotation](#event-todo-ledgertransfer-a-synchronous-reply-slot).
> Use it to find which checks were run and on which revision, so the next round can reuse a green run.
> A consumer that judges whether a check passed after the last change, such as a guard that blocks closing a task, keeps the session's real tool results (the command's own output on the branch) as the source of truth and treats evidence only as a pointer to them.

The agent sets these fields through the `todo` tool's `points`, `anchor`, and `evidence` parameters on `create` (also on each `tasks[]` item) and `update`.

### Task check

A task holds at most one `check`, its own record of how done is shown. The schema's `$defs/check` is the exact definition.

| Field | Meaning |
| --- | --- |
| `setup` | Commands that prepare the checkout (`npm ci`). They are run, never witnessed, and never satisfy the check. |
| `commands` | Each one witnessed check: one [command part](#anchor-command-parts) per entry, written without backticks. |
| `verdicts` | Non-command checks: `{ kind, text }`, where `kind` is `review`, `visual`, `acceptance` or `other`. Each closes with a recorded verdict, not a run. |
| `new` | Indexes of `commands` written or changed for this task. Each needs one witnessed failing run before its green counts. |
| `reanchor` | `{ from, at, why }`: the one change of `commands` after locking, recorded by the ledger. |
| `recorded` | Recorded verdicts, oldest first: `{ kind, text, who, result, head?, at }`. Append-only, like `evidence`. |
| `runner` | A [runner check](#runner-checks): who runs it, a lowercase name such as `sb`. Such a check has no `setup`, `commands` or `new`. |
| `result` | With `runner`: the path under `metadata` where the runner writes its outcome, such as `metadata.sb.result`. |

A check holds at least one command or verdict, or a runner.
The ledger renders `anchor` from it, so readers of version 1 keep working: each command in its own code span, then the verdicts as `Kind verdict: text` (`Review verdict: fresh reviewer`; backticks turned into `'`) and `setup: …`, neither in a code span, joined by ` · `.
A verdict-only anchor so opens with a capitalized word before a lowercase one, which a reader such as anchorloop's close guard takes as prose, never as one command to run.
An update cannot set `anchor` on a task that has a check, and a call cannot set both.

The agent sets it through the `todo` tool's `check` parameter on `create`, each `tasks[]` item, and `update`. On update each given field replaces that field, and the others stay; `recorded` is not a parameter, and `reanchor` takes only `{ why }`.

**A legacy anchor.** A task with a string `anchor` and no `check` reads as a check: the anchor's command parts are its `commands`, and the text around them, if any, one `other` verdict. An anchor with no command part reads as verdict-only.
So existing sessions replay and complete as before, a legacy check that names commands keeps the legacy completion rule: its commands alone complete it, and its `other` verdict does not gate.
The first `check` an update sets on such a task starts from that reading.
When the anchor named commands, its `other` verdict then gates completion under the check's rule. That is a gate change the update's result names (`gate change: verdict other (…), read from its anchor's text, did not gate completion and now does`); a caller that does not want it sets `check.verdicts` without it. Recording a first verdict on such a task gains the check the same way and is named the same. A legacy anchor changed through the `anchor` parameter keeps the [legacy rule](#anchor-command-parts).

**Validation when set.** A call that sets a check refuses an entry of `commands` or `setup` that is no command part, except that `commands` also accepts `pytest` on its own.
`create` and `update` warn once for each whole-suite command added to a task outside a release, train or merge checkpoint.
The warning does not affect the check or whether the call succeeds.
When `commands` changes, the ledger looks up each command in the repository.
It walks up from the bound worktree (`metadata.boundBranch.worktree`) or the session's directory to the directory holding `.git`, and reads only files: no `PATH` lookup, no child process.

- `npm run <script>`, `npm test`, `pnpm run <script>`, `pnpm test`, and `pnpm <script>` where `<script>` is no pnpm command need the script in the nearest `package.json` up to that root.
- `make <target>` needs the target in a `Makefile`, `makefile` or `GNUmakefile` of the command's directory.
- `./path` and `../path` must exist inside the repository.

A relative leading `cd <dir> &&` moves the lookup there. Options before the subcommand (`npm --prefix x test`, `make -C x`), absolute and home paths, and other commands are not looked up.
On a task bound to a branch, a missing command refuses the call, naming the closest one the repository has (`npm run typecheck` → `npm run check`). Unbound, the call succeeds and its result carries a `Todo check:` line saying the same.

**Locking.** A check is locked once its task is bound to a branch or is no longer `pending`. Locking fixes only `commands` and `new`:

- They change once more, before their first witnessed run (passing or failing) on the bound branch, when the update sends `check.reanchor: { why }` with them. The ledger records `{ from, at, why }`, and later changes are refused. A `reanchor` sent while nothing locked changes is refused.
- A locked check with no command may gain commands once without a re-anchor, unless it has a `reanchor`: a re-anchor to no commands is the one re-anchor, so commands cannot come back after it.
- `setup` stays editable.
- `verdicts` may gain entries. Removing or rewording one is allowed, and is a gate change: the update's result names it (`gate change: verdict review (…) removed from its locked check`).

**Recording a verdict.** `update` takes `verdict: { index, who, result, head?, at? }` for `check.verdicts[index]`. The ledger appends `{ kind, text, who, result, head, at }` to `check.recorded`; `at` follows the [evidence](#task) time rules.
On a bound task `head` is required: the commit the verdict judged (seven to 64 hex digits). The ledger does not compare it with the bound head.
A verdict passes when its latest record, matched by `kind` and `text`, says `pass`, so a later failing record overrides an earlier pass. A task with only a legacy anchor gains a `check` on its first recorded verdict.

**Phases.** The ledger derives a check's phase from the task, the session's witnessed runs and the bound branch; nothing stores it.

| Phase | When |
| --- | --- |
| `none` | No check (and no anchor). |
| `draft` | A check that is not locked. |
| `locked` | Locked, and a `new` command still lacks its failing run. |
| `armed` | Locked, and every `new` command was seen failing (or there is none). |
| `shown` | Armed, every command green on the bound head or covered by [project impact proof](#project-impact-proof-todoimpact), and every verdict recorded as passing. |

A failing run of a `new` command counts on a commit that descends from the binding's `start` without being it and is an ancestor of the bound head (or is the head), so a red-test commit before the fix commit shows it. A binding made by hand has no `start`: there any ancestor of the head counts.
Exit codes 126 and 127 are no failing run: the shell could not run or find the command. Such a run is not a first witnessed run either, so the command may still be re-anchored. A missing dependency that exits with another code still counts.
A task bound after its fix has no such run. Its refusal names the way out: with no other uncommitted work, commit a revert of the fix that keeps the test, run the command, revert that commit, and run it again.
Only a task bound to a branch can show its commands; an unbound task's phase stops at `armed` while it has commands.
A runner check's phase follows its runner's outcome instead (below).

**Rendered instructions.** The result of a call that sets a check or records a verdict, and of `get`, carries the check's instructions:

```text
Check #12 (locked, bound to feat/parser @ 5f0c2a9)
  setup:  npm ci
  run:    npm test -- parser  [new: run it failing first]
          npm run check
  how:    commit first; run each line alone with bash or MonitorCreate in
          /Users/me/.herdr/worktrees/app/feat-parser on a clean head;
          one leading `cd <dir> &&` and trailing redirections are allowed;
          pipes, chains, other prefixes and expansions do not count.
  new:    run each [new] line once failing on a commit after the binding's start (the red-test commit), before the fix.
          if the fix is in: commit a revert of it that keeps the test, run the line there, revert that commit.
  verdicts: 0 review (fresh reviewer, P0/P1 = 0): not recorded
  record: update { id: 12, verdict: { index, who, result, head } }
```

Completion with a check is a rule of [branch binding](#branch-binding-metadataboundbranch): a bound task completes only once its check is shown, or by the merged-branch rules. An unbound task completes as before, whatever its check says.

#### Runner checks

Added to version 1. A check that another runner runs, such as pi-straw-boss's train server for its train steps, is registered as data on the task, never as a callback:

```json
"check": { "runner": "sb", "result": "metadata.sb.result" }
```

- `result` must name a field below `metadata.<runner>`, not the namespace itself or another runner's field.
  The ledger reads only `outcome` (`passed`, `failed` or `void`), `head` (a commit sha) and `at` from that field.
- The ledger does not require a guard on `result` or verify who wrote the outcome.
  For example, sb guards `metadata.sb.result` in train sessions. In a session where the runner does not guard the field, an agent can record its own outcome, just as it can record its own verdict.
- A runner check has no `setup`, `commands` or `new`; it may carry `verdicts`. Nothing is witnessed for it, and the agent runs nothing.
- `runner` and `result` are set together, when the check is set, and lock with it: once the task is locked they cannot change, and a check cannot become or stop being a runner check.
- Its phase: `draft` while unlocked; once locked, `locked` while the outcome is `void` (the runner will not show it), `shown` when the outcome is `passed` and every verdict is recorded as passing, else `armed`. On a bound task a `passed` outcome that names a `head` shows the check only when that is the bound branch's head; one with no `head` counts on the head.
- Its anchor reads `Run by sb, outcome in metadata.sb.result`, and its rendered instructions say `run by sb` and the outcome: `result: metadata.sb.result: passed @ 5f0c2a9 at 2026-12-10T10:00:00.000Z`, or `no outcome yet`.
- The [`todo:check`](#event-todocheck-a-reply-slot) probe answers for it as for any check: never `shown`, and `locked` on a `void` outcome.
- A bound runner check completes on a `passed` outcome on the head, or by the merged-branch rules with the commit the outcome names as the tested commit of the branch's own work. A `void` outcome in `metadata.sb.result` completes by the [void rule](#branch-binding-metadataboundbranch) as before.

## 1. Snapshot entry `todo/v1`

Each change appends one custom entry on the current branch.
The first write is a checkpoint:

```json
{ "type": "custom", "customType": "todo/v1", "data": { "v": 1, "tasks": [], "nextId": 1 } }
```

`data` matches the schema's root: `v`, every task in id order including tombstones, and `nextId`, the id the next created task receives.
In a child session launched on a todo it also carries `parent: { session, item }` (see [Nested ledger](#nested-ledger)); every later snapshot of that session repeats it, and no import or copy brings another session's `parent`.

### Delta entry `todo/delta-v1`

A delta names the previous ledger entry by its Pi entry id and carries complete versions of the tasks that changed.
For example, after a checkpoint with Pi entry id `0cc8d425` and two tasks, this entry replaces task 2 and leaves task 1 alone:

```json
{ "type": "custom", "customType": "todo/delta-v1", "data": { "v": 1, "base": "0cc8d425", "changes": [{ "id": 2, "subject": "Review", "status": "completed" }], "nextId": 3, "sessionId": "s" } }
```

To read the list, walk `ctx.sessionManager.getBranch()` from the newest valid checkpoint in chronological order.
For a file, follow `parentId` back from the last entry to select that branch first.

1. A valid `todo/v1` checkpoint replaces the entire list and header.
2. For `todo/delta-v1`, check `data` against `$defs/delta` and require `base` to equal the Pi entry id of the preceding **valid** checkpoint or delta on this branch.
   Ignore intervening messages, witnesses and other entry types.
3. Replace each existing task in place by `id`, including the removal of any fields the new task omits.
   Append new tasks in `changes` order.
   A delta never removes or reorders tasks, and `changes: []` can change the header alone.
4. Take `v`, `nextId`, `sessionId`, `receivedMoves` and `parent` from the delta alone.
   Omission clears an optional field.
   Reject duplicate task ids in the base or in `changes`, and require `nextId` to exceed every resulting task id.
5. Accept the entry only if the reconstructed snapshot matches the root schema.
   Skip invalid entries whole, without advancing the base or applying any of their changes.
   A delta without its base cannot restore a list.
6. Storage version 2 allows at most 31 accepted deltas after a checkpoint.
   Once the reader accepts the 31st, it keeps that state and ignores all further deltas until the next valid checkpoint resets the count.

The writer starts a new checkpoint after 31 deltas, for a reset or transfer, when the base is uncertain, or when the checkpoint costs no more bytes.
In a session file, it also starts a new checkpoint if a delta would span more than 4 MiB from the start of its checkpoint, counting intervening messages and other entries.
After a restart or tree switch the writer starts a new checkpoint rather than assume how far back the old one sits in the file.

`list`, `get` and an `update` whose values equal the current ones write no entry.
Neither does a call that the tool, a namespace validator or a guard rejects before the append.

### Import into an empty list

Since 0.2.0, `todo` accepts `{ "action": "import", "path": "handover.json" }` as an additive operation within v1.
Since 0.4.0, `{ "action": "import", "session": "<id, unique id prefix, or .jsonl path>" }` replays the checkpoint and deltas on another session's current branch instead, looking ids up in pi's session directories; a snapshot without `sessionId` takes the source session's id.
The file contains the snapshot `data` itself, not the surrounding session entry.
Import requires an empty list (even a tombstone counts as a task), unique task ids, a task for every `blockedBy` id, and a `nextId` greater than every task id.
New snapshots carry the writer's `sessionId`. Import uses it to set each task's `origin.session`, replacing any previous source. If the snapshot lacks `sessionId`, import leaves `origin` untouched. All other task fields, including historical evidence timestamps, and the supplied `nextId` are preserved.

Since 0.11.0 the `flow` tool appends through the same import path to a list that need not be empty; see [Flow templates](#5-flow-templates).

### Move selected tasks

Since 0.12.0 a source can call `todo({action: "move", ids, to})` to hand off a batch without writing to the other session's journal.
`to` is the destination's exact session id, not a prefix, path or title; a launcher may reserve the id before opening the session.
A pi journal filename reserves 31 bytes for the timestamp, separator and `.jsonl`, leaving at most 224 ASCII bytes for the id within a 255-byte filename component.
The writer claim uses a fixed-length hash, so it fits even when the journal name reaches this limit.
All ids must be distinct existing non-deleted tasks.
When one end of a `blockedBy` edge is staying and the other is leaving, the call refuses with both ids.
Include both ends, or pass `dropBlockers: true` to remove all such edges and keep the internal ones; dependencies *of* a previously deleted task are historical and need no change.

Run the import in the destination session's own pi process; do not start a second pi on its journal to deliver the file.
Pi does not support concurrent writers to one session file.
On a local filesystem the ledger claims the journal for transfers on session start and holds that claim until shutdown or process exit.
A second live writer, an unverifiable owner, or a manager whose view disagrees with the journal cannot send or receive.
The claim covers transfer calls only: it does not coordinate other tools, older extensions, remote hosts, or manual edits to the journal.
Both sessions need a persisted pi journal: in-memory sessions and new sessions that have not yet written their first message cannot transfer tasks.
The source confirms the new snapshot's exact journal entry on disk and syncs it before emitting `todo:changed` or publishing the file.
The destination does the same before acknowledging receipt.
A retry verifies the raw checkpoint and each subsequent delta used to reconstruct the receipt or tombstone, before replay normalizes legacy fields.
Before the append the ledger records the journal's size and verifies its last complete entry.
If the append throws, the transfer fails; you can retry if pi rolled back its in-memory entry and the journal's identity, size and last record are unchanged.
If the journal grew, pi cannot tell the ledger which bytes it wrote, so the ledger leaves the file intact, even when the extra bytes look like part of the expected record.
If the journal grew or the ledger cannot verify the original tail, the result reports both the append error and the verification failure.
The session then refuses further ledger writes; stop pi, repair the journal and restart before retrying.
A sync error after append is not a rollback: the tool reports failure and restores its live list from the snapshot it can verify on disk, so a later edit cannot erase the receipt or revive a moved task.
If the journal cannot be verified, that pi process blocks further ledger writes for the session; restore the journal and restart pi before retrying.

The source marks each moved task `deleted` and adds `moved`; `list` and `get` show the destination and time, but `update` cannot change the tombstone.
The source no longer waits on the task.
It keeps the original fields in the tombstone so it can reconstruct the move file.
A successful result includes the absolute `details.movePath`: `<agent dir>/todo-ledger/moves/<moveId>.json`, published by rename with mode `0600`.
If the file was not written after the commit, or the path was lost, repeat the same selection and destination before clearing the source list: this reconstructs the file from its tombstones without a second move or event.

In the destination, call `todo({action: "import", path: movePath, append: true})`.
The JSON file (`$defs/moveFile`) contains `{kind: "todo/move-v1", moveId, from, to, tasks}`; it is not a `todo/v1` snapshot.
As with a snapshot import, import only a file supplied by a trusted source: the target checks the destination id, task shapes, ids, uids and dependency graph, not the sender's identity.
The batch appends in source id order starting at the target's `nextId`; `blockedBy` uses the new local ids and `origin` records the old session and id.
The source keeps `order` in its tombstones but omits it from the move file, including on retry.
That way even a receiver that copies unknown fields appends the batch after its existing tasks.
The destination also ignores `order` in incoming move files.
A snapshot copy into an empty list keeps `order`.
A uid already present anywhere in the destination refuses the entire batch.
If the session switches branches while a transfer is waiting, retry on the intended branch; a proposal for the previous branch cannot commit to the new one.
The first import writes the UUID to the snapshot's optional `receivedMoves` array in the same commit as the tasks, then emits `todo:changed`.
Another import of the same batch on that branch succeeds without writing or emitting, even after a clear or restart.
Snapshot *copy* does not import another session's receipts.
Keep the file until the destination acknowledges its import; it is safe to remove afterwards.

A source namespace registration with `moves: true` gets `validate(value, tombstone, "move")`; without it the validator sees the result of an ordinary `"delete"` on the original task: no `moved`, `metadata.waitsOn`, or `metadata.until`, and a removed key's value is `undefined`.
Only that deletion view drops the wait fields: the task in the move file and the task at the destination keep `metadata.waitsOn` and `metadata.until`, including on a retry.
For example, sb can refuse a move when `op === "move"` and its child still runs.
A kept task that loses dependencies is validated as an update.
All source change guards must register `moves: true` to judge the batch as `op: "move"`, including any removed edges in `after`; otherwise the move is refused.
All target guards must opt into imports (`imports: true`): the guard sees `op: "create"`, `params.append: true`, the original `before` and the combined `after`.
Target namespace validators see only newly appended tasks as creates.

### Migration from rpiv-todo

When a branch has no `todo/v1` entry, the extension restores the list from rpiv-todo's records, newest first by kind:

1. custom entries with `customType: "rpiv-todo-state"`, whose `data` holds `tasks` and `nextId`;
2. otherwise, `toolResult` messages of the `todo` tool, whose `details` hold `tasks` and `nextId`.

A valid `todo/v1` checkpoint and its deltas win over both, even when an rpiv record appears later on the branch.
The extension writes no rpiv records.
New `todo` results mark `details.partial: true` and carry the action, any display rows, `error` on refusal or `movePath` on a successful move.
Never replay these results, even for `list`.

## 2. Event `todo:changed`

The extension emits on `pi.events`:

```ts
pi.events.on("todo:changed", (data) => {
  const { v, sessionId, tasks } = data as { v: 1; sessionId: string; tasks: Task[] };
});
```

It fires:

- after each checkpoint or delta, with the full resulting list (a transfer must also pass journal confirmation);
- after the extension restores a session's list on `session_start`, `session_compact`, and `session_tree`, including when the list is empty.

`sessionId` is the session whose list changed; a child session has its own list and its own events.
`tasks` is the full list, tombstones included, as a copy: changing it does not change the list.
`phases` is the [check phase](#task-check) of each task the change touched, by uid: the tasks a call created, updated, deleted, imported, appended or moved, and every task of a restored list. A task without a uid is left out, and a `clear` names none. The ledger derives each phase as `todo get` does, reading the bound branch, so readers such as a close guard, a train's wake or a widget need not; the event goes out once those reads end, in the order the session's changes committed. A witnessed run changes a phase without a change of the list and fires no event: the next event, or `todo get`, shows it.

```ts
const { phases } = data as { phases?: Record<string, "none" | "draft" | "locked" | "armed" | "shown"> };
```

The payload is open for extension: later releases may add keys beside `v`, `sessionId`, `tasks` and `phases`, and readers ignore the keys they do not know.
`v` is its only version field.
The ledger itself listens to no `todo:changed`.
The payload matches `$defs/changedEvent` in the schema.

### Event `todo:attempt`

The ledger emits this notification on `pi.events` once per reserved call during `tool_call`, before a later handler may wrap or block it.
It describes a declared check on a clean bound head, not a result or a grant of authority.
A diagnostic, a wrapper the ledger saw first, a red-only capture or a task without a uid cannot supply a match.

```ts
interface AttemptEvent {
  v: 1;
  session: string;
  sessionFile?: string;
  toolCallId: string;
  tool: "bash" | "MonitorCreate";
  command: string;
  core: string;
  checkout: string;
  head: string;
  serves: Array<
    | { uid: string; own: true; children: string[] }
    | { uid: string; own: false; parentFile: string }
  >;
}
```

`command` is the original input, `core` the steps' words joined with ` && ` after setting aside the leading directory change, head pin and redirections.
`checkout` is the resolved directory and `head` the full commit id.
`serves` names only matching tasks, with child session files from `todo/launch` or the parent file from the child's link.
The event contains no output and requires no listener.
If a guard blocks a call, `tool_execution_end` retires it as `unknown` unless its result or monitor start already took it out of the pending calls.

### Event `todo:waits` (a synchronous reply slot)

An extension that missed `todo:changed` can read the active session's [wait marks](#wait-marks-metadatawaitson-metadatauntil):

```ts
interface Wait { uid: string; id: number; waitsOn?: string; until?: string }
const req: { v: 1; out?: { sessionId: string; waits: Wait[] } } = { v: 1 };
pi.events.emit("todo:waits", req);
const current = req.out;
```

The ledger sets `out` before `emit` returns, even when `waits` is empty.
It leaves the slot alone for another version, an existing answer or no active session.
The query reads the committed list without writing a journal entry, running guards or emitting a change.
Changing the reply cannot change the list.

Each open waiting task contributes one row in list order, with its nonblank `waitsOn`, its future `until` in the original ISO spelling, or both.
An expired deadline drops out of the reply without cancelling a `waitsOn` or triggering `todo:changed`.
For a legacy task without a uid, `uid: ""` means no stable identity and must not be used as a routing key.
A move removes the row from the source and the destination import restores it with the same uid and wait marks but a new local `id`.

### Event `todo-ledger:transfer` (a synchronous reply slot)

A controller replacing a main session in the same pane can transfer its whole ledger through Pi's `newSession`.
An ordinary import, fork or session switch cannot transfer proof.

```ts
interface RotationRequest {
  v: 1;
  mode: "rotate";
  op: "probe" | "prepare" | "abort" | "claim" | "receipt";
  from: string;
  to?: string;
  transferId?: string;
  out?: { ok: true; count: number; transferId?: string; bind?: (sm: SessionManager) => void }
      | { ok: false; unresolved: string[] };
}
const q: RotationRequest = { v: 1, mode: "rotate", op: "probe", from };
pi.events.emit("todo-ledger:transfer", q);
```

Use exact Pi session ids for `from` and `to`, a fresh request object per call and one lowercase UUIDv4 `transferId` per attempt.
The ledger answers before `emit` returns, leaving other versions and occupied reply slots alone.
A missing reply or `ok: false` gives no permission to proceed.
`count` includes every task, even pending tasks and tombstones; zero is a valid answer.

1. The source calls `probe` with `from` alone to check its live list against the active branch of its local journal.
2. Freeze monitor delivery first, then call `prepare` with `from` and `transferId`.
   The ledger blocks changes, forks and tree navigation and returns `bind`.
   If Pi cancels before replacement, call `abort` on the source with the same pair. Wait for the ledger to confirm success before resuming monitor delivery or other work.
   An aborted id cannot be reused.
3. Pass the source journal as `parentSession` and call `bind(sm)` first in `newSession`'s `setup`.
   At shutdown the ledger rechecks the source and records Pi's chosen target path.
   The binder publishes the fresh target journal without a user or assistant message and reopens it on the same manager, so other setup entries persist too.
4. After `session_start`, the successor calls `claim` with `from`, `to` and `transferId`, then `receipt` with the same fields.
   `resources_discover` is late enough, even before the first turn.
   The first successful claim releases the ledger's write hold and announces the restored list through `todo:changed`.
   Confirm the ledger claim and receipt before claiming monitors. A monitor can deliver its only `monitor:finished` event during the claim, and a locked ledger cannot record it.
   The controller must still verify the other participants before directing work.
   A repeated claim or receipt checks the same checkpoint without appending another list. A late monitor result may arrive between checks, but editing the list or starting a new monitor invalidates the receipt.

Keep both journals in place and retain the private attempt record in `todo-ledger/rotations/` under the Pi agent directory.
After Pi has attached the designated successor, reopen that exact file in the same pane to retry an interrupted claim or check a lost reply.
Once the successor has claimed the ledger, Pi can reopen that exact session file in another pane on `startup`, `reload` or `resume`.
The ledger verifies the claim and checkpoint before allowing writes, and only one writer may hold the file at a time.
The `claim` and `receipt` operations still require the original pane.
A retired source cannot abort or take the ledger back.
If the journal, destination, writer or attempt cannot be verified, keep the records for recovery and report `unresolved` to the controller.
Do not start another successor or rerun a command to reconstruct its outcome.

#### Rotation entries and proof

`todo/rotation-out` records `{ v: 1, transferId, from, file, pane, digest, target }` in the source journal.
`file` and `target` are absolute journal paths; `digest` is the SHA-256 of the preceding `todo/` rows on the active branch, including their entry and parent ids.
The target's first ledger entry, `todo/rotation-in`, adds `to` to those fields.
Its next entry is the exact `todo/v1` checkpoint with only the writing session id changed.
The private receipt pins the two target entries by id and SHA-256.
If a historical journal later becomes unreadable, the same writer can reopen the verified local checkpoint and run fresh checks.
The ledger cannot confirm the transfer again or count inherited proof without the original journals.
Restoring the list preserves task ids, uids, dependencies, waits, checks, verdicts, evidence and move receipts.
It does not copy launches or witnesses into the new session.

After each replacement the ledger follows every receipt back to the original journals.
A task keeps proof only while its id, uid, origin, subject, description, branch binding, anchor and check definition agree throughout that history.
Changing progress, waits or recorded verdicts alone does not change the definition.
The ledger checks a child's parent link against the session that launched it, even when the child finishes after another replacement.
A missing link, a cleared and reimported list, a copied command or editable metadata cannot establish a run.
The usual branch and commit checks still apply.

### Events `todo:move-capable` and `todo:move` (reply slots)

An extension in the source session can [move selected tasks](#move-selected-tasks) on condition that the whole list still matches the snapshot it read.
For a preview, ask whether the ledger supports this operation:

```ts
const sessionId = ctx.sessionManager.getSessionId();
const probe: { v: 1; sessionId: string; out?: true } = { v: 1, sessionId };
pi.events.emit("todo:move-capable", probe);
```

The ledger sets `probe.out` to `true` before `emit` returns.
The probe writes nothing and does not check whether a particular move would succeed.
For example, sb can preview a handoff, write the backlog and read it back before requesting the move to `backlog-<digest>`:

```ts
type MoveReply = { ok: true; movePath: string } | { ok: false; refusal: string };
const req: { v: 1; sessionId: string; ids: number[]; to: string; expected: Task[]; out?: Promise<MoveReply> } =
  { v: 1, sessionId, ids, to: `backlog-${digest}`, expected: snapshot.tasks };
pi.events.emit("todo:move", req);
const reply = await req.out; // undefined if no ledger answered
```

Both events require version 1 and the active session's exact `sessionId`.
The ledger leaves an existing `out` alone and sets the move promise before `emit` returns.
If no ledger answers, `out` stays `undefined` and nothing moves.

Pass `expected` as the complete `tasks` array [reconstructed from the current branch](#delta-entry-tododelta-v1), in order, including unselected tasks and tombstones.
The ledger copies the request's arrays at `emit`, compares `expected` by deep equality when the request reaches the front of the session queue, and checks again after the guards, immediately before committing.
A change to any task, even a nested metadata field, invalidates the snapshot.
The move uses the tool's branch, writer and journal checks, namespace validators and move guards.
The event accepts no `dropBlockers` option: include both ends of each dependency.

Success returns `{ ok: true, movePath }` after the ledger verifies and syncs the source journal and publishes the file.
A malformed request for this session, a stale snapshot or a failed move returns `{ ok: false, refusal }`.
A sync or publication failure can leave the move recorded even though the caller got no path.
Before retrying, read the source branch again and check which tasks moved.
To recover a recorded move, send the same full batch of `ids` and `to` with the **current** `snapshot.tasks`, including the move tombstones.
The ledger verifies and syncs the recorded move and republishes the same file without another journal entry or `todo:changed` event.

### Event `todo:import` (a reply slot)

An extension in the destination session can ask the ledger to [append a move file](#move-selected-tasks) without a separate `todo` call:

```ts
type ImportReply = { ok: true; ids: number[] } | { ok: false; refusal: string };
const req: { v: 1; sessionId: string; path: string; append: true; out?: Promise<ImportReply> } =
  { v: 1, sessionId: ctx.sessionManager.getSessionId(), path: movePath, append: true };
pi.events.emit("todo:import", req);
const reply = await req.out; // undefined if no ledger answered
```

Only the ledger running in the active session with that exact `sessionId` answers version 1.
It sets `out` to a promise before `emit` returns, leaving an existing answer alone.
If no ledger answers, `out` stays `undefined` and the event writes nothing.
The caller can still import the same file with `todo({action: "import", path: movePath, append: true})`.

`path` must be a non-blank string, absolute or relative to the session's working directory.
The event requires `append: true` and accepts no `session` source or snapshot copy.
It uses the tool's session queue, branch and journal checks, namespace validators and import guards, including `sb-pool` when registered.
The promise resolves after the import finishes:

- A new batch writes one `todo/v1` entry and emits `todo:changed` once before returning `{ ok: true, ids }` with the new local ids in source id order.
- A verified receipt returns `{ ok: true, ids: [] }` without a second write or event, even after `clear`.
- A malformed request for this session or a failed import resolves to `{ ok: false, refusal }` with the reason.
  If the session or branch changes before commit, the pending import cannot write to the replacement.

A refusal can arrive after the tasks and receipt are already on disk, for example if the journal sync reports an error after the append.
Keep the move file and follow the [recovery steps](#move-selected-tasks) if the journal needs repair.
Retry the same file on the same destination branch before considering whether to release a work claim.
A reply of `{ ok: true, ids: [] }` confirms the earlier import; it does not mean the batch was empty.

### Hand a todo over (reply slots)

Work can leave a session before it is finished, for example when a merge train takes the session's branch as a car.
The extension that carries the work, such as pi-straw-boss, records this through four events.
The `todo` tool has no parameter for any of it, and drops these fields if a call supplies them.
A todo that an `update` completes loses any `handedOver` it carried, and an import or a move keeps the field only on a `completed` task.
An import still [trusts its file](#move-selected-tasks): a snapshot or move file can bring in a task that is already `completed` with `handedOver`, so a guard must not take the field on an imported task as proof of a receipt.

```ts
type Row = { id: number; uid?: string };
type TodoReply = Row & { ok: true; changed: boolean; status: TaskStatus };
type HandOverReply = TodoReply & {
  unsettled: string[]; // the links of `to` that have not landed as far as this todo knows
  released: Row[];     // todos that can go on now
};
type SettleReply = {
  ok: true; changed: boolean;
  cleared: Array<Row & { waitsOn?: string; until?: string }>; // what each wait still waits on
  released: Row[];                                            // todos that can go on now
};
type Refusal = { ok: false; code: string; refusal: string; movedTo?: string };

const ask = <R>(event: string, fields: object): Promise<R | Refusal> | undefined => {
  const req: { out?: Promise<R | Refusal> } = { v: 1, sessionId, ...fields } as object;
  pi.events.emit(event, req);
  return req.out; // undefined if no ledger answered
};

// The train took the car: complete the todo as handed over.
await ask<HandOverReply>("todo:hand-over", {
  item: "t_k7wrx2jzfq", to: "car:817d7ebf1", receipt: "received by session 01a29c65",
  line: "train 1224ha, car 817d7ebf1", at: "2026-12-24T00:14:00Z",
});
// The car came back: reopen that todo.
await ask<TodoReply>("todo:reopen", {
  item: "t_k7wrx2jzfq", link: "car:817d7ebf1", reason: "gate red: api tests", at: "2026-12-24T01:30:00Z",
});
// The car landed: record it on the todo that sent the car, clear the waits on it and let dependents start.
await ask<SettleReply>("todo:settle", {
  item: "t_k7wrx2jzfq", link: "car:817d7ebf1", line: "landed 1.68.0 @ 9f9f9f9", at: "2026-12-24T06:20:00Z",
});
// Work that follows the landing comes back as one new todo.
await ask<TodoReply>("todo:follow-up", {
  link: "car:817d7ebf1", subject: "After car 817d7ebf1 landed", lines: ["check that ws01 runs 1.68.0", "close the ticket"],
});
```

All four events require version 1 and the active session's exact `sessionId`.
The ledger reads the request and sets `out` before `emit` returns, and leaves an existing `out` alone.
The promise never rejects.
`item` is a uid; `<session8>#<id>` is not accepted, because `clear` gives the same id to another todo.
It is optional on `todo:settle`.
Links are the ones listed under [Wait marks](#wait-marks-metadatawaitson-metadatauntil), except `monitor:` and `loop:`.
`to` and a follow-up's `link` accept several links separated by spaces; `todo:reopen` and `todo:settle` take one.
A car matches when one sha is a prefix of the other.
`at` is when the event happened, with its time zone, not when the caller asked.
The ledger orders the receipts, returns and landings of a todo by `at`, so take all of them from one clock, such as that of the server that keeps the car's record.
Text is folded to one line and cut at 500 characters.

| Event | What it writes |
| --- | --- |
| `todo:hand-over` | An open todo becomes `completed` with `handedOver`, and its wait ends. The check, its verdicts and `evidence` stay as they were: the receipt is in `handedOver.receipt`, because an evidence entry would have to claim `pass` or `fail`. |
| `todo:reopen` | Adds the link and the reason to `returned`. The todo becomes `in_progress`, without `handedOver` and without a wait, unless it was handed over again after the return. See [Order of arrival](#order-of-arrival). |
| `todo:settle` | Removes the link from every open todo whose `waitsOn` is a list of links, and adds `settled` there. Other links, prose and `until` stay. A todo handed over to the link also gets `settled`, and so does the todo named in `item`, even before its hand-over. |
| `todo:follow-up` | One `pending` todo with the lines as its description and the links as `source`. |

Each write appends one journal entry and emits one `todo:changed`.
A refusal writes nothing.
`released` lists the todos that this write lets go on: open, with no wait left and nothing that blocks them.
It can name the todo in `item` itself, when that one waited on its own car: leave it out before you wake anyone.
These events record what has already happened, so namespace validators and change guards are not asked, and neither is the [completion gate](#branch-binding-metadataboundbranch).
[`todo:phase`](#branch-state-and-cleanup) reports a handed-over todo as `completable` with nothing missing.
A close guard or reminder that keeps its own reading of a check should skip a `completed` task that has `handedOver`.

#### Dependents

A handed-over todo still holds the tasks it blocks until every link in `handedOver.to` is settled.
The ledger frees dependents when the work they need is done, and a car that has been received can still come back.
A blocker therefore holds a task when either is true:

- its `status` is `pending` or `in_progress`;
- its `status` is `completed`, it has `handedOver`, and some link of `handedOver.to` has no match in `settled`.

The ledger shows such a blocker as handed over and not landed, but does not refuse an agent that starts the dependent anyway, as with any other blocker.
A reader that looks only at `status` starts dependents too early and needs this rule.
The extension must send `todo:settle` for every landing, including one without follow-up work; otherwise the dependents stay held.

#### Order of arrival

Receipts, returns and landings can reach the ledger in any order, and the todo ends the same if the extension keeps three rules:

- Hand a todo over when the last of its cars is received, with all of them in `to`. A later hand-over replaces the one before.
- Name the todo that sent the car as `item` in every `todo:settle`.
- Send one `todo:reopen` for each trip of a car. A second one for a car that has already come back, such as when it is dropped later, would reopen the todo that a repaired car has closed since.

This is what the ledger does with a message that arrives early or late:

- **A landing before its hand-over** is kept on the todo that `item` names, and the hand-over counts it. Without `item` it is lost. The hand-over's reply lists in `unsettled` the links with no landing on record: if one of them has landed, send its `todo:settle` again.
- **A return before its receipt** is kept on the open todo, and the late receipt is then `stale`, whatever links it names. A receipt dated after the return is a new trip and is accepted.
- **A return dated before the current hand-over** is kept too, but the todo stays handed over. Read `status` in the reply to see which case it was.
- **A landing dated before a return of the same link** changes nothing on the todo that has the return. A return likewise removes an earlier landing, so the next trip of the same car starts unsettled.
- **At the same instant** a return comes after the receipt and the landing.

When `todo:settle` names a todo that is `moved` or `unknown`, send it to the session in `movedTo` if there is one, and send it here once more without `item`: other todos on this list may wait on the link.

#### Repeats

A repeated request writes nothing and returns `{ ok: true, changed: false }`, unless the todo has moved on: then a receipt is `stale` after a return, and a return is `closed` once the todo is completed on its own.

- **Hand-over:** the same links again, at the same or an earlier `at`, change nothing. Different links at an earlier `at` are `stale`.
- **Reopen** and **settle:** a link whose return or landing is already recorded at the same or a later `at` changes nothing.
- **Follow-up:** the links identify the todo. While it is on the list, even completed, deleted or moved, a repeat returns it with its `status` instead of making another. `clear` forgets it.

| `code` | Meaning |
| --- | --- |
| `invalid` | The request is malformed; repeating it cannot help. |
| `blocked` | The ledger cannot write now: a rotation is pending, another process owns the journal, the session ended, the request came from inside a guard, the append failed, or `at` is more than five minutes ahead of this machine's clock. Ask again later. The reason can also be that the journal is not as this process left it: another pi wrote to it, or its last line was cut by a crash. Asking again at once does not help then; the next entry this session writes, or opening the session again, may. |
| `unknown` | No such todo on this branch, or it was deleted. |
| `moved` | The todo moved to the session in `movedTo`; ask there. |
| `closed` | To hand over or reopen: the todo was completed without a hand-over. |
| `stale` | To hand over: the todo already records a later hand-over, or a later return. |

Imports, moves and session rotation carry all four fields.
Ledger 0.22.2 and earlier read a handed-over todo as `completed` and keep the fields on later edits, but show its dependents as free and cannot reopen it.

### Event `todo:wait-answer` (a reply slot)

Added in 0.26.0. The user can answer a wait card away from the session that raised it, for example on a phone.
The extension that keeps the cards, such as pi-straw-boss, then has that session's ledger write the answer on the todo:

```ts
const req = {
  v: 1, sessionId, item: "t_k7wrx2jzfq", workspace: "w15X", card: "W12",
  answer: { text: "yes, on Monday", at: "2026-12-27T00:14:00Z", where: "phone" }, // where is optional
  out: undefined as Promise<TodoReply | Refusal> | undefined,
};
pi.events.emit("todo:wait-answer", req);
```

The rules for `sessionId`, `item`, `at`, `out` and refusals are those of the [hand-over events](#hand-a-todo-over-reply-slots).

- The answer goes to `metadata.waitAnswers["<workspace>/<card>"]`. Line breaks stay, and the text is cut at 4,000 characters. A newer `at` replaces the answer; the same or an older one writes nothing and replies `changed: false`.
- If the todo's `waitsOn` holds only links and cards, the names of this card leave it: `W12`, `w15X/W12`, and either one after `card:` or `wait:`. Other cards, links and `until` stay. If `waitsOn` holds any other words, it stays whole, because the prose may name more to wait on.
- The status, check and evidence do not change.

### Event `todo:check` (a reply slot)

Added to version 1. A launcher that binds a todo, such as pi-straw-boss at `subagent item`, asks the ledger about that todo's check before it opens a pane or takes a capacity slot:

```ts
const req: { v: 1; item: string; cwd: string; resume?: boolean; out?: CheckReply } = { v: 1, item, cwd };
pi.events.emit("todo:check", req); // the ledger's handler fills req.out synchronously

type CheckReply =
  | { ok: true; phase: "draft" | "locked" | "armed" | "shown"; rendered: string } // rendered: the instruction block, verbatim for the brief header
  | { ok: true; phase: "none" }                                                   // the todo has no check: launch as today
  | { ok: false; refusals: string[]; closest?: Record<string, string> };           // e.g. { "npm run typecheck": "npm run check" }
```

- `item` is the launch's item: a uid, or `<session8>#<id>`. The ledger resolves it in the lists this process holds; an item none of them holds, or more than one, reads as `{ ok: true, phase: "none" }`, so the launch goes as it does today.
- `cwd` is the child's launch checkout (the worktree), not the parent's. From it the ledger finds the repository root by walking up to `.git` (a file or a directory), and looks each command of the check up there as [Validation when set](#task-check) does. It reads at most `package.json`, `Makefile` and the paths the commands name; it runs no git or other process and uses no network.
- A command the repository does not have gives `ok: false`: one refusal per missing command (`#12 "Port the parser": "npm run typecheck" is not in the repository at /path: /path/package.json has no script "typecheck"; closest: npm run check`), and `closest` maps each such command to the closest one the repository has, when there is one. A launcher refuses the launch.
- Otherwise `rendered` is the [rendered instructions](#task-check) as the check stands once the launch binds it, and `phase` the phase the launch leaves it in. Without git the ledger sees no witnessed run and no branch head, so `phase` is `draft` when the todo is pending, unbound, and `cwd` is no linked worktree (a launch binds a todo only to a linked worktree's branch), `locked` while the check has `new` commands, and `armed` otherwise; the probe never says `shown`.
- A verdict-only check, and a legacy anchor read as a check, answer the same way: `ok: true` with their block.
- `resume: true` marks a `subagent_resume`; it is answered the same way.
- `out` left `undefined` means no ledger answered (none is loaded, or `v` is another version). A malformed request of version 1 (no `item` or `cwd` string) gets `ok: false` with a refusal naming the field. A handler leaves an `out` already set alone.

The ledger's own launch hook puts the same verdict on the launch's result: after it binds the todo, the result carries the rendered instructions (with the phase and witnessed runs as the binding leaves them), or a `Todo check:` line for each refusal. The launch has already happened then; the line says to set the command the repository runs.

## Reading the list

Each `todo:changed` payload and each snapshot reconstructed from the journal holds the session's whole list at that point.
A consumer replaces its copy of that session's list with it every time.
It never merges tasks by `sessionId` and `id`: after `clear` or a branch switch, the same id names a different task, and a merge would keep tasks that no longer exist or attach old fields to new tasks.

### Open task order

Snapshots, delta replacements, guard inputs and `todo:changed` keep tasks in id order.
Readers that ignore `order` can still replay the same records.
If no open task has an `order`, each view keeps its previous layout.
Otherwise, compute the display order before filtering by status or cutting the list to fit:

1. Sort open tasks (`pending` and `in_progress`, including waits) by ascending `order`, breaking ties by id. Tasks without `order` follow in id order, including appends from older writers.
2. Visit tasks in that saved order. Before showing a task, visit its open `blockedBy` prerequisites in the same saved order, recursively. Visit each id once, skipping any edge back to a task already reached.
3. Keep the resulting order within each group a view shows. A current-work summary can show active tasks first. Placement changes neither eligibility nor scheduling.

`todo` accepts `before` on `create` and `update` only.
Its value names another open task by local id, and the source must remain open after the edit.
For a batch, one top-level `before` places all the new tasks in input order.
The ledger checks the proposed dependencies and refuses to place a task before its own open prerequisite, naming the chain.
It removes the sources from the saved sequence and inserts them immediately before the target in one guarded change.
The first placement assigns integer positions to the open tasks.
Later placements reuse gaps between positions, adjusting neighboring rows when needed.
Namespace validators see every task whose position changes, and a successful change emits one event.
For each task in `phases`, a child's runs count only for the task that child was launched on.
An update that leaves the saved sequence and all other fields unchanged reaches the guards as a no-op and writes nothing.

For example, if #1 needs #4, the display can already show #4 just before #1.
An explicit `before: 1` on #4 still changes the saved order if the tasks were not adjacent there.
Removing the dependency then leaves #4 before #1.

## Nested ledger

Added to version 1. A subagent launched on a todo keeps its own list, linked to that todo: the parent item is the child's root, never copied, and each side reads the part of the other that concerns it.

**The parent link.** At a launch or resume with `item`, pi-straw-boss sets two variables in the child's environment, both or neither, beside `PI_SUBAGENT_SESSION` (the child's own session file) and `PI_SUBAGENT_ID` (the run id):

| Variable | Value |
| --- | --- |
| `PI_SUBAGENT_PARENT_ITEM` | The parent todo's uid (`t_…`). `<session8>#<id>` is accepted too. |
| `PI_SUBAGENT_PARENT_SESSION` | The absolute path of the parent's session file. |

At session start the child's ledger, its only writer, writes `parent: { session, item }` on its snapshot once. The variables apply only to a session with a session file that `PI_SUBAGENT_SESSION`, when set, names.
A later start with the same values (a resume) keeps the link; one naming another parent is refused, and the child's `list` and `get` show a `Parent link:` note saying so. One variable without the other, an item that is no uid or `<session8>#<id>`, or a relative session path link nothing, with the same note. Without the variables the list behaves as before.

**The child's header.** A child's `list` and `get` open with the parent item, read-only: its subject, status and [rendered instructions](#task-check), with its phase as the child's own witnessed runs stand, read by uid from the checkpoint and deltas on the parent's current branch.
The child looks for the latest ledger entry in the last 16 MiB of the parent's file.
If it finds a delta there, it can read up to 4 MiB farther back to reach the checkpoint.
It reports an unreadable list if it cannot reconstruct one within those limits.
One line says that the child's todos only subdivide the parent item: a child todo exists only for a step smaller than the item, with a check that covers that step; a child doing the whole item creates none and works the parent's check. The parent item is never a task of the child's list, and an edit of the parent's check shows at the child's next read.

**Rollup files.** The child's ledger writes one file, by atomic rename, after each change of its list or witnessed runs, and once at session start:

```text
<agentDir>/todo-ledger/rollup/<parentUid>/<childSessionId>.json
{ "v": 1, "parent": { "session": "…", "item": "t_…" }, "run": "<run id or null>",
  "done": 3, "total": 5, "phase": "armed", "head": "<40 hex or null>", "at": "<ISO UTC>" }
```

- `<agentDir>` is `PI_CODING_AGENT_DIR` when set, else `~/.pi/agent`. `<parentUid>` is the parent todo's uid (resolved from `<session8>#<id>` when the link names one; a parent todo without a uid gets no rollup). `run` is `PI_SUBAGENT_ID`.
- `done` and `total` count the child's completed and non-deleted todos. `phase` is the parent check's phase, and `head` its bound branch's head, as the child's own witnessed runs stand (Boss decision 7); a child with no todos writes `total: 0`. A child writes no file while the parent item cannot be read, or once it is completed or deleted. The schema's `$defs/rollup` is the exact shape.
- The parent's ledger removes the files of a todo's children that name its session when the todo moves to `completed` or `deleted`, or a `clear` removes it.
- A reader lists `rollup/<parentUid>/` and ignores a file whose `parent.session` is not its own session file. It never opens a child's session to draw a rollup. The files stay on the device.

**The parent's view.** The parent's `list` shows one line under a launched todo (`child: 3/5, shown`; `children: 3/5 shown, 0/0 armed` for several), and its panel the same after the task's row, read from the rollup directory and cached by its modification time. `get` on the todo expands it on demand: for each session file its launches recorded (`metadata.herdr.runs[].session` and `also`), the child's todos with their check phases, and its witnessed runs, passing and failing, with their heads.

**A child's witnessed runs count for the parent (Boss decision 7).** A child's ledger watches its runs for the open bound parent item as for a todo of its own, so a run of the parent's check commands on the parent's bound head is recorded in the child's session as a [`todo/witness`](#witnessed-runs-todowitness) entry naming the parent's binding, and a failing run of a `new` command as `todo/witness-fail`. When the parent completes the todo, or shows its check on `get`, the ledger reads those entries from the child session files of that todo, keeping only the entries whose `session` is that file's own session: they count as the parent's own runs. The read is bounded, so a large child journal does not hold up the call: a file is read again only from where the last read stopped (from the start when the bytes before that point changed), and only its header and ledger entries are parsed whole. The completion names the child session that ran them. A relayed claim, a child's `evidence` and a report never count.

- Which files: the ledger's launch hook appends, for each child session file it sees a `subagent` launch or resume acknowledge for a todo (and each file a run's end says the run went on in), a `todo/launch` entry on the launching session's branch: `{ v: 1, session, item, run, file, at }`, with `item` the todo's uid. No `todo` call writes one, as none writes a witness. Only those files count; the paths in `metadata.herdr.runs`, which a `todo` call may rewrite, are shown on `get` but prove nothing. A todo without a uid has no child proof.
- Which children: a file counts only when its newest snapshot's `parent` names this session's file and this todo (its uid, or `<session8>#<id>` of this session).
- Trust limit: the entries are read from files on this device. A process that writes a child's session file itself can put entries in it, as one that writes this session's own journal can before a reload; the ledger does not guard the device's files.

## 3. Namespaces

An extension that owns `metadata.<ns>` registers a validator by emitting `todo:namespace`:

```ts
const register = () =>
  pi.events.emit("todo:namespace", {
    v: 1,
    ns: "train",
    validate: (value, task, op) =>
      op === "update" && task.status === "completed" && (value as { step?: string } | undefined)?.step !== "merged"
        ? "complete the task only after the merge step"
        : undefined,
  });

register();                          // the todo extension loaded first
pi.events.on("todo:ready", register); // the todo extension loads later
```

The extension emits `todo:ready` with `{ v: 1 }` when it loads, because `pi.events` delivers an event only to listeners subscribed at that moment and extensions load in no fixed order.
Registering on both covers either order.
A later registration of the same `ns` replaces the earlier one.
The extension ignores, with a console warning, a payload whose `v` is not 1, whose `ns` is empty, or whose `validate` is not a function.

Before a call commits, the extension runs `validate(value, task, op)` for each task the call creates, changes, or deletes, once for every registered namespace that the task carries in `metadata` after the change or that the call sets or removes:

- `value` is `task.metadata[ns]` after the change, or `undefined` when the call removes it (`metadata: { ns: null }`);
- `task` is a copy of the task as it would be committed;
- `op` is `"create"`, `"update"`, `"delete"`, or `"move"` for registrations that request move notifications.

Returning a non-empty string refuses the change; returning `undefined` accepts it.
A validator that throws refuses with `validator threw: <message>`.
On the first refusal the whole call is refused: nothing commits, no entry is written, no event fires, and the tool returns an error result (`isError: true`) whose text is:

```text
Error: metadata.<ns> refused #<id>: <reason>
```

`clear`, `list`, and `get` run no validators.
Namespaces nobody registered pass unchecked.

### Wait marks (`metadata.waitsOn`, `metadata.until`)

Since 0.8.0 the `todo` tool's `waitsOn` and `until` fields write these two top-level metadata keys; earlier releases already read them, and an agent may still set them through `metadata`.

| Key | Type | Meaning |
| --- | --- | --- |
| `waitsOn` | non-empty string | What the task waits on: a person, CI, a train to end. |
| `until` | ISO 8601 date or date-time | When the task waits until: `YYYY-MM-DD`, optionally `THH:MM`, seconds, fraction, and `Z` or an offset, on a real calendar day. Another form marks no wait. |

A task waits while its `status` is `pending` or `in_progress` and either `waitsOn` is a non-blank string or `until` is a time after now.
A reader that judges open work, such as a close or stale reminder, treats a waiting task as held up rather than forgotten.
An `update` to `completed` or `deleted`, and `delete`, remove both keys; a namespace validator registered for a key the task had sees the removal. A validator for a wait key follows the general rule in [Namespaces](#3-namespaces): it runs when the task carries the key after the change, or when the call sets the key or removes one the task had; ending the wait of a task that never had a key does not run that key's validator.

`metadata.waitsOn` stays a single non-empty string and the snapshot version stays 1.
To wait on a monitor or loop, use exactly one `monitor:<uuid>` or `loop:<uuid>`, for example `monitor:254e8f04-84f2-4af2-b1f7-3b256156cc64`.
Use the stable lowercase UUIDv4, including hyphens, not a session-local number.
On `create` (including batch items) and `update`, the ledger rejects a malformed reserved token or one combined with text or other links.
It checks the value the call sets, including `metadata.waitsOn` when the top-level field is absent.
Replay, import, moves and unrelated edits preserve existing marks without revalidating them.
The ledger checks syntax only: the monitor extension uses `todo:waits` and `todo:changed` to handle delivery.

If the first whitespace-separated token starts with one of the following kinds and a colon, pi-straw-boss (sb) reads the string as a list of links:

```text
car:<sha>  train:<code>  ticket:<id>  release:<app>/<env>@<v>  todo:<uid>  todo:<s8>#<id>  item:<p_id>  wait:<12 hex>
```

Separate links with whitespace; every token must be a link, and every link must be satisfied.
A car reference takes 7–40 hex digits, in either case.
For a todo, use its stable uid (`todo:t_k7wrx2jzfq`) or the first eight lowercase hex digits of its session id and its positive local id (`todo:abcd1234#7`).
For example, `car:817d7ebf1 todo:abcd1234#7` waits for both the car and task 7 in the session whose id starts with `abcd1234`.
Only sb validates these links and decides when they are satisfied.
On `create` or `update`, sb refuses a malformed link list only when the caller explicitly sets `waitsOn`.

Other text, such as `check CI at 09:00`, requires manual follow-up, even if a later word looks like an sb link.
The tool flags that text in its results and never infers a monitor, schedule or deadline from it.

### Optional Herdr launch identity (`metadata.herdr`)

When `pi-herdr-agents` acknowledges a `subagent` launch with `details.status: "started"` and echoes the call's `item`, the ledger looks up that task in the **calling session**.
`item` can be a stable task uid or `<session8>#<id>`, where `session8` is the first eight hex digits of the calling session id.
A numeric reference identifies the task present at dispatch: ordinary updates keep that identity even on a legacy task without a uid, while clearing or replaying the list invalidates a pending legacy binding.
Missing, unknown, foreign-session, or tombstoned items and failed or uncertain launches leave the list unchanged.

A match issues a normal guarded `update`: `owner` becomes the full `details.name`, and `metadata.herdr` records the launch:

```json
{ "name": "api-worker", "id": "0accb6d1-4380-4d51-a6d7-81dd0408d82f", "pane": "w1:p4" }
```

`name` is verbatim; `id` is the child **run id** (`details.id`), not the parent's session id or a path-derived id.
`pane` is the acknowledged `details.worktree.paneId` and is absent for ordinary launches.
The top-level fields always describe the latest assignment. An old pane id does not carry forward. For example, after a reviewer joins a worker on the same task, `owner` and `metadata.herdr.id` identify the reviewer.

New writers also store `metadata.herdr.runs`: up to six `{ name, id, pane?, session?, agent?, also? }` records, unique by run id, newest last. `session` is the launch acknowledgement's `sessionFile`. `also` lists the session files the run ended on besides its own ([Run spend](#run-spend-metadataherdrspend)); a resume of any of them binds as one of `session` does. Once the list exceeds six, `metadata.herdr.older` counts the discarded records. An earlier v1 record without `runs` counts as one binding. A reader that finds a repeated run id (in imported or hand-edited metadata) keeps that id's last record in its last position, then applies the cap of six, so the next write is unique again. The snapshot version remains 1.

A successful `subagent_resume` appends its new run id when its acknowledged `sessionPath` matches a retained session path on exactly one non-deleted task in the calling session. An unknown or ambiguous path binds nothing.
Other metadata stays intact; a refusal leaves the launch successful but adds the reason to its response.
Manual `owner` updates (including `self`) are still allowed; the optional `herdr` record describes the last bound launch, not proof of a live pane or of the current owner's identity.

Use `metadata.herdr.id` as the stable key when resolving or messaging the worker.
Use a name with `/boss send` only when it matches the name Straw Boss shows; on an unlabeled pane it may derive `api-worker` from the launch script for `API worker`.
For names longer than 24 UTF-16 units, Straw Boss displays just the first 23 units plus `…` in the `sb_name` pane token.
Resolve the live pane at read time rather than targeting that cosmetic label or a saved pane id.
This namespace needs no new status, schema field, or contract version.

### Run spend (`metadata.herdr.spend`)

Since 0.10.0, when a bound run ends, the ledger records what it spent on its task.
A run's end arrives two ways:

- the host's event `subagent:run-end` on `pi.events`, `{ v: 1, id, kind, name?, item?, sessionFile?, elapsed?, attempts? }`: `id` is the run id the launch acknowledged (`details.id`), `kind` is `"result"` or `"ping"`, `elapsed` the run's wall time in seconds, and `attempts` every spawned attempt of the run in order, `{ model?, sessionFile?, elapsed }`, a fallback's failed ones included. Only `v`, `id`, and `kind` are required: a run that failed before it wrote a session file ends without `sessionFile` and counts its time, and the ledger never reads `name` or an attempt's `model`. The host sends it as it delivers the end, so an end still counts when its message never reaches the model (a steer cleared before the turn);
- the custom message in the calling session: `subagent_result` when the run finished or `subagent_ping` when it stopped to ask. Its `details` carry the same `id`, `item`, `sessionFile`, `elapsed`, and `attempts` when the host supplies them (Maestro since `sb-host-a5a9c43`).

The ledger finds the task as the launch bound it: the non-deleted task whose `metadata.herdr.runs` hold the run id, else one of the end's session files, else, by `item`, the task with that uid.
A bare `<session8>#<id>` is never looked up by its number at the end: after `clear` or a branch switch the number names another task, and the launch's binding is what proves the identity.
No match, several matches, or a deleted task leave the list unchanged.

It reads each session file the end names (each attempt's, else `sessionFile`) and sums the `usage` of every assistant turn in it (every branch: all of it was spent), except the turns a fork copied from the launcher: a turn older than the file's `session` header, or one whose entry id the calling session holds.
Then it writes `metadata.herdr.spend` as an `update` of that task, keeping every other `metadata` key:

```json
{
  "input": 1500, "output": 300, "cacheRead": 3000, "cacheWrite": 0, "tokens": 4800, "cost": 0.75,
  "ms": 125000, "runs": 1, "models": ["anthropic/claude-opus-5-5"], "ended": [{ "id": "0accb6d1-4380-4d51-a6d7-81dd0408d82f", "by": "event", "proc": "5f0c…" }],
  "sessions": [{ "session": "/path/child.jsonl", "input": 1500, "output": 300, "cacheRead": 3000, "cacheWrite": 0, "tokens": 4800, "cost": 0.75, "models": ["anthropic/claude-opus-5-5"] }]
}
```

The top-level figures are the task's totals over all its runs: `tokens` is pi's `totalTokens`, `cost` its `cost.total` in US dollars, `ms` the sum of the ends' wall time (an end with `attempts` adds its attempts' `elapsed`, else its own), `runs` the number of ended runs (results and pings), and `models` the `provider/model` ids seen, first seen first, at most eight.
`ended` holds a proof for each run counted by one half of its end (`by`: `"event"` or `"message"`) while the other half may still come, so the event and the message of one run count once however many other runs end in between. Both halves belong to the pi process that sent them (`proc`): the host emits the event as it sends the message, and a queued message is lost with its process. A proof leaves at the task's next write once its other half came, or when it was left by another process; a message cleared before the model read it leaves its proof until its process ends.
When an end tied to its launch by its run id names a final session file other than the launch's (a fallback's last attempt), the ledger adds that file to the bound run's `also` in `metadata.herdr.runs` (at most four), so a `subagent_resume` of it binds to the same task and its spend is counted there.
A resume continues the same session file, so the ledger replaces that session's figures with the file's new total instead of adding them again; `sessions` keeps up to twelve, newest last, and an older one stays in the totals but is no longer told apart.
A file that cannot be read adds the run and its time, not tokens.
A later launch keeps `spend` when it rebinds `metadata.herdr`.

The write is synchronous: in one tick it replays the branch pi is on, reads the files and appends the checkpoint or delta.
The in-memory list can still belong to the previous branch until `session_tree` runs.
No branch switch, replay, or shutdown can come between the read and the append, so the write lands on the branch pi is on, with that branch's tasks: a branch that does not hold the bound task records nothing.
A `todo` call of the session that is running or queued holds the list while its guards run; the write then waits its turn in the session's queue and does the same there, and one queued before `session_shutdown` is dropped.
Namespace validators judge the write as any `update`; change guards (see [Change guards](#4-change-guards)) are not asked: they are awaited, and the write records a run that already happened (the boss's decision, 2026-11-28: 「不經過關卡」). A guard such as Straw Boss's train guard therefore never sees or refuses a spend write, which changes only `metadata.herdr`. A validator's refusal leaves the list unchanged and appends `Todo spend: <reason>` to the message.
The figures are an estimate from what pi wrote in the child's transcript, bookkeeping rather than a bill. `get` shows them on a `spend:` line.

### Branch binding (`metadata.boundBranch`)

For a todo bound to a git branch, the ledger compares the head of that branch with the commit on which it [witnessed](#witnessed-runs-todowitness) the todo's [check](#task-check).
The ledger owns this namespace:

```json
{ "repo": "/Users/me/projects/app/.git", "ref": "feat/parser", "worktree": "/Users/me/.herdr/worktrees/app/feat-parser", "start": "5f0c2a9e41b7d3c8a6e2f1b0c9d8e7f6a5b4c3d2" }
```

| Key | Type | Meaning |
| --- | --- | --- |
| `repo` | absolute path | Where git reads the branch: the repository's git directory, or any checkout of it. |
| `ref` | branch name | The branch, as `git branch` names it. |
| `base` | branch name, optional | The branch it merges into. If absent, read the repository's [`pi-todo-ledger.base`](docs/configuration.md#repository-integration-branch); if unset, try `origin/HEAD` as last fetched, then `main`, then `master`. The base may not be the branch itself or one of its remote-tracking refs. |
| `worktree` | absolute path, optional | The worktree the child was launched in; a launch records it. The check does not use it; the [cleanup lines](#branch-state-and-cleanup) do. |
| `start` | full commit sha, optional | The branch's head when a launch bound it. Commits after it are the branch's own work. Only a launch records it. |

The binding is set two ways:

- A `subagent` launch with an `item` (see [`metadata.herdr`](#optional-herdr-launch-identity-metadataherdr)) whose `cwd`, or acknowledged `details.worktree.path`, lies in a linked git worktree on a named branch binds the todo to that branch.
  It sets `repo` to the repository's shared git directory, so the branch stays readable after the worktree is removed, and `start` to the branch's head.
  If the repository names an integration branch, the launch records its full remote-tracking ref as `base` (for example, `refs/remotes/origin/develop`).
  A launch without a `cwd`, into the launching session's own checkout, into a main checkout, or onto a detached head binds nothing and keeps the binding the todo has.
  A later launch onto the branch the todo is already bound to keeps the binding and its `start`.
  A later launch onto another branch replaces it, with that branch and a new `start`, only when the todo has no binding, its branch no longer exists, or the branch is merged with a tested commit of its own work (rule 2 below).
  Otherwise the binding stays and the launch's result names the branch it stays bound to. A resume keeps it.
  If git does not answer while the launch is read (a timeout, a signal), the owner is still bound and the launch's result carries a warning that the todo is not bound to a branch.
- An agent may set it through `metadata` on `create` or `update`, for example when it created the worktree itself. A binding made by hand has no `start`: an agent cannot set one.

While the todo is open, a `todo` call cannot remove the binding or change its `ref`, `base` or `start`; only a launch can rebind. Nor can it change the check's commands, except by the one re-anchor [locking](#task-check) allows, or a legacy anchor's command parts (see [Witnessed runs](#witnessed-runs-todowitness)).
`repo` may change, while the branch stays the same, only when the bound repository cannot be read (a clone that moved), and `worktree` may change.
Deleting the todo, with `delete` or an `update` to `deleted`, stays allowed.

An `update` that moves a bound todo to `completed` reads the branch, after the namespace validators and before the change guards. It judges the check as it stood before the call; the completing call may record a verdict, but cannot change the commands or verdicts it is judged on.

- A todo whose check has only verdicts completes once each verdict is recorded as passing. No run is asked of it and no git is read.
- A todo with a [runner check](#runner-checks) completes on its runner's `passed` outcome on the head with its verdicts recorded, or by rules 2 and 3 below with the commit the outcome names as the tested commit.
- A todo with no check (and no anchor) completes only while its branch has no commits of its own since the binding's `start`: its head is the start or an ancestor of it. The result says it completed without a check. A binding made by hand has no `start`, so its todo needs a check.
- A todo whose check has commands commits only if one of these holds:

1. The branch still exists and the ledger has a passing record for each verdict.
   Each command passed on the current head or has [project impact proof](#project-impact-proof-todoimpact) for an earlier pass.
   For a `new` command, the ledger must also have seen it fail first (see [Task check](#task-check)).
   The command may have run in this session, in [a child launched on this todo](#nested-ledger) or in a [verified predecessor](#rotation-entries-and-proof).
   A witness for this binding (`repo`, `ref`, full head sha) needs no hand-written evidence.
   An explicit passing entry can also identify a witnessed run on the same commit, as below.
2. The branch exists, the base holds its head (`git merge-base --is-ancestor`), and the base holds a tested commit of the branch's own work, defined below.
3. The branch no longer exists (deleted after a merge), and the base holds a tested commit of the branch's own work.

A tested commit of the branch's own work is a commit that a witnessed passing evidence entry names, that the repository knows, and that descends from the binding's `start` without being it.
The `start` must resolve in `repo`, and in rule 2 it must also be an ancestor of the head.
A binding made by hand, without a `start`, completes only by the first rule. A merged branch never completes without evidence: a branch with no commits of its own, fast-forwarded to a newer base, has none to show.
Evidence shas the repository does not know are skipped; when `git merge-base --is-ancestor` gives any answer other than yes or no, such as 128 for an unknown commit, the call is refused as a read error.
Otherwise the call is refused and nothing changes. The refusal names the todo, the branch, its head sha and the evidence shas seen, or why the evidence on the head was not witnessed, and says to run the anchor on the head in this session:

```text
Error: #3 "Port the parser" is bound to branch feat/parser in /Users/me/projects/app/.git, whose head is c986d17a7fc4eac254bba796e7ddf6d2025b50b7. Its passing evidence names other commits: e780e97ac. The branch is not merged into main. Run the anchor (`npm test -- parser`) yourself in this session on the head c986d17a7fc4eac254bba796e7ddf6d2025b50b7; relayed results do not count. Run it on a clean checkout of the head; no matching hand-written evidence is needed. A failed or piped check does not count; a check longer than a bash call may take goes under MonitorCreate in this session, whose exit-0 finish counts the same.
```

A squash or rebase merge leaves the branch's own commits out of the base, so a branch merged that way and then deleted meets none of the rules.
Its refusal tells the agent to restore the branch at its last head (the merged commit), with `git -C '<repo>' branch <ref> <last head>`, and to run the anchor on that commit in the session if it is not the last witnessed one; after that the first rule completes the todo.

A repository that cannot be read (its path is gone or is no git repository), a git command that gives no answer (`could not read … (timeout after 5000 ms)`, or killed by a signal), and a missing branch that meets no rule each refuse with that reason; none completes silently.
Only git's own "no such ref" (exit 1 with nothing on stderr) counts as a missing branch.
There is no force flag.
A todo without a binding, an update that does not complete, and a todo already completed are not checked.
Each git command may take up to five seconds; the check runs inside the session's call queue.

The check runs nothing: it compares recorded shas with the branch and with the session's witnessed runs.

### Branch state and cleanup

Added to version 1 (Boss decision 5). `get` shows a bound todo's branch, `list` that of each todo it lists, and pi-straw-boss's wrap lists what can be cleaned up.

| State | When |
| --- | --- |
| `deleted` | The branch no longer exists. |
| `merged` | The base (as [above](#branch-binding-metadataboundbranch): `base`, the repository's setting, then `origin/HEAD`, `main`, `master`) holds its head. |
| `pushed` | Not merged, and its upstream, else `origin/<ref>`, holds its head. |
| `unpushed` | Otherwise. |

`list` shows a line under each todo it lists, `branch: feat/parser pushed @ 5f0c2a9` (`merged into main @ …`, `deleted`, or why git could not tell), and `get` the same line with the todo's cleanup lines.
The state is read when one of those calls, or sb's wrap, asks for it, never when the panel draws; a read serves `list` and `get` for 60 seconds. Each git command keeps the five-second limit, and one that gives no answer leaves the line saying so.

**Cleanup lines.** For a completed todo whose branch has merged, the ledger gives neither line if any open todo in any session held by this process records the same repo and ref.
Otherwise it gives these lines in order, omitting the first if any open todo records the same worktree path or if git cannot confirm that the worktree is still on the recorded branch:

```sh
git -C '<repo>' worktree remove '<worktree>'
git -C '<repo>' branch -d '<ref>'
```

No force form: git itself refuses a worktree with changes or a branch it does not see merged. An unmerged branch, an open todo, and a deleted or unreadable branch get no line; they are listed, never removed.

**Event `todo:branches` (a reply slot).** sb's wrap asks for every bound todo of a session:

```ts
const req: { v: 1; session?: string; fresh?: boolean; out?: Promise<{ branches: BranchEntry[] }> } = { v: 1, session };
pi.events.emit("todo:branches", req); // the ledger's handler sets req.out synchronously
const { branches } = await req.out;

interface BranchEntry {
  session: string; id: number; uid?: string; subject: string; status: "pending" | "in_progress" | "completed";
  repo: string; ref: string; worktree?: string; base?: string;
  state?: "unpushed" | "pushed" | "merged" | "deleted"; head: string | null; error?: string;
  cleanup: string[]; // the field sb reads: the exact lines above, empty unless this todo's branch may be cleaned up
}
```

- `session` is a session id of this process; without it, every list the process holds. Deleted todos are left out.
- `fresh: true` reads git again instead of serving a cached read; the read refreshes the cache `list` and `get` use.
- `state` is absent, and `error` says why, when the repository or a git command could not be read.
- `out` left `undefined` means no ledger answered (none loaded, or `v` is another version). sb runs no line itself: it lists them for the main to run.

**Event `todo:phase` (a reply slot).** Added to version 1. A close guard asks whether todos would complete now, instead of deriving it from the snapshot:

```ts
const req: { v: 1; session: string; items: string[]; fresh?: boolean; renderCwd?: string; out?: Promise<{ items: Record<string, PhaseReport> }> } = { v: 1, session, items };
pi.events.emit("todo:phase", req); // the ledger's handler sets req.out synchronously
const { items } = await req.out;

interface PhaseReport {
  phase: "none" | "draft" | "locked" | "armed" | "shown";
  bound: boolean;        // metadata.boundBranch is set
  head?: string;         // the bound branch's head, when it could be read
  completable: boolean;  // update { id, status: "completed" } would be accepted now
  missing: {             // what blocks completion; all empty when completable
    commands: string[];  // commands without a pass or valid reuse on the bound head
    red: string[];       // `new` commands without their witnessed failing run
    verdicts: { index: number; kind: string; text: string }[]; // not recorded as passing; index into check.verdicts
    runner?: string;     // the runner whose passed outcome on the head is missing
  };
  reason?: string;       // the completion's refusal, verbatim, when not completable
  rendered?: string;     // fresh check instructions for a matching child checkout
}
```

- `session` is a session id of this process, and `items` the uids of its todos to report. A uid the list does not hold is left out of `items`; a session the process does not hold gives `{ items: {} }`. Deleted todos are reported, not completable.
- `completable` is the answer of the function that judges a real completion: the reducer's transition rules, the namespace validators and the head-evidence rule, on the same [witnessed runs](#witnessed-runs-todowitness) and [impact proofs](#project-impact-proof-todoimpact).
  It covers verdicts, `new` commands, runner outcomes, the merged-branch rules, the void rule, and a session whose writes are blocked after a failed journal recovery or during rotation.
  A todo without a check is reported with `phase: "none"` and completable as that rule says.
  Change guards (`todo:guard`) are not asked, so a guard may ask from inside its own check; the ledger takes no session lock for the query.
- `missing` comes from the same judgement: what the rule that refused the completion found lacking, and nothing when the todo is completable. A refused bound check lists its commands without a pass or valid reuse on the head, its `new` commands not seen failing, and its verdicts not recorded as passing; a runner check lists `runner` while its runner's passed outcome on the head is missing, and its unrecorded verdicts. A refusal for any other reason (no check on a branch with commits of its own, a repository that cannot be read, the void rule, a blocked session) leaves `missing` empty and says why in `reason`. `phase` is the check's phase, as `get` shows it. `missing.commands` and `missing.red` are byte for byte the stored entries of `check.commands` (for a legacy anchor, its code spans as written), without normalizing, rendering or a `cd` prefix, so a caller can quote them.
- Git reads are cached for 60 seconds, as the branch state `list` and `get` show; `fresh: true` reads git again and refreshes the cache. A cached answer may lag a commit made within that minute, so a caller about to close or complete a todo on the answer passes `fresh: true`. A git read that fails, or any other error while judging a todo, gives `completable: false` with `reason`; the promise never rejects.
- `out` left `undefined` means no ledger answered (none loaded, `v` is another version), or the request was malformed: no `session` string, or `items` not an array of strings. A handler leaves an `out` already set alone.

**Dispatch.** A launcher can ask for the current instructions by passing `fresh: true` and `renderCwd`, the absolute path of the child's checkout.
The ledger returns `rendered` only for an open, bound command check when it can confirm the checkout, repository, named branch, head and clean working tree.
It uses the same check facts as `get`, including the [direct children's witnesses](#nested-ledger).
Skip commands marked `green on head` or `reused from` only while that checkout stays clean and on that commit.
A missing red run or verdict still needs attention.

The extra fields are optional in v1.
A cached query, an invalid directory, an uncertain result, a runner check or an older ledger can leave `rendered` absent.
Keep the original `todo:check` instructions in that case; empty `missing` lists alone never show that a command passed.
The synchronous `todo:check` probe and its refusals still apply.

### Verification attempts (`todo/attempt`)

The ledger counts one attempt per `(session, toolCallId)` when a `bash` or `MonitorCreate` call matches all its steps to one open bound check, including a parent check.
A retry has a new call id.
A diagnostic hint, a quoted command and a monitor started outside the session do not count.
A monitor start identifies the call; only its finish can show the result.

A `todo/witness` or `todo/witness-fail` entry already records the attempt.
For a call without either witness, the ledger writes one custom `todo/attempt` entry instead:

```json
{ "type": "custom", "customType": "todo/attempt", "data": { "v": 1, "session": "s", "toolCallId": "c", "tool": "MonitorCreate", "monitorId": "41", "at": "2026-12-16T05:12:09.411Z", "outcome": "failed", "exitCode": 2 } }
```

`failed` carries a positive exit code; `cancelled` records a stopped monitor; `unverified` records exit zero without proof, for example after `HEAD` moved.
`unknown` means the ledger could not establish the result or attribute it to a call, including an interrupted call or an ambiguous monitor start.
`monitorId` is present only when the ledger identified the monitor.
A hard crash before the journal write can leave no record; absence does not establish a result.
None of these entries can satisfy a check, show a red run, change spend or lock a re-anchor.

`verificationAttemptsOn(ctx)` in `src/ledger/witness.ts` reads the session's current branch, counting each call once across the three entry types.
A successor that records a monitor result counts it under the original `(session, toolCallId)` only after verifying the transfer, start and terminal.
It reports `proof: "green"` for a passing witness and `proof: "red"` for a failing witness, without copying commands or output.
To see which attempts a task uses, pass its `completionProof` runs, failures and impact facts to `checkFacts`.
Each `green` or `red` slot is `false` or a reference `{ session, toolCallId }` to the witness that covers that command.
Two commands, two tasks or a parent and child can refer to the same attempt without adding an execution.
Older journals supply only the facts they recorded.

### Project impact proof (`todo/impact`)

A direct passing run on S can cover one command on H under completion rule 1 only when the project proves that this command is eligible and none of its inputs changed.
Equal trees alone do not show this: `git log -1` reads the commit itself.
The ledger never invokes the analyzer or infers independence from file names.

The project declares its analyzer in `.pi/ledger-impact.json` at the common ancestor T of the launch and the project's base branch (at most 16 KiB):

```json
{ "v": 1, "command": "node tools/impact.mjs", "self": ["tools/", "package.json", "package-lock.json"] }
```

Use a literal `./script`, an interpreter (`node`, `bun`, `python`, `python3`, `bash` or `sh`) and one script path, or a package script (`npm`, `pnpm` or `bun` followed by `run` and the script name).
`self` must cover all code and configuration that determines the answer, including manifests, lockfiles and transitive dependencies.
The ledger checks that the script file or root package manifest is among these tracked inputs and rejects symlinks.
The project must account for any other inputs the analyzer loads.
Use repository-relative paths, with a trailing slash for a directory.
The declaration itself always counts.
Neither the feature branch nor task metadata can nominate a new analyzer.
The ledger checks the declaration and its dependencies against both S and T, using Git objects without grafts or replacements.
It requires a `todo/launch` receipt with the original `binding` (the launch hook adds this field when it binds a branch), not just a snapshot with a `start`.
A launch that predates these receipts still supports direct checks but cannot authorize reuse.
Both the original check and its analysis must run at the root of that clean worktree, either directly or after an unquoted absolute `cd` without `..` components.
Before and after each run the ledger checks for hidden index changes and history overlays.
Only a passing witness with these extra checks and a confirmed command gets `impactSource: true`.
A legacy witness without this mark still counts directly but cannot seed reuse.
T must be at or before the launch, S at or after it, and H a strict descendant of S. Merges of the project's base may lie between them: the analyzer judges the whole difference from S to H, so what the merge brought in counts as part of the change. A merge of any other branch ends the reuse; what the base already holds counts as the base.
The analyzer must compare the trees of S and H (`git diff-tree -r S H`), never a list of commits: a merge commit can hold content that `git log` does not show.
When the base changed the declaration or a `self` file and the branch merged it, reuse ends, also when the merge kept the old files. One limit remains: if the branch had changed the analyzer before its launch, and the base later took those commits but dropped that change, the branch's analyzer still counts.

After reviewing the project command, run it explicitly with `bash` or `MonitorCreate`:

```sh
node tools/impact.mjs --base 0123456789abcdef0123456789abcdef01234567 --part 'node --test tests/a.test.js' --part 'node --test tests/b.test.js'
```

Use one single-quoted `--part` per exact command of the same open check.
Only literal command words qualify for reuse: letters, digits, `_`, `.`, `/`, `@`, `:`, `+`, `-` and, in arguments, `=`.
Run quoted commands and direct `git`, `cd` or `sb` commands again instead.
The project's analyzer must return zero only for commands it positively identifies as reusable and proves unaffected over the entire range.
It must reject unknown inputs, commit-sensitive checks, independent checks and mandatory final gates, including on identical trees.
A nonzero exit clears none of the listed commands: ask again for a smaller set or run the checks.
A missing declaration, a changed dependency, an uncertain Git read or a checkout that changes during analysis supplies no proof.

On success the ledger writes a custom `todo/impact` entry with the run's `v`, `session`, `toolCallId`, optional `monitorId`, `at`, `command`, `checkout`, `heads`, source `base`, `parts` and `declared: { at, command }` (T and the analyzer).
`item` and `start` tie the entry to the task and the launch that established its binding.
Either run may come from this session, a [verified predecessor](#rotation-entries-and-proof) or a [child launched on this item](#nested-ledger) by either session.
A successor checks the original launch receipt, the task definition and the journals for both runs, including later failures.
The original check must match exactly, not just by prefix, and a later failed or uncertain check prevents reuse.
A `todo/attempt` without a witness now includes `invalidates`, the SHA-256 digests of the matched command parts, not the command or its output.
An older unscoped attempt rules out every earlier source.
An unsuccessful analysis writes `todo/impact-stop` with the same digests for the requested parts: this invalidates earlier analyses, not the original runs, so the caller can ask again for a smaller set.
The ledger keeps the original execution reference in `green` and identifies the source commit and analyzer run separately in `reused`.
The check display and completion name the source and reason.
There is no second hop: neither a proof for a different head nor a carried pass can prove the next head.
No task field, `evidence` entry or notification supplies this proof.
The analyzer never supplies a failing run, a verdict, a runner outcome or a tested commit for the merge rules.

### Witnessed runs (`todo/witness`)

The ledger records proof separately from append-only `evidence`. A worker's report on the same commit cannot substitute for a run in this session or invalidate one.
The ledger watches two kinds of run while any todo of the session is open (`pending` or `in_progress`) and bound:

- a call of pi's `bash` tool, including nested calls a tool makes through `ctx.executeTool`;
- a `MonitorCreate` call of pi-todo-monitor or pi-loop-monitor, for a check longer than a bash call may run.

#### Which runs are recorded

Before the run, in its `tool_call` handler, the ledger reads the checkout the command runs in. For `bash` that is the session's directory (`ctx.cwd`), for a monitor the pi process's directory (where its shell starts), or in either case the directory of one leading `cd <dir> &&` (relative to it, `~` for home).
Before reading git, the ledger looks for an open bound todo whose anchor covers every step of the run (see [Matching evidence to runs](#matching-evidence-to-runs)).
For example, `npm test && npm run check` must match one todo's anchor; a step from each of two different todos is not enough.
It reads the checkout's `HEAD` and shared git directory, then matches those todos' bindings in parallel: a binding matches when it is the same repository (the same shared git directory, read once per `repo` path) and its branch head is that `HEAD`.
Only for a match does it run `git status --porcelain --untracked-files=normal`, which must print nothing: no uncommitted change and no untracked file (an untracked file may be a new module the head lacks); ignored files do not count.

A `bash` run is recorded when the call ends with exit 0 (no error result, `exit_code` 0).
A monitor passes when its `monitor:finished` event on `pi.events` reports status `completed` and exit code 0.
`monitor:started` names no tool call, so the ledger ties a monitor to the one `MonitorCreate` call of the session pending on the same command; when two calls are pending on the same command, neither monitor is recorded.
A `bash` call is tied to its result by its tool call id.

**sb's wrapper forms.** pi-straw-boss's heavy-slot guard rewrites a heavy command in place, on the call's input object, in its own `tool_call` handler; the tool then runs the rewritten command. The ledger's handler must run before sb's (pi runs them in load order) so it reads the command the agent wrote, which it matches and records (`command` in the entry is the agent's). It keeps the call's input:

- a `bash` call stays tied to its result by its tool call id;
- a monitor is tied to its `MonitorCreate` call when `monitor:started` names the command the agent wrote, or names that call's input as it ran and that text is exactly sb's `MonitorCreate` form around the command the agent wrote.

A command the ledger's handler first sees in one of these forms, written so by hand or wrapped by a handler that ran before the ledger's, is not witnessed, and its result says so: the text alone cannot show that sb wrote it or what runs inside it. Any text only near these forms is read as written. sb's tests pin both forms.

- `MonitorCreate`: `<q node> <q cli> heavy run --class <c> --tier <t> --session <q> --name <q> --label <q> [--bypass <b>] -- sh -c <q command>`, where `<c>`, `<t>` and `<b>` are words of letters, digits, `_`, `.` and `-`.
- `bash`: a first line `export SB_HEAVY_HELD=<digits> SB_HEAVY_ID=<lowercase hex>`, then zero or more lines `export <NAME>=<value>` (`<NAME>` upper-case letters, digits and `_`; `<value>` such a word, or `<q>`), each ended by a newline, then the command.

`<q …>` is POSIX single quoting: `'` and `'` around the text, each `'` in it written `'\''`. The wrapper's own `sb: ` lines on stderr are not read; only the exit code counts.
Either way, when the run ends, `HEAD` must still be that head, and `git status` may list only new untracked paths: output the run wrote itself, such as a coverage report, since the checkout had none when it started. Any other line, a changed, staged or deleted tracked file, refuses.
A stopped or failed monitor cannot record a pass.
The ledger then appends one custom entry to the session branch:

```json
{ "type": "custom", "customType": "todo/witness", "data": { "v": 1, "session": "<session id>", "toolCallId": "<bash or MonitorCreate call id>", "monitorId": "<for a monitor>", "command": "npm test -- parser", "at": "2026-12-01T05:12:09.411Z", "checkout": "/Users/me/.herdr/worktrees/app/feat-parser", "heads": [{ "repo": "/Users/me/projects/app/.git", "ref": "feat/parser", "sha": "c986d17a7fc4eac254bba796e7ddf6d2025b50b7" }] } }
```

`heads` names each open binding whose branch head the checkout had, all with that one sha. Bindings of other branches and repositories are left out.

A failing run of a check's `new` command is recorded too, as the red run that must come before that command's green.
It is the same entry with `customType` `todo/witness-fail` and an `exitCode`; a reader that knows only `todo/witness` never takes it for a pass.
It must run that command alone (a plain run or a single pinned step; a failing batch cannot say which step failed), under the same clean-checkout rules, and end with a numeric non-zero exit: a `bash` result with `exit_code` above 0, or a monitor that finished with status `error` and an `exitCode` above 0. A run killed by a signal or a timeout has no exit code and supplies no witness.
Its checkout may hold any commit of the bound repository, such as a detached worktree at the red-test commit; `heads` then names each open binding whose `new` command it ran, with the checkout's sha. Whether that commit counts is judged at completion (see [Task check](#task-check)).
A failing run of any other command supplies no witness.
A run on a dirty checkout, one whose checkout changed or whose `HEAD` moved while it ran, and two monitors told apart by nothing are not witnessed; a `bash` result (or the `MonitorCreate` result, where the reason is known at the start) gets a `Todo witness:` line saying why. A git read that gives no answer is said the same way, once per session.
A clean detached worktree with the same shared git directory and the bound head qualifies. Check out that head in a separate call, so the ledger can read the target checkout before the check starts.
If a parsed run uses an anchor's command word but its steps or arguments do not match, the result explains why and suggests running setup separately.
For unsupported shell syntax, the ledger gives a hint once per anchor part per session when it recognizes that part at the start of a command segment.
A quoted search such as `grep -n "npm test" README.md` does not count as an attempted check. Neither hint records a witness or reads git.
A command outside the supported forms (below), a command over 8192 characters, a run in a checkout of no bound branch, and every call of a session with no open bound todo supply no witness; a session with no open bound todo reads no git.

#### Which run forms count

For a single check, after one leading `cd <dir> &&` and trailing redirections are set aside, what remains must be words only.

These count, under `bash` or `MonitorCreate` alike, for the anchor command `npm test`:

- `npm test`, and with extra arguments: `npm test -- parser`;
- one leading `cd`: `cd /path/to/worktree && npm test`;
- trailing redirections: `npm test > /tmp/log 2>&1`, `npm test >>log`, `npm test 2>/dev/null`, `npm test < in`.

A second accepted form runs declared package checks as a batch. For example, with `pnpm typecheck` and `pnpm test` as separate anchor parts:

```sh
cd ~/work/app && test "$(git rev-parse HEAD)" = c986d17a7fc4eac254bba796e7ddf6d2025b50b7 && pnpm typecheck && pnpm test
```

The `cd` and HEAD assertion are optional. The directory in this form must be an unquoted `/`, `~/`, `./` or `../` path with only letters, digits, `_`, `.`, `/`, `+`, `@` or `-` after the prefix.
The assertion takes a full lowercase commit sha, which must equal the head the ledger reads before the run.
Each check starts with `npm` or `pnpm`, takes literal arguments (letters, digits, `_`, `@`, `.`, `/`, `:`, `+`, `-`), and must match a part of the same anchor.
Only `&&` may separate these steps. Exit zero proves every check passed; on failure none counts. Without the assertion a single check uses the plain-run rules above.

These do not count:

- a pipe, even with `set -o pipefail`: `npm test 2>&1 | tail`, `npm test | tee log`;
- other chains or lists: `npm test; echo done`, `npm test || true`, `wrapper.sh && cd <dir> && npm test`, a background `&`, a newline;
- a wrapper or prefix the anchor does not have: `timeout 600 npm test`, `env CI=1 npm test`, `CI=1 npm test`, `time npm test`, `npx npm test` (they count only when the anchor is written that way, such as `` `CI=1 npm test` ``);
- any expansion other than the batch's exact HEAD assertion, including inside double quotes: `cd $WT && npm test`, `npm test "$(date)"`, a backtick;
- a comment, group, negation, subshell, function, alias or trap: `true # npm test`, `{ npm test; }`, `! npm test`, `(npm test)`, `npm() { :; }; npm test`;
- a help or version request: `npm test --help`, `-h`, `--version`;
- another command: `pnpm test`, `npm test-not-really`, `echo npm test`.

#### Matching evidence to runs

When a bound todo completes, it is judged against its check (or anchor) as it stood before the completing call.
The commands it reads are the check's `commands`, or a legacy anchor's command parts.
A bound legacy anchor with no command part reads as a verdict-only check: it completes when its verdict is recorded, never on a run. A launch that binds such a todo says so on its result, and how to name a command instead; one that binds a todo with no anchor or check says it completes without one only while its branch gains no commits.
A recorded run on the bound head counts directly for the anchor parts it ran. The caller need not copy its command or sha into `evidence`.
A passing evidence entry can identify a witnessed run for a merged commit or a binding moved to another clone. A pointer counts only when:

- the entry's `command`, with every run of whitespace made one space, is the run's command, or the run's plain command without its leading `cd` and redirections;
- a sha in the run's `heads` starts with the entry's `sha` (seven to 64 hex digits, case-insensitive), which is then the commit it tested; a head is matched by its sha alone, so a binding whose `repo` moved to another clone keeps its runs;
- each check in the run matches a part of the anchor: its words start with the part's words (a part's own leading `cd` and redirections set aside), and any words after them are extra arguments other than `--help`, `-h` and `--version`.

A commit is tested when witnessed checks cover every command part of the anchor on that same commit, whether separately or in a supported batch.
Extra arguments can narrow a check (`npm test -- --test-name-pattern=zzz` runs no test); the ledger accepts them, and they stay visible in the witness's `command` for whoever reads it.
A completing update's result lists the witnessed runs on the commit it accepted (`#3 completed on runs this session witnessed: "npm test" on c986d17a7fc4 in /Users/me/.herdr/worktrees/app/feat-parser.`), so a coordinator or reviewer sees the check used.

#### Anchor command parts

An anchor's command parts are its code spans that name a command: the span is a plain run, and after any `NAME=value` assignments it starts with a path (`./`, `../`, `/` or `~/`), or with a lower-case name (letters, digits, `_`, `+`, `-`) followed by at least one argument.
So `` `npm test` ``, `` `make check` ``, `` `./scripts/check.sh` `` and `` `CI=1 npm test` `` are parts. `` `feat/x` ``, `` `package.json` ``, `` `metadata.boundBranch` `` and one-word spans such as `` `main` ``, `` `src` `` or `` `true` `` are not, so they neither lock the anchor nor need a run. A span that holds several commands (`` `npm test && npm run check` ``) is no part either: write one command per code span.
Text outside code spans is never a command: `npm test passes` written without backticks has no part.
Nothing is looked up on `PATH`, so the same anchor reads the same on every machine.

The same rule reads each entry of a check's `commands` and `setup`, written without backticks.

The rest of this section is the legacy rule for an anchor set through the `anchor` parameter on a task without a check; a check's commands follow [locking](#task-check), which allows one recorded re-anchor.
While a bound todo is open, a `todo` call cannot change its anchor's command parts. Text around the same spans may change. An anchor with no part may gain parts once, so a todo bound with a prose anchor can still name its check; after that the parts stay. The update that does so says on its result that the anchor's command was set after binding.
A launch that binds a todo whose anchor has no part says on its result that it reads as a verdict-only check, so the launcher can record the verdict or set the command before the worker finishes.
That one edit is no weaker than the alternative: a todo that could not gain a command would be deleted and redone unbound, with no check at all. The anchor stays visible on the todo.

#### Sessions and persistence

A local witness names its session in `data.session`; a fork cannot count its parent's entries as its own.
The [nested ledger](#nested-ledger) and [rotation receipts](#rotation-entries-and-proof) let a launcher or successor check the original run without changing its author.
Only entries on the current branch count.
Replay and `/reload` read completed witnesses without running the commands again.

A monitor can finish in a successor only when `monitor:started` and `monitor:finished` both carry the same `waitId` (`monitor:<lowercase UUIDv4>`) and `monitorId`.
A display id alone works only in the runtime that started the monitor.
The following custom entries use `v: 1`:

- `todo/monitor-start` records the original `session`, `file`, `toolCallId`, `monitorId`, `waitId`, `command`, checkout `dir`, shared git directory `commonDir`, commit `head`, eligible branch `bindings`, possible failing-run bindings `reds` and matching task uids `items`.
  The entry also records `invalidates` and, when applicable, the source preflight (`sourceCandidate`) or analyzer certificate (`impact`).
- `todo/monitor-finish` records the same `session`, `toolCallId`, `monitorId` and `waitId`, the receiving session as `observer`, and `exit` (zero for success, a positive code for failure, `null` for a terminal that cannot count).
  A stopped monitor also sets `cancelled: true`.
  The ledger saves the first terminal before checking git and ignores duplicate deliveries.
- After checking the original checkout, the ledger appends `todo/witness` or `todo/witness-fail` with the original `session` and `toolCallId`, both monitor ids and the verifying `observer`.
  An analyzer can supply only `todo/impact`, never a check witness.
  When the run supplies no proof, `todo/attempt` or `todo/impact-stop` records the outcome and invalidates earlier results as above.
  A successor can finish an interrupted git check, but cannot count a run for a task added after launch.

The ledger owns `metadata.witnessed`: a `todo` call or import that sets it is refused (`metadata.witnessed refused #<id>: …`), and no `todo:namespace` registration replaces that validator.
Todos without a binding ignore all of this; their evidence stays as described in [Task](#task).

## 4. Change guards

A namespace validator judges one task's value.
An extension that must judge a call as a whole registers a guard instead: for example, one that refuses a task created without its namespace, compares a change with the list before it, or reads state outside the list.
It registers by emitting `todo:guard`, and registers again on `todo:ready` as in [Namespaces](#3-namespaces):

```ts
const register = () =>
  pi.events.emit("todo:guard", {
    v: 1,
    id: "train",
    check: async (change) =>
      change.op === "clear" && change.before.some((t) => t.status === "in_progress")
        ? "steps are in progress; complete or void them first"
        : undefined,
  });
```

A later registration of the same `id` replaces the earlier one; the extension ignores, with a console warning, a payload whose `v` is not 1, whose `id` is empty, or whose `check` is not a function.

The extension calls `check(change)` for every call that would change the list (the ledger's own [run spend](#run-spend-metadataherdrspend) record and the [hand-over events](#hand-a-todo-over-reply-slots) do not reach them): `create` (a single task or a `tasks[]` batch, with or without metadata), `import`, `move`, `update`, `delete`, and `clear`.
On import, namespace validators see each relevant task as a `create`.
Guard registration accepts an optional `imports: true` field within v1.
If any registered guard has not opted in, the tool returns `Error: guard <id> refused: guard does not accept imports` without calling the guards or committing the list.
On a snapshot copy each opted-in guard sees one `op: "create"` with `params.action: "import"`, the original `path` or `session`, an empty `before`, and the full imported list in `after`.
A [move import](#move-selected-tasks) through the tool or `todo:import` has `params.append: true` and can have a nonempty `before`.
A guard that accepts imports must judge the tasks in `change.after`, not `change.params`: the arguments do not contain the imported tasks.
A [flow append](#5-flow-templates) is an import too, with `params.flow` set: `before` holds the current list and `after` adds the appended tasks; a guard finds them as the tasks of `after` whose ids are not in `before`.
A valid `update` that changes nothing, such as setting `in_progress` on a task already in progress after `/reload`, reaches the guards too, flagged `noop: true`: it is how an agent restates a task's state, and a guard may track it.
`change` matches `$defs/change` in the schema and is a copy:

| Property | Meaning |
| --- | --- |
| `op` | `"create"`, `"update"`, `"delete"`, `"clear"`, or `"move"` for guards that opted into moves. |
| `params` | The call's arguments as the tool received them. |
| `before` | The whole list before the call, tombstones included. |
| `after` | The whole list as the call would commit it. |
| `sessionId` | The session that made the call. It does not say which branch of the session is current; a guard that needs the branch keeps its own map from session id to the latest context it saw (for example from `session_start` and `session_tree`). |
| `cwd` | That session's working directory. |
| `noop` | `true` on an `update` that changes nothing, where `before` equals `after`; absent otherwise. |

Guards run after the namespace validators and the [head-evidence check](#branch-binding-metadataboundbranch), and before anything commits, one at a time in registration order, and the extension awaits each.
`check` returns, or resolves to, a non-empty string to refuse, or `undefined` to accept.
The first refusal refuses the whole call as in [Namespaces](#3-namespaces): nothing commits, no entry is written, no event fires, and the tool returns an error result (`isError: true`):

| Outcome | Tool result text |
| --- | --- |
| `check` returns or resolves to a reason | `Error: guard <id> refused: <reason>` |
| `check` throws or rejects | `Error: guard <id> refused: guard threw: <message>` |
| `check` takes longer than 10 seconds | `Error: guard <id> timed out after 10000 ms` |

The time limit stops waiting on an asynchronous guard at 10 seconds.
It cannot interrupt a synchronous guard, which holds the event loop until it returns; the extension measures how long it took and refuses the call with the same timeout error if it ran past the limit.

An accepted `noop` update writes no entry and emits no event; a refused one returns the refusal like any other call.
Reads (`list`, `get`) and calls the tool rejects run no guard.
One session's `todo` calls run one at a time, so a guard never sees a `before` that another call of the same session is about to change.
A guard reads the list from `change.before` and `change.after` and never calls the `todo` tool for the session it is judging: such a call is refused at once with `Error: todo called from inside guard <id>`, and changes nothing.
The same holds along a chain of guards: when session A's guard calls `todo` for session B, and B's guard calls `todo` for A, the call for A is refused the same way, naming A's guard.
Calling `todo` for a session whose guard is not running further up the chain is allowed.
A call aborted (through the tool's abort signal) while it waits for an earlier call or while its guards run commits nothing and returns `Error: call aborted; nothing changed`, a `noop` update included.

## 5. Flow templates

Since 0.11.0 the `flow` tool expands a template, a YAML file that describes a fixed procedure, into todos appended to the session's list in one write.
The template describes only the shape of the procedure. Once expanded, the todos are the only record of its progress, and the file is not read again: editing a template changes the next expansion, never the todos already in a list.

### Where templates live

| Level | Files | Read when |
| --- | --- | --- |
| user | `<agent dir>/flows/*.yaml`, the agent dir being `PI_CODING_AGENT_DIR` or `~/.pi/agent` | always |
| project | `<repository>/.pi/flows/*.yaml`, the repository being the nearest directory from the session's cwd up that holds `.git` (else the cwd) | when `ctx.isProjectTrusted()` returns `true`; a host without that method gets no project templates |

The file `<name>.yaml` defines the flow `<name>`, and its `flow` field must say the same.
Links are followed, and one file reached through two links counts once.
A name that two files define is refused with both paths, never resolved by level.
A file that is no valid template, or whose `flow` differs from its file name, is listed with its errors and refuses only the name of its file; every other flow stays usable.

### Format

```yaml
flow: release-pin-install           # lowercase letters, digits, -
rev: 1                              # whole number from 1
summary: Release a pi package, pin it, install it when idle
auth: required                      # or none (the default)
key: "{{pkg}}@{{version}}"          # names one run of the flow
params:
  pkg:     { doc: package name, pattern: "^pi-[a-z0-9-]+$" }
  version: { pattern: "[0-9]+\\.[0-9]+\\.[0-9]+" }
  root:    { pattern: "[~A-Za-z0-9._/-]+", default: "~/projects/agent-root" }
steps:
  - id: release
    subject: Release {{pkg}} {{version}}
    do: Check tags and npm, bump the version, tag, wait for Publish.
    anchor: '`test "$(npm view {{pkg}} version)" = {{version}}`'
  - id: install
    after: [release]
    subject: Install when no train runs
    run: "{{root}}/scripts/install-when-idle.sh"
    monitor: true
    waits: no train in progress
    anchor: '`grep -qF "npm:{{pkg}}@{{version}}" ~/.pi/agent/settings.json`'
  - id: prod
    after: [install]
    subject: Deploy {{pkg}} to production
    approve: Deploy {{pkg}} {{version}} to production?
```

| Field | Meaning |
| --- | --- |
| `flow`, `rev`, `summary` | Required. The template's name, revision, and one line about it. |
| `auth` | `required`: the call must quote the user's words that authorize the run. `none` or absent: it may. |
| `key` | Required. Identifies one run of the flow; it may hold placeholders. |
| `params.<name>` | `doc` (optional), `pattern` (optional, default `[A-Za-z0-9._@/+-]+`), `default` (optional; a param without one is required). A value must match the whole pattern: the tool wraps it in `^(?:…)$`. A default must be a quoted string that matches it; YAML would read `0.10` as the number 0.1. |
| `steps[].id`, `after` | Required id (letters, digits, `_`, `-`), and the ids of the steps it follows. |
| `steps[].subject` | Required. The todo's subject. |
| `steps[].do` | How to do the step; the first line of the todo's `description`. |
| `steps[].setup`, `commands`, `verdicts` | The step's [check](#task-check): `setup` and `commands` are lists of commands, one per entry, as a check takes them; `verdicts` a list of `{ kind, text }`. A step that is not an `approve` step needs `commands` or `verdicts`. Keep side effects out of the commands, since a check is run again; put them in `run`. |
| `steps[].anchor` | The older form of the check, as a string. It works for this release only: an expansion that uses it says so on its result (`Flow warning: steps a, b use anchor:, …`). A step takes `anchor` or a check, not both. |
| `steps[].run`, `monitor` | A command to run, and `monitor: true` to run it under MonitorCreate; written into the `description`. |
| `steps[].waits` | What the step waits on once it runs; written into the `description`. The agent sets `waitsOn` when the wait starts, so a step not yet reached is not shown as held up. |
| `steps[].approve` | A question for the user. The subject gets the prefix `Needs approval: `, the anchor becomes `The user approves, quoted: <question>`, and the description asks the agent to stop until the user answers. An approve step takes no `anchor` and no check. |

`{{name}}` in `key`, `subject`, `do`, each entry of `setup` and `commands`, each verdict's `text`, `anchor`, `run`, `waits`, and `approve` is replaced by the param's value. Spaces inside the braces are allowed. Text such as `{{.State}}`, whose name does not start with a letter or `_`, is no placeholder and is left as written.
Any other field is unknown and refused.

### The `flow` tool

```ts
flow({ name?: string, params?: Record<string, string>, auth?: string, dryRun?: boolean })
```

Without `name`, it lists the templates in reach with their params, steps, and files, then the files that are no valid template; `params`, `auth`, or `dryRun` without `name` is refused.
With `name`, it checks everything below before it writes anything. Any problem refuses the whole call with an error result (`isError: true`, text `Error: <reason>`; a template's reason lists all its problems):

- the template: an unknown name, a name in two files, a `flow` that differs from the file name, an unknown field, a placeholder naming no declared param, a duplicate step id, an `after` naming no step, a cycle, a step without `commands`, `verdicts` or an anchor, a step with both, a malformed value;
- the call: an undeclared param, a required param left out, a value that does not match its pattern, a `key` that renders blank, `auth: required` without `auth`, a step's command that its params render into no single command (`npm test x && rm -rf y`);
- the list: an open (`pending` or `in_progress`) todo whose `metadata.flow` has the same `name` and `key`. Once those todos are completed or deleted, the same key can be expanded again.

With `dryRun: true` it returns the todos it would append, with the ids they would get, and writes nothing. Their uids are drawn again on the real write.

Otherwise it appends the steps after the existing tasks, in an order where each step follows the steps it names in `after`, else as written:

- ids run from the list's `nextId`, each `after` becomes `blockedBy` with those ids, and each todo gets a fresh uid;
- each todo is `pending` with its `subject`, its `check` (its `anchor` rendered from it) or its `anchor`, and a `description` made of `do`, the approval request, `run`, and `waits`;
- `metadata.flow` records where it came from (below).

The write is the guarded import write of the `todo` tool (§1, §3, §4), and the session's calls run one at a time as in §4.
Namespace validators see each appended task as a `create`, and the existing tasks are not judged again.
Guards see one `op: "create"` with `params` `{ action: "import", flow, rev, key, params, auth? }`, `params.params` holding every value with the defaults filled in; a guard that has not opted in to imports refuses it.
On success the ledger writes one checkpoint or delta and emits `todo:changed` once.

### `metadata.flow`

| Key | Type | Meaning |
| --- | --- | --- |
| `name` | non-empty string | The template's `flow`. |
| `rev` | integer ≥ 1 | Its `rev` when it was expanded. |
| `step` | non-empty string | The step's `id`. |
| `key` | non-empty string | The rendered `key` of the run. |
| `auth` | non-empty string, optional | The words the call quoted in `auth`. |

The ledger owns this namespace: it checks the shape on every create, update, and delete that carries the key, refuses any other property, and ignores a `todo:namespace` registration of `flow`.
`metadata: { flow: null }` removes it, and the todo then no longer counts toward its run's key.
It records provenance, not progress: the todo's `status`, `evidence`, and wait marks say how the run is going.

## Coexistence

This package registers the tool name `todo`, as rpiv-todo does, and since 0.11.0 the tool name `flow`.
Install one of the two: with both installed, the tool names clash.
