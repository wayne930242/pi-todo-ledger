# Todo order checks

| Requirement | Evidence | Result |
| --- | --- | --- |
| Placement and prerequisite precedence, guards, branch replay and child accounting | `9888c0e`: `tests/list-order.test.ts` | 13/13 passed, including both approved examples, a 15,000-task chain and a 207-task display. |
| Plan, focus and graph views | `9888c0e`: `tests/plan-display.test.ts`, `tests/focus-view.test.ts` and `tests/graph.test.ts` | 28/28 passed. |
| Type checking | `9888c0e`: `npm run check` | Passed. |
| Reproduce the compatibility and placement failures | `9790c38`: `node --test --test-force-exit tests/placement-compat.test.ts` | 7 of 8 failed: the destination displayed #3, #2, #1, two events reported the wrong phases, three placements proposed unnecessary writes and a refusal ran to 10,948 characters. |
| Append in source id order, isolate each task's proof, limit rank changes and shorten long refusals | `5eca234`: `node --test --test-force-exit tests/placement-compat.test.ts` | 8/8 passed. The destination displayed #1, #2, #3 after replay, the retry reproduced the file and each changed task's phase matched `todo:phase`. |

## Integration with 0.21.0

`15c8872` passed `npm run check` and all 25 cases in `tests/list-order.test.ts`, `tests/placement-compat.test.ts` and `tests/rotation-impact.test.ts`.
After a session change, placing #2 before #1 reported `shown` for #1 and `armed` for #2, even though both used the same command.
Only #1 had a child run and an impact analysis that justified reusing it.
The next session kept the placement, but a late failure of the analysis prevented #1 from closing.

## Consumer checks

A separate local run used the merged Ledger code, temporary pi journals and the following consumer revisions.
The automated compatibility test still reconstructs the older receiver's checkpoint without loading that release.

- **Board and history** (`pi-straw-boss` `f0bec99d`): of 229 tasks, #1–#225 and #229 were waiting and #226 was complete.
  Placing #228 before #1 with #229 as its prerequisite put #229, #228 and #1 first.
  The first 200 history rows and all 20 board nodes matched the Ledger plan, and the board suggested #227.
- **Wrap receipt** (`pi-straw-boss` `6f343d2b`): `moveBacklog` verified all 228 open tasks and the unchanged completed task.
  The source tombstones kept their positions, the file omitted them and retrying after removal reproduced the file byte for byte.
- **Older receiver** (`pi-todo-ledger` tag `v0.20.0`, `d7727d5`): importing that file twice into a one-task list produced one receipt.
  The merged reader replayed 229 records, with the original task first and the incoming batch stored in source id order.
