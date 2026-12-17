# Insert and reorder open todos

Status: approved

Approved at: 2026-12-17 (Taipei)

Approved from: 「按這份規格實作（建議）」, confirming explicit placement survives dependency removal.

## Request

`todo` accepts `before: X` on `create` (one task or a batch in input order) and `update` (one existing task). X is an existing open local task ID.
For example, with three independent pending tasks, updating #3 with `before: 1` gives #3, #1, #2. A new task created before #1 then gets ID 4 and yields #3, #4, #1, #2.
A placement applies only to open tasks, including work in progress or waiting. Reject a missing, ambiguous, closed, deleted, moved or self target, a source that would be closed, or placement before the source's own prerequisite. Name the blocking chain when relevant.
Place the source immediately before the target in the saved order of open tasks, before applying prerequisite precedence. Start from ID order when no explicit positions exist. Only an already adjacent placement in that saved order is a no-op, not adjacency caused by a dependency. Repeating a placement alone writes nothing. Other valid edits in the same request still apply atomically.
If #1 depends on #4, explicitly placing #4 before #1 saves that order even if the display already shows it. Removing the dependency then leaves #4 before #1.

## Order and readiness

Keep the relative order of unrelated tasks. An open prerequisite must precede every dependent. Bring later prerequisites forward only as far as needed, recursively, once each. Preserve their underlying places when the dependency is removed.
For example, if #3 needs #4, moving #3 ahead of #1 displays #4, #3, #1, #2. Removing the dependency returns #4 to the end.
The next suggested task is the first eligible task, not necessarily the first displayed task. Waiting, active and blocked work retain their actual states. No running job is interrupted and no machine slot changes hands.
Once ordered, the ledger list, focus, plan and sb next-work and plan views use the same order for comparable open tasks before truncating. A current-work summary can still lead with active work. Train step order is unchanged.

## Persistence and acceptance

Until an explicit placement, preserve existing behavior. Keep snapshots in ID order and preserve the [delta contract](../../../CONTRACT.md). A reorder never changes IDs, UIDs, dependency edges, owners, status, check bindings, evidence or activity history.
Use one guarded ledger change and one notification. Refusal or interruption before commit leaves the previous list intact. The same branch restores its order after reload and compaction; switching branches restores each branch's own order.
An older reader can ignore placement. Tasks appended without placement follow ordered tasks, including older-writer appends. Importing into an existing list appends the incoming batch in its established transfer order; an intact branch copy preserves its order.
Exercise both examples through the public tool, rejected and repeated requests, check and owner guards, live children, tied and missing order fields, repeated insertion into one gap, long prerequisite chains, replay from delta and checkpoint, old readers, transfer, and the sb display cut with more than 200 tasks. Verify no task is reissued or charged again.
