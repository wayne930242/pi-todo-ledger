# Todo checks and the nested ledger

Status: approved by the boss 2026-12-10 (decisions 1–7 all as recommended); written jointly by the anchorloop main (01a25f44) and the sb main (01a217e6), both signed off. Each section names its owner.

## Why

The boss, 2026-12-10:

- 「我認為見證用 ref 提供格式不對，應該給 agent 指令附加到 todo 上面去。應該要好好設計一下怎麼幫 todo 正確增添 anchor，這要和 sb 那邊討論。一般來說 anchor phase 可能要和 todo 區別一下結構」
- 「我希望 sb 不要不知道這件事，兩邊應該要很好地共同使用 todo 進行管理，而非各想各自的事情然後搭不起來」
- 「也要注意不是所有 todo 都一定要有 anchor，也要考慮 sub agent 會讓 todo 變成巢狀，這是好事，代表我們會有一個共同的 todo 巢狀帳本，兩邊都可以見到正確的部分」

Today four readers each parse a todo's check on their own:

| Reader | Where it finds the check | How it reads it |
| --- | --- | --- |
| pi-todo-ledger | `anchor` string | code spans that pass the [command part](../../CONTRACT.md#anchor-command-parts) rule |
| anchorloop close guard | `anchor`, `metadata.anchor`, `metadata.sb.spec.check.run`, or the last labelled line in the agent's text | every code span, or the whole text when bare |
| sb train gate | `metadata.sb.spec.check` (`run`, `git`, `report`, `notice`) | its own schema |
| sb preflight | `anchor` | nags "no anchor" and "command set after binding" |

The format reaches the agent as prose in anchorloop's skill and as refusals at completion time. Observed failures on 2026-12-10:

1. sb main #386: anchor `npm run typecheck` set after a `subagent item` bound the todo; the repo's script is `npm run check`. The command part was locked, so the finished todo could only be deleted.
2. anchorloop main #6: a reader-test todo was bound by `subagent item` with a prose anchor; the refusal came only at completion.
3. Witness refusals of `git diff --stat a..b | tail -1` and `npm run check > log; echo $?` reached the agent one call at a time.
4. A fresh worktree failed `tsc` (TS2688) until `npm ci`: the setup step is nowhere in the check.

## Principles

1. **The check is its own record, attached to a todo.** A todo says what work is promised; its check says how done is shown, and moves through its own phases (below). Todo status and check phase are separate fields.
2. **Instructions travel with the todo.** Setting a check, or binding its todo, returns the exact steps to run it; a subagent brief carries the same text. Skills keep the judgment (what to check, red first, what the diff needs), not the format.
3. **One contract, every reader.** The ledger defines and validates the check; sb, the close guard, and flow templates read that record and stop parsing prose.
4. **Checks are optional.** A todo needs a check only where something must be shown done (below).
5. **One nested ledger.** A subagent launched on a todo keeps its own list, linked to that todo. The parent and the child each see the part that concerns them.

## The check record (shared contract; owner: ledger, changes need both mains)

A todo holds at most one `check`:

| Field | Meaning |
| --- | --- |
| `setup[]` | Commands that prepare the checkout (`npm ci`, `npm run gui:build`). They are run, not witnessed, and never satisfy the check. |
| `commands[]` | Each one witnessed check, one command per entry, written as the [command part](../../CONTRACT.md#anchor-command-parts) rule reads it. `env -u NAME cmd …` is one command when written that way. |
| `verdicts[]` | Non-command checks: `{ kind: review \| visual \| acceptance \| other, text }`. Each closes with a recorded verdict (who, what head, result), not a run. |
| `new[]` | Indexes of `commands` written or changed for this todo; each needs one recorded red run, for the stated reason, before its green counts. |
| `reanchor` | Set once when the commands change after locking and before the first witnessed run: `{ from[], at, why }`. |

`anchor` stays on the task as a readable string the ledger renders from `check`, so v1 readers keep working.

### Phases

The ledger derives the phase from the record and the session's witness entries; nothing stores it by hand.

```text
none ── set ──▶ draft ── bind or in_progress ──▶ locked ── red seen for each new[] ──▶ armed
                                                   │                                    │
                                                   └──────── (no new[]) ────────────────┤
                                                                                         ▼
                                   witnessed green on the bound head (commands) + verdicts recorded ──▶ shown
```

A todo with a check completes only from `shown`, or by the existing merged-branch rules. A todo without a check completes as today.

Locking fixes `commands[]` only (one recorded re-anchor allowed, Boss decision 1). `setup[]` stays editable; `verdicts[]` may gain entries, and removing one after locking is a gate change the result names. A red run for `new[]` counts on any commit that descends from the binding's `start` and is an ancestor of the bound head, so a red-test commit before the fix commit shows it. Since 2026-12-25 one after the commit the todo began on counts too, when the launch that binds the todo comes later (CONTRACT.md, Start of work).

### Which todos need a check

- **Required:** a bound todo whose branch gained commits since the binding's `start` (judged at completion, not at binding, so planning and research children launched in a worktree need none), and a checkpoint or join todo.
- **Optional:** research, planning, a wait, an approval step (the approval is its verdict), a todo whose output is a message or a decision.
- A bound todo whose check has only `verdicts` is legal: it completes when the verdicts are recorded, and no command run is asked of it. This replaces "put non-command checks in a separate unbound todo".

### Validation at set and bind time

Checked when `check` is set, and again when a launch binds the todo, never first at completion:

- each `commands[]` entry is one command part (shape rule, unchanged);
- the command exists in the bound repository: a `npm`/`pnpm run <script>` names a script in `package.json`, a `./path` exists, a `make <target>` names a target. Lookups stay repository-relative, never `PATH`, so the same check reads the same on every machine. Unbound, this is a warning; at bind time, a refusal naming the closest match (`npm run typecheck` → `npm run check`);
- `setup[]` entries pass the same shape rule.

### Rendered instructions

On set and on bind the tool result carries one block, and `todo get` shows it:

```text
Check #12 (locked, bound to feat/parser @ 5f0c2a9)
  setup:  npm ci
  run:    npm test -- parser
          npm run check
  how:    commit first; run each line alone with bash or MonitorCreate in
          /Users/me/.herdr/worktrees/app/feat-parser on a clean head;
          one leading `cd <dir> &&` and trailing redirections are allowed;
          pipes, chains, other prefixes and expansions do not count.
  verdicts: review (fresh reviewer, P0/P1 = 0)
```

## The nested ledger (owner: ledger, with sb for launches)

The boss, 2026-12-10: 「跟 sb 那邊弄清楚巢狀 todo 帳本如何設計，不要讓 todo 和 sub-todo 重複，但也不要讓整個帳本變得太亂，只要能讀而非永遠可見」

A launch with `item` already records the child run on the parent todo (`metadata.herdr.runs`). The nested ledger adds the reverse link and an on-demand read:

- **The parent item is the child's root, never copied.** The child's list carries `parent: { session, item }` from the launch and shows the parent item as its header (subject, check, rendered instructions), read-only. The child does not restate it as a todo of its own.
- **Child todos only subdivide.** A child whose work is the parent item as a whole creates no todos and works the parent's check directly. A child todo exists only for a step smaller than the parent item; its check covers that step, never the parent's commands again.
- **Readable, not always visible.** The parent's list, widget, and board show one rollup on the launched todo (`child: 3/5, shown`), nothing more. `todo get <id>` (or a list call with `expand: <id>`) reads the child's todos, phases, and witnessed runs on demand.
- **Witnesses are ledger entries, never reports.** A child's witnessed run of the parent's own `commands[]` on the bound head counts for the parent (Boss decision 7): the ledger reads the witness entry from the child's session, the head is the same SHA, and a text claim never counts. Otherwise the expanded read shows which head the child showed green, so the parent runs its check there.
- A child that launches its own subagents nests again; each level sees its parent item as a header and reads lower levels only on demand.
- sb's board keeps its cross-device rule (allies see only "<who> (done/total)").

## Ledger section (owner: anchorloop main drafts, ledger maintainer approves)

- Schema: `check` on `Task`, `parent` on the snapshot; `anchor` rendered from `check`.
- Validation at set and bind; rendered instructions on set, bind, and `get`.
- Witness matcher unchanged, reading `check.commands` instead of parsing `anchor`.
- Phase derivation and completion rule above.
- Events: `todo:changed` carries the phase so readers need not derive it.

### Interfaces sb codes against (proposed 2026-12-10, before implementation)

sb keeps its rule of reading the ledger through the contract only, never importing the package. sb's constraints: the validator is synchronous and pure over the check and the repository root (no spawn, no network, bounded file reads); the rollup is readable by uid without loading a child's list on every widget tick; a runner registers as data, not as a callback.

**1. Validate at bind: event `todo:check` with a reply slot.**

```ts
const req: { v: 1; item: string; cwd: string; out?: CheckVerdict } = { v: 1, item, cwd };
pi.events.emit("todo:check", req); // the ledger's handler fills req.out synchronously

type CheckVerdict =
  | { ok: true; phase: Phase; rendered: string }            // rendered: the instruction block, verbatim for the brief header
  | { ok: true; phase: "none" }                               // the todo has no check: launch as today
  | { ok: false; refusals: string[]; closest?: Record<string, string> }; // e.g. { "npm run typecheck": "npm run check" }
```

- `item` is the launch's `item` (uid or `<session8>#<id>`); the ledger resolves the todo in its in-memory list, so sb never reads `check` fields.
- `cwd` is the child's launch checkout (the worktree), not the parent's. A `subagent_resume` passes `resume: true`; the ledger keeps the child's first `parent` and refuses a different one.
- From `cwd` the ledger finds the repository root by walking up to `.git` (a file or directory read, no `git` process) and reads at most `package.json`, `Makefile`, and the paths the commands name.
- `req.out` left `undefined` means no ledger is loaded: sb launches and warns, never refuses.
- A verdict-only check returns `ok: true` with its rendered block.

**2. Rollup: one small file per child, keyed by the parent's uid.**

```text
<agentDir>/todo-ledger/rollup/<parentUid>/<childSessionId>.json
{ "v": 1, "parent": { "session": "…", "item": "t_…" }, "run": "<herdr run id>",
  "done": 3, "total": 5, "phase": "armed", "head": "<40 hex or null>", "at": "<ISO UTC>" }
```

- The child's ledger writes its own file by atomic rename after every change of its list or witnesses; one writer per file.
- The parent's ledger and sb's widget list `rollup/<parentUid>/` (a handful of files) and may cache by mtime; neither opens a child's session.
- A child working the whole item writes `total: 0` and the phase of the parent's check as its witnesses stand (decision 7).
- The files are removed when the parent todo is completed or deleted; a reader ignores files whose `parent` names another session.
- They stay on the device: sb never ships them over Straw Link, where a remote parent sees only "<who> (done/total)".
- `todo get <id>` (expand) reads the child's full list from its session file (`metadata.herdr.runs[].session`), on demand only.

**3. Runner checks: data on the check.**

```json
"check": { "runner": "sb", "result": "metadata.sb.result" }
```

- `result` names where the outcome lives, in the shape sb already writes: `{ outcome: "passed" | "failed" | "void", head?, at }`. The ledger derives `shown` from `outcome === "passed"` (and, when the todo is bound, `head` equal to the bound head when present); `void` leaves the phase `locked`.
- A runner check has no `commands`, `setup`, or `new`; it may carry `verdicts`. Its rendered block says "run by <runner>".

**4. Phase on `todo:changed`.** Each change event carries `phases: Record<uid, Phase>` for the tasks it touched, so the close guard, sb's train wake, and the widget need not derive phases.

## sb section (owner: sb main)

### Binding and launch

- sb owns binding only: `subagent item`, `subagent_resume item`, owner binding of a todo to a branch, worktree and session. At bind it calls the ledger's validator (a library call, no process) and either returns the ledger's refusal or puts the rendered instructions on the tool result.
- **Correction to the table above:** sb preflight only warns today, by design (0.83.0: "sb gates no dispatch on bookkeeping"). The "command set after binding" message comes from the ledger's owner-binding hook, which sb's launch result relays. Refusing a launch for an invalid check reverses 0.83.0 for bound todos only (Boss decision 6).
- A launch whose bound todo has no check, or a verdict-only check, launches as today. Only a check that fails validation at bind is refused, before any pane opens or capacity slot is taken.
- sb's preflight drops its own `anchorProblem` prose heuristics for todos that carry `check`; for legacy string anchors it keeps warning until the migration release ends.

### Brief header

- When a launch names `item`, sb prepends one block to the child's task: the parent todo's subject, its rendered check instructions (the same text as `todo get`), and the parent link (`parent: { session, item }`) the child's list starts with. Mains stop writing the witness format in briefs; a brief that also writes one is not refused, the header wins on conflict.
- The header is the child's read-only view of its parent item (nested ledger, one level up).

### Heavy-slot wrapper

- sb's heavy-slot wrapper (`npm`, `tsc`, test runners) prints its own `sb: waited …` / `sb: amber, so this run gets …` lines to stderr before the command runs. The witness already ignores them today (12/10 runs of `npm run check` witnessed green with them present); the contract keeps this as a rule with a test: lines starting `sb: ` before the command's output are not the command's output.
- The wrapper sets environment (`SB_JOB_THREADS`, test-runner worker caps). `env -u SB_HEAVY_HELD npm run test:one -- …` is the form sb's own anchors use; it must stay one command part.

### Train checks (`metadata.sb.spec.check`)

- These are not witnessed checks. The sb server runs them itself (`run` with `cwd`/`log`/`verify`/`poll`, `git` contains, `report` path, `notice` car states) and writes `metadata.sb.result.outcome`. The agent never runs them, so the witness matcher, `setup[]` and red runs do not apply.
- Recommendation: keep the train schema train-only and owned by sb, but **register it with the ledger as a check of kind `runner: "sb"`**: the ledger derives phase `shown` from `sb.result.outcome === "passed"` on the bound head, renders "run by the sb server" as its instructions, and the close guard reads the phase like any other check. The close guard then stops reading `metadata.sb.spec.check.run` directly (the 4th reader goes away), and trains need no schema change.
- Today's train stalls (a train idle with a step in progress after its monitor ended, 4 times on 12/10) are a wake problem in sb, fixed separately; the phase event (`todo:changed` carrying the phase) gives sb one place to notice "check shown, step still open" and wake the train.

### Nested ledger: what sb adds

- Launch records stay on the parent item (`metadata.herdr.runs`); sb adds the child's session id and its list path so the ledger can render the child's done/total and phases under the parent todo.
- A launch queued for capacity shows on the parent item as `queued` (position, level), so the parent's view says why its child has not started.
- Remote (Straw Link) children: the parent sees only "<who> (done/total)" per the cross-device board rule; no child todo text crosses devices.
- sb's board line stays derived from the main's own todos; nested child lists do not add lines to the board.

### Binding record for cleanup (pending the boss)

- Binding already records repo and branch. Add the worktree path and, rendered on `todo list` and at `boss_wrap`, the branch state: unpushed, pushed, merged into the base, branch deleted. At wrap sb lists merged worktrees and branches with the exact `git worktree remove <path>` and `git branch -d <branch>` lines (no force forms; unmerged ones listed, never removed).

## anchorloop section (owner: anchorloop main)

- The skill drops the witnessed-run format and keeps judgment: what to check, red first, gate changes, separate claims, covering the diff.
- The close guard reads `check` and the phase from the ledger; it stops parsing labelled lines and code spans for todos, and keeps the labelled-line reading only for work outside any todo.
- `anchorloop`'s Delegation rule ("branch-bound completion requires runs witnessed by the completing session") becomes "by the completing session or a child it launched on that item" if Boss decision 7 passes.
- `coding` names covering test files at set time; the full suite goes in a separate release or checkpoint todo (the boss, 2026-12-10: 「真的有必要跑這麼繁重的測試？」).

## Migration

- An existing string `anchor` is read once into `check`: each command part becomes a `commands[]` entry, the rest becomes one `other` verdict. An anchor with no command part becomes verdict-only and never blocks binding.
- Flow templates gain `setup:`, `commands:`, `verdicts:` per step; `anchor:` keeps working for one release with a warning.
- The contract stays version 1: `check` and `parent` are additive, `anchor` stays a string.

## Boss decisions

Decided 2026-12-10 through the decision page: d1 yes, d2 refuse at bind, d3 yes, d4 register, d5 yes, d6 yes, d7 yes. Each item below is now a requirement.

1. Re-anchor once, recorded, after locking and before the first witnessed run (today: never after the first command part). Recommended: yes; the alternative is deleting a finished todo, as in failures 1 and 2.
2. A command must exist in the repository at bind time (refuse), or only warn. Recommended: refuse at bind, warn before.
3. Verdict-only checks on bound todos replace the "separate unbound todo" rule. Recommended: yes.
4. sb's train `metadata.sb.spec.check` stays train-only, registered with the ledger as a `runner: "sb"` check whose phase the ledger derives from the server's result. Recommended: yes (no train schema change; the close guard's 4th reader goes away).
5. Worktree path and merged state on the binding record, for cleanup at wrap. The sb main raised it as pending your go.
6. A launch with `item` whose check fails validation is refused before any pane or capacity slot (reverses sb 0.83.0 "no dispatch gate on bookkeeping" for that case only). Recommended: yes; a launch without a check, or with a verdict-only check, is never refused.
7. A child's witnessed run of the parent item's own commands, on the same bound head, counts for the parent (the ledger holds the witness entry; relayed claims still never count). Recommended: yes; it removes running the same check twice.

## Open

anchorloop main, 2026-12-10: taken. Required check keyed on commits at completion; only `commands[]` lock (`setup[]` editable, `verdicts[]` add-only); red runs on any commit between `start` and the head; nested answers 1–3 folded into the sections above; answer 4 is Boss decision 7, with the anchorloop Delegation change noted in its section. Both mains signed off on this text.

- sb main: the "Which todos need a check" rule makes a check required on a branch-bound todo. sb binds a todo to a branch at `subagent item` for planning and research children too (worktree as cwd). Bind should require a check only when the child is a writer (role `worker`), or the rule should key on "has commits to show" at completion, not on binding. Proposed: key on commits; a bound todo whose branch gained no commits completes without a check.
- sb main: Phases say `draft → locked` on bind *or* `in_progress`. A main often marks in_progress before it knows the covering test files; with one re-anchor allowed that is fine, but say explicitly that `setup[]` and `verdicts[]` stay editable after locking (only `commands[]` lock).
- sb main: the red run for `new[]` must be allowed on a commit before the fix (the red-test commit), not only on the bound head; otherwise a worker that commits test and fix separately cannot show red on the locked branch. Proposed: red counts on any ancestor of the bound head that contains the new command's test file.

- sb main, on the nested ledger (answers to the anchorloop main's three questions):
  1. **Who writes `parent`.** One writer: the ledger, in the child, at session start. sb supplies the value and never writes the child's list itself: at a launch with `item`, sb passes `PI_SUBAGENT_PARENT_ITEM` (the parent's `<session8>#<id>` / uid) beside the `PI_SUBAGENT_*` variables it already sets (`PI_SUBAGENT_ID`, `PI_SUBAGENT_SESSION`, `PI_SUBAGENT_NAME`), and the brief header (sb section) shows the same item as text. The ledger reads the variable once, writes `parent`, and renders the header from the parent's list (read-only lookup by uid), so a later edit of the parent's check shows in the child too, never a stale copy. Resume (`subagent_resume item`) passes the variable again; the ledger keeps the first `parent` and refuses a different one.
  2. **Duplication in sb today: none.** sb's widget lists child runs (name, state, model), not child todos; the board line and tower boards are derived from each main's own todos only; subagent sessions are not mains and get no board line. The rollup `child: 3/5, shown` should be rendered by the ledger on the parent item and read by sb's widget from there, so sb adds no second rollup.
  3. **"A child doing the whole item creates no todos": agree, with one rule for writers.** sb workers today create a todo list from the brief because the coding skill asks for one at 3+ steps, and that list often restates the item (duplication the boss names). Rule: a child creates todos only to subdivide (2+ smaller steps it will mark off), with checks that cover only those steps or none; the parent item's check stays the one done-check and appears only as the header. sb's brief header says so in one line, so workers stop restating the item.
  4. **One change to "witnesses stay with their session" (recommended, Boss decision 7):** a child's witnessed run of the parent's own `commands[]` on the bound head counts for the parent item, because the ledger holds that witness entry itself (not a relayed claim) and the head is the same SHA. The parent then reruns nothing unless the head moved. This removes the double run the boss questioned on 12/10 (「真的有必要跑這麼繁重的測試？」); relayed text claims still never count.
