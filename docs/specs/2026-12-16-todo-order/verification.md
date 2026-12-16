# Todo order checks

| Requirement | Evidence | Result |
| --- | --- | --- |
| Placement and prerequisite precedence, guards, branch replay and child accounting | `9888c0e`: `tests/list-order.test.ts` | 13/13 passed, including both approved examples, a 15,000-task chain and a 207-task display. |
| Plan, focus and graph views | `9888c0e`: `tests/plan-display.test.ts`, `tests/focus-view.test.ts` and `tests/graph.test.ts` | 28/28 passed. |
| Type checking | `9888c0e`: `npm run check` | Passed. |
| Reproduce the compatibility and placement failures | `9790c38`: `node --test --test-force-exit tests/placement-compat.test.ts` | 7 of 8 failed: the destination displayed #3, #2, #1, two events reported the wrong phases, three placements proposed unnecessary writes and a refusal ran to 10,948 characters. |
| Append in source id order, isolate each task's proof, limit rank changes and shorten long refusals | `5eca234`: `node --test --test-force-exit tests/placement-compat.test.ts` | 8/8 passed. The destination displayed #1, #2, #3 after replay, the retry reproduced the file and each changed task's phase matched `todo:phase`. |

## Limits

The compatibility test uses the published move file to reconstruct the checkpoint a receiver that preserves unknown fields would write.
It does not run the released 0.20.0 receiver.
The final revision still needs the earlier ledger checks, an exchange with that receiver and a comparison with pi-straw-boss's plan and next-work views on more than 200 tasks.
