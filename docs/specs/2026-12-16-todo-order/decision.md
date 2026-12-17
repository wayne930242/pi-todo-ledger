# Move an open todo ahead of another

A user can ask the main to take a new or existing task next while earlier work continues.
The ledger records that decision without renumbering a task or replacing its history.

| Question | Answer | Basis | Status |
| --- | --- | --- | --- |
| What changes? | The order in which the main and its readers see open work. | User requested insertion in this release, keeping IDs and history. | confirmed |
| What if an inserted task depends on later work? | Put its open prerequisites first, preserving dependency order. | Existing sb priority policy, section 5, 2026-12-03. | grounded |
| Which position counts for an explicit move? | Save the position even if dependency precedence temporarily gives the same display. | The user's placement should survive removing the dependency. | confirmed |
| Does placement acquire machine capacity? | No. Running commands keep their slots and the capacity queue keeps its own policy. | A todo is not a running job. | grounded |
| Where does the choice live? | In the branch ledger, separate from the physical order of task records. | [Contract](../../../CONTRACT.md) requires records in ID order. | grounded |

The feature applies to personal todo order. Train steps, ownership, execution rights, and scheduling across projects are unchanged.
