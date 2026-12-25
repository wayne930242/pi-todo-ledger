# Verification on the commit after a fix

Status: approved (pi scope and reuse rule)
Approved at: 2026-12-17
Approved from: 「先做 pi（建議）」「有證據未受影響就沿用」

## Ledger

The [impact protocol](../../../CONTRACT.md#project-impact-proof-todoimpact) defines proof, authority and the fallback to a fresh run.
The [attempt event](../../../CONTRACT.md#event-todoattempt) describes work before execution, not a pass.

| What happened | What the worker sees |
|---|---|
| A and B passed, C failed, only C changed, and the project cleared A and B | The check names both original passes and the reason to keep them. Run C alone. |
| A and C share a changed input | A request covering A and B fails as a unit. A separate proof can clear B. |
| The analyzer cannot model a command, reads the commit, or must run a final gate | No proof for that command, even if both commits have identical trees. |
| The declaration is absent or the branch changes it or a declared dependency | No proof. |
| A merge of anything but the base, an unrelated source, a replaced object, an unreadable history or an unbound launch | No proof. |
| The checkout is dirty, moves during analysis or advances after proof | No credit on the new head. |
| No direct pass, a later failed attempt, a forged field, a sibling journal or a second hop | The command stays outstanding. |
| A launched child proves a parent check | The parent may use its own and that child's facts. The child cannot use siblings' facts. |
| A check requires a red run, verdict, external runner or merged-branch proof | The impact record supplies none of these. |
| A journal predates the protocol | Existing same-commit proofs keep their meaning. |

## Scheduler boundary

The scheduler may decline a duplicate while its owner is running, never replay its result.
It must leave independent checks alone and release a reservation on failure, cancellation, restart or expiry.
A blocked call ends as unknown before its sibling starts, so the ledger can attribute the owner's monitor.
Scheduling and registry changes belong to the scheduler, outside this package.

## Checks

Run `node --test --test-force-exit tests/attempt-event.test.ts tests/cross-commit-reuse.test.ts`, `npm run check` and `npm test`.
The fixture runs a real project analyzer and counts executions in a disposable linked worktree.
