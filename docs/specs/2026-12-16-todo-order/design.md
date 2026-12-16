# Saved positions and prerequisite precedence

Keep the [v1 journal](../../../CONTRACT.md) in ID order. Moving array entries would make older delta readers reconstruct different tasks. Store an optional finite numeric `order` on the task. Readers compare ordered tasks by `order`, then ID; missing positions come last by ID. With no explicit placement, retain each existing view unchanged.

A placement removes the moved open IDs from the saved sequence and inserts them before the target. Use stable integer positions, assigning contiguous ranks when needed in the same guarded mutation. Compute from saved positions, never from a view that already advanced prerequisites. Reject a placement before an open transitive prerequisite. Preserve all unrelated fields. Existing guard decisions remain authoritative.

For ordered views, visit open tasks in saved order. Before emitting a task, emit its remaining open prerequisites in saved order recursively, once each. Use an explicit stack for long chains and terminate on historical cycles without losing rows. Apply this before display limits. Select the first eligible suggestion under existing eligibility rules. The sb consumer uses the same contract and shared test vectors, without a runtime dependency on Ledger internals. No launch queue writes.

Round-trip through replay, transfer, undo via branch switch, and older readers. A stale move snapshot still refuses rather than guessing an updated order.
