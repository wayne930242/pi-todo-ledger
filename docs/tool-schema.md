# `todo` tool reference

Complete parameter schema, status machine, response envelope, and error strings
for the `todo` tool registered by pi-todo-ledger. The actions and parameters are
rpiv-todo's, plus snapshot import and the bookkeeping fields `points`, `anchor`, and `evidence`.

The `flow` tool, which appends the todos of a flow template, is described in
[CONTRACT.md](../CONTRACT.md#5-flow-templates).

## Actions

| Action | Required params | What it does |
| --- | --- | --- |
| `create` | `subject` or `tasks[]` (one-of) | Adds one task, or several independent tasks, in `pending`. |
| `update` | `id` + at least one mutable field | Changes status, fields, dependencies or position. |
| `list` | — | Returns all tasks, optionally filtered by `status`. |
| `get` | `id` | Returns one task with its `blockedBy` and reverse `blocks` edges. |
| `delete` | `id` | Tombstones the task (`status: "deleted"`); it is not removed. |
| `clear` | — | Drops every task and resets the id counter to `1`. |
| `move` | `ids`, `to` | Marks selected tasks as moved and returns the transfer file in `details.movePath`. |
| `import` | `path` or `session` | Copies a snapshot into an empty list; with `path` and `append: true`, receives a move into the existing list. |

## Parameters

```ts
todo({
  action: "create" | "update" | "list" | "get" | "delete" | "clear" | "import" | "move",
  ids?: number[],                     // move: distinct local ids
  to?: string,                        // move: exact destination session id
  dropBlockers?: boolean,             // move: explicitly sever crossing dependencies
  append?: boolean,                   // update: add to description; import: append a move file

  path?: string,                      // import only; relative to the session cwd
  session?: string,                   // import only, instead of path: session id, unique id prefix, or .jsonl path

  // create-only (one-of: subject or tasks[])
  subject?: string,                   // required for single create
  blockedBy?: number[],               // initial dependency ids (single create)
  tasks?: Array<{                     // batch create; independent items only
    subject: string,
    description?: string,
    activeForm?: string,
    blockedBy?: number[],             // existing ids only; no sibling refs
    owner?: string,
    metadata?: Record<string, unknown>,
    points?: number,
    anchor?: string,
    graph?: string,
    evidence?: Evidence[],
    waitsOn?: string,
    until?: string,
  }>,

  // create + update
  before?: number,                    // open local id; top level only, including on batch create
  description?: string,               // long-form detail
  activeForm?: string,                // present-continuous label shown while in_progress
  owner?: string,                     // agent/owner assigned to this task
  metadata?: Record<string, unknown>, // on update, a null value deletes that key
  points?: number,                    // effort, 0 to 10; update replaces
  anchor?: string,                    // the check that shows the task is done; update replaces
  graph?: "single-loop" | "fan-out/fan-in" | "orchestrator-worker" | null, // update replaces; null clears (update only)
  evidence?: Array<{                  // check runs; update appends, never replaces
    command: string,
    ref?: string,                     // tool call id or child:<id>; ≤64 characters, no whitespace
    sha?: string,                     // revision the check ran on
    result: "pass" | "fail",
    at?: string,                      // ISO 8601; stored in UTC; defaults to the time of the call
  }>,
  waitsOn?: string | null,            // what the task waits on; stored as metadata.waitsOn; null clears (update only)
  until?: string | null,              // future ISO 8601 date or time; stored as metadata.until; null clears (update only)

  // update-only
  addBlockedBy?: number[],            // additive merge into blockedBy
  removeBlockedBy?: number[],         // additive removal from blockedBy

  // update / get / delete
  id?: number,

  // update (sets this task's status) or list (filters by status)
  status?: "pending" | "in_progress" | "completed" | "deleted",

  // list-only
  includeDeleted?: boolean,           // default false: open todos and moved rows; true shows completed and deleted ones too
})
```

`todo` refuses fields the action does not take, naming them before it changes anything.
An unused schema field with a null, blank, empty, false or zero value counts as absent, as does `status: "pending"` on `create`.
`create` takes either `subject` (one task) or `tasks[]` (several independent tasks).
Each item carries
its own `description`, `activeForm`, `blockedBy`, `owner`, `metadata`, `points`,
`anchor`, `graph`, `evidence`, `waitsOn` and `until`; the same
fields at the top level of a batch are rejected rather than dropped. The batch is validated first and committed
together: one bad item fails the whole call and leaves the list unchanged.
Items in `tasks[]` cannot `blockedBy` each other; those ids do not exist until
the call commits. Create the prerequisite first, then the dependent with
`blockedBy`. `blockedBy` on a batch item may name a task that already exists.

`before` places one open task or an entire new batch immediately before another open task in the [saved order](../CONTRACT.md#open-task-order).
Use the target's local id, including when it is in progress or waiting.
For example, `todo({ action: "create", before: 1, tasks: [{ subject: "A" }, { subject: "B" }] })` inserts A and B in that order.
An `update` may combine `before` with dependency edits, provided the resulting task stays open and does not need the target as a prerequisite.
A repeated placement alone writes nothing.

`update` replaces `description` unless you set `append: true`.
With `append: true`, supply a nonblank `description` to add below the existing text, separated by a blank line.
If there is no previous text, the new description stands alone.

`update` merges `metadata` key by key into the existing record; passing `null`
for a key removes it, and emptying the record drops the field entirely.
`addBlockedBy` and `removeBlockedBy` are additive — do not resend the whole
array.

`update` replaces `points` and `anchor` and appends `evidence` items after the
existing ones. No call removes an evidence entry or a field once set; `points: 0`
is the lowest estimate. Pi drops a `null` passed for an optional parameter before
the tool sees it, so `points: null` changes nothing. `graph` is the exception:
its schema admits `null`, and `update` with `graph: null` removes the field, along
with a `metadata.graph` that holds a graph name, so a reload does not bring it back.

`graph` accepts only `single-loop`, `fan-out/fan-in`, and `orchestrator-worker`.
On replay and import, a task without `graph` whose `metadata.graph` holds one of
these names is read with that graph; its metadata is kept as it was.

`waitsOn` and `until` mark an open task as waiting. They write `metadata.waitsOn`
(trimmed) and `metadata.until` (as given), the keys the panel, `/todos`, and other
extensions read, so the snapshot keeps its v1 shape; like `graph`, their schema admits
`null`, which on `update` removes the key. They apply after `metadata`, so they win
over the same key passed there. `until` must be an ISO 8601 date or date-time (`T` between them, hours 00 to 23) on a
real calendar day, after the call; to end a wait early, clear both keys that are set. Setting `status` to `completed` or `deleted`, or `delete`, removes both
keys, however they were written.
A move carries both keys to the destination.
To name a monitor or loop, set `waitsOn` to `monitor:<uuid>` or `loop:<uuid>` alone, using its stable lowercase UUIDv4 instead of its local number.
The ledger records the wait; the monitor extension handles notifications.
Free text requires manual follow-up, as the result line indicates.
Extensions can read all active waits through [`todo:waits`](../CONTRACT.md#event-todowaits-a-synchronous-reply-slot).

With pi-straw-boss, `waitsOn` can name several [links](../CONTRACT.md#wait-marks-metadatawaitson-metadatauntil) in one string, for example `car:817d7ebf1 todo:abcd1234#7`.
The wait requires both links.
Use 7–40 hex digits for `car:<sha>` and either `todo:<uid>` or `todo:<s8>#<id>` for a todo.

`import` reads `{ "v": 1, "tasks": [...], "nextId": n }` from a JSON file and keeps every task field as stored.
With `session` instead of `path`, it replays the newest valid `todo/v1` checkpoint and subsequent deltas on the current branch of another session's file (the branch ending at its last entry).
A `session` ending in `.jsonl` or containing a path separator is a file path
relative to the cwd; anything else is a full session id or a unique id prefix,
matched against the `<time>_<id>.jsonl` files in `PI_CODING_AGENT_SESSION_DIR`
(when set) and `<agent dir>/sessions`, directly or one directory down. The calling
session is never matched. An exact id wins over prefix matches.
If the file is unreadable or does not match the snapshot schema, the tool reports an error and leaves the list alone.
Task ids must be unique, every `blockedBy` target must exist, and `nextId` must exceed the largest task id.
A snapshot copy requires a destination with no tasks, including tombstones.
For `append: true`, see [Move selected tasks](../CONTRACT.md#move-selected-tasks).
Extensions can request the same append through [`todo:import`](../CONTRACT.md#event-todoimport-a-reply-slot).

## Status transitions

| From | Allowed targets |
| --- | --- |
| `pending` | `in_progress`, `completed`, `deleted` |
| `in_progress` | `pending`, `completed`, `deleted` |
| `completed` | `deleted` |
| `deleted` | _(terminal)_ |

A `completed` task that was [handed over](../CONTRACT.md#hand-a-todo-over-reply-slots) can return to `in_progress`, but only through an extension's `todo:reopen` event, never through this tool.

A transition to the current status is accepted as a no-op unless the task has moved; move tombstones are immutable.
`delete` keeps the task as a tombstone so historic `blockedBy` references still
resolve; ordinary deletions are hidden from `list` unless you pass `includeDeleted: true`.
A plain `list` shows the open todos and ends with the number of completed ones; `status: "completed"` lists those.
A handed-over todo that still holds an open one back stays in the plain list.
Moved rows are listed by default with their destination and move time.

## Dependencies

`blockedBy` holds the ids this task waits on. Validation runs before the state
is mutated, so a rejected call leaves the list untouched:

- a dependency id that does not exist is rejected;
- a dependency that is already tombstoned is rejected;
- blocking a task on itself is rejected;
- an `addBlockedBy` that would close a cycle in the graph is rejected.

`get` also reports the reverse edges as a `blocks:` line, derived from the other
tasks' `blockedBy` arrays.

## Return envelope

```ts
{
  content: Array<{ type: "text", text: string }>,
  details: {                                 // display data, never a replay source
    action: TaskAction,
    partial: true,
    rows?: Array<{
      id: number,
      uid?: string,
      status: "pending" | "in_progress" | "completed" | "deleted",
      subject?: string,
      moved?: { to: string },
      metadata?: { waitsOn?: string, until?: string },
    }>,
    movePath?: string,                       // source move: absolute file path
    error?: string,                          // present on an unsuccessful call
  }
}
```

## Persistence

Each successful change appends a `todo/v1` checkpoint or a `todo/delta-v1` entry to the session branch and emits `todo:changed` with the full list.
When a move or its import writes a journal entry, that entry is always a checkpoint.
A retry that confirms an existing receipt writes nothing and emits no event.
An `import` result omits `details.rows`; extensions that need the new local ids can request the append through [`todo:import`](../CONTRACT.md#event-todoimport-a-reply-slot).

On `/reload`, `/resume`, `/tree` and compaction, the ledger [replays the current branch](../CONTRACT.md#1-snapshot-entry-todov1) from its latest valid checkpoint through its deltas.
Without a checkpoint it falls back to the last valid `rpiv-todo-state` entry, then to a legacy `todo` result with full `details`.
A result with `partial: true` never restores a list.

## Content strings

The table shows the base messages.
`create`, `update` (including a no-op), `list`, and `get` append the stable `uid` to each task's summary line when it has one.
An open task that follows the [waiting convention](../README.md#using-it) also shows `⏸` and its reason on that line.

| Situation | `content[0].text` |
| --- | --- |
| Created | `Created #3: Write the parser (pending)` |
| Created a batch | one `Created #N: … (pending)` line per task, joined by newlines |
| Updated with a status change | `Updated #3 (pending → in_progress)` |
| Updated without a status change | `Updated #3` |
| Update that changed nothing | `No change: #3 already matches the requested values (status: in_progress)` |
| Deleted | `Deleted #3: Write the parser` |
| Imported | `Imported 7 tasks` |
| Cleared | `Cleared 7 tasks` |
| `list` row | `[in_progress] #3 Write the parser (writing the parser) ⛓ #1,#2` |
| `list` when an open task names a graph | By default, one `<graph>:` section per graph, then `no graph:`, and `closed:` when completed todos are asked for. With a saved order, a heading repeats when the list returns to a graph. |
| `list` that leaves out completed todos | a last line, `2 completed not shown: status "completed" lists them, includeDeleted: true lists everything`; the card ends with `+2 completed` |
| `list` with only completed todos | `No open tasks`, then that line |
| `list` with no todos | `No tasks` |
| `get` | `#3 [pending] Write the parser`, then one indented line per set field: `description`, `activeForm`, `blockedBy`, `blocks`, `owner`, `points`, `anchor`, `graph`, and one `evidence: pass npm test @abc1234 (2026-11-24T09:00:00.000Z)` line per run |
| Any rejection | `Error: <message>` |

The `No change` reply exists so a model that re-issues an identical update sees
that it was a no-op instead of a fresh `Updated #N`.

## Error messages

| Message | Cause |
| --- | --- |
| `subject required for create` | `create` without a non-blank `subject` and without `tasks[]`. |
| `create requires subject or tasks[], not both` | `create` with both `subject` and `tasks[]`. |
| `tasks[] must be non-empty` | `create` with `tasks: []`. |
| `create with tasks[] takes <fields> on each item, not at the top level` | `create` with `tasks[]` and a top-level `description`, `activeForm`, `blockedBy`, `owner`, `metadata`, `points`, `anchor`, `graph`, `evidence`, `waitsOn`, or `until`. |
| `tasks[N]: subject required for create` | A batch item with a blank or missing subject. |
| `blockedBy: #N not found` | `create` naming an unknown dependency. |
| `blockedBy: #N is deleted` | `create` naming a tombstoned dependency. |
| `blockedBy: #N is another item in this batch; create the prerequisite first, then the dependent with blockedBy` | A `tasks[]` item naming a sibling that this call would assign. |
| `id required for update` / `get` / `delete` | `id` omitted. |
| `#N not found` | No task with that id. |
| `update requires at least one mutable field: subject, description, activeForm, status, owner, metadata, points, anchor, check, verdict, graph, evidence, waitsOn, until, before, addBlockedBy, or removeBlockedBy` | `update` with only an `id`. |
| `before requires create or update` | Another action supplied `before`. |
| `set before once at the top level for the whole batch` | An item in `tasks[]` supplied `before`. |
| `before must be a positive local task ID` | The target id must be a positive safe integer. |
| `before: #N not found` / `is completed` / `is deleted` / `was already moved` | The target must identify an existing open task on this branch. |
| `#N was already moved` | The source of an `update` is a move tombstone. |
| `before: ambiguous task ID #N` | Two records share an id. |
| `before: cannot place #N before itself` / `before: #N must remain open` | The source and target must be distinct open tasks. |
| `before: cannot precede a prerequisite (blockedBy: #3 → #2 → #1)` | The proposed dependency chain leads from the source to the target. For more than eight ids, the message shows four at each end and the number omitted. |
| `session branch changed while placement was queued` / `session branch changed during placement; retry on the intended branch` | The branch changed before the placement could commit. Check the list on the intended branch before retrying. |
| `points must be a number from 0 to 10` | `points` out of range; prefixed `tasks[N]: ` for a batch item. |
| `anchor must be a non-empty string` | Blank `anchor`. |
| `graph must be single-loop, fan-out/fan-in, or orchestrator-worker` | Any other `graph`, or `null` on create; on update the message adds ` (null clears)`; prefixed `tasks[N]: ` for a batch item. |
| `waitsOn must be a non-empty string` / `until must be an ISO 8601 date or time` / `until must be in the future` | A blank `waitsOn`, an `until` that is not an ISO date or date-time or not after the call, or `null` on create; on update the first two add ` (null clears)`; prefixed `tasks[N]: ` for a batch item. |
| `waitsOn must use monitor:<uuid> or loop:<uuid> alone with a lowercase UUIDv4` | A malformed monitor or loop reference, or one mixed with another token. |
| `path or session required for import` / `import takes path or session, not both` | `import` with neither or both. |
| `no session <id> in <dirs>` / `session <id> is ambiguous: <ids>` / `session <id> has no todo/v1 snapshot` | `import` with a `session` that matches no session, several, or one without a snapshot (flagged `isError`, like every import failure). |
| `evidence[N]: command must be a non-empty string` / `result must be "pass" or "fail"` / `sha must be a string` / `at must be an ISO 8601 time` / `at must not be in the future` | A malformed evidence item; `at` may lie at most five minutes after the call. |
| `metadata.<ns> refused #N: <reason>` | A namespace validator refused the change (see [CONTRACT.md](../CONTRACT.md#3-namespaces)). |
| `guard <id> refused: <reason>` / `guard <id> timed out after 10000 ms` | A change guard refused the call (see [CONTRACT.md](../CONTRACT.md#4-change-guards)). |
| `todo called from inside guard <id>` | A guard called `todo` for the session it is judging. |
| `call aborted; nothing changed` | The call was aborted while it waited for an earlier call or while its guards ran. |
| `illegal transition completed → in_progress` | Target status not reachable from the current one. |
| `cannot block #N on itself` | `addBlockedBy` includes the task's own id. |
| `addBlockedBy: #N not found` / `is deleted` | Unknown or tombstoned dependency. |
| `addBlockedBy would create a cycle in the blockedBy graph` | The edge would close a cycle. |
| `#N is already deleted` | `delete` on a tombstone. |

For errors returned in-band, `content` carries `Error: …` and `details.error` carries the bare message.
The tool sets `isError: true` for failed placements, moves or imports, blocked ledger writes, aborted calls and calls from inside a guard.
It also sets the flag when a ledger check, namespace validator or change guard refuses the call.
Other rejections, such as `#N not found`, keep rpiv-todo's behaviour: they return `details.error` without setting `isError`.
A transfer can fail after the journal append, so keep the file and follow the [retry instructions](../CONTRACT.md#move-selected-tasks).

## Prompt guidance

The tool ships a `promptSnippet` and twelve `promptGuidelines` bullets telling the
model when to open a list, to create independent tasks in one `tasks[]` call,
to keep exactly one task `in_progress`, to mark work completed immediately
rather than in batches, never to complete a task with failing tests, and the
literal `update {id, status}` call shape for changing a task's status; the
eleventh describes `points`, `anchor`, and `evidence`, and the twelfth how to mark
a task waiting with `waitsOn` and `until`. Both are
overridable — see
[configuration.md](./configuration.md#guidance).
