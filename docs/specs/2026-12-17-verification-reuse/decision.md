# When may a passing check count on a later commit?

A worker fixes C after A and B passed and C failed.
The ledger can spare the worker two runs only if the project can show that the fix left the inputs of A and B unchanged.

| Question | Answer | Basis | Status |
|---|---|---|---|
| Where first? | The pi ledger and its in-process notification, without changing a consuming project. | 「先做 pi（建議）」 | confirmed |
| What counts across commits? | A witnessed pass and project evidence that the command is eligible and unaffected. | 「有證據未受影響就沿用」 | confirmed |
| Do identical trees suffice? | No. A check can read the commit or its parents. | A message-only commit changes `git log -1`. | grounded |
| Who runs the analyzer? | The caller, explicitly. The ledger observes it. | Reading a check must never run repository code. | grounded |
| Who decides whether to join another call? | The scheduler. The ledger emits facts and never transfers a result. | [Attempt contract](../../../CONTRACT.md#event-todoattempt) | grounded |
