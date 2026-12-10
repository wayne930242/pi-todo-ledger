# Todo checks and the nested ledger

Status: draft, written jointly by the anchorloop main (01a25f44) and the sb main (01a217e6); each section names its owner. Not approved.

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

### Which todos need a check

- **Required:** a todo bound to a branch (it has commits to show), and a checkpoint or join todo.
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
- **Witnesses stay with their session.** A child's run never satisfies the parent's check (relayed results do not count); the expanded read shows which head the child showed green, so the parent runs its own check there.
- A child that launches its own subagents nests again; each level sees its parent item as a header and reads lower levels only on demand.
- sb's board keeps its cross-device rule (allies see only "<who> (done/total)").

## Ledger section (owner: anchorloop main drafts, ledger maintainer approves)

- Schema: `check` on `Task`, `parent` on the snapshot; `anchor` rendered from `check`.
- Validation at set and bind; rendered instructions on set, bind, and `get`.
- Witness matcher unchanged, reading `check.commands` instead of parsing `anchor`.
- Phase derivation and completion rule above.
- Events: `todo:changed` carries the phase so readers need not derive it.

## sb section (owner: sb main)

From the sb main's reply, 2026-12-10, to be expanded by the sb main:

- sb owns binding only (`subagent item`, owner binding). At bind it calls the ledger's validator and returns its refusal or its rendered instructions; today sb binds first and the ledger refuses at close.
- sb copies the rendered instructions into the child's brief header itself; mains stop writing the format in prose.
- sb preflight's "no anchor" and "command set after binding" move into the ledger validator; sb relays the result.
- The heavy-slot wrapper prints sb lines to stderr; the witness ignores them.
- `metadata.sb.spec.check` (train checks: `run`, `git`, `report`, `notice`): <sb main: keep as train-only, or map onto `check`?>
- Binding record also carries the worktree path and the branch's merged state for cleanup at wrap (pending the boss).

## anchorloop section (owner: anchorloop main)

- The skill drops the witnessed-run format and keeps judgment: what to check, red first, gate changes, separate claims, covering the diff.
- The close guard reads `check` and the phase from the ledger; it stops parsing labelled lines and code spans for todos, and keeps the labelled-line reading only for work outside any todo.
- `coding` names covering test files at set time; the full suite goes in a separate release or checkpoint todo (the boss, 2026-12-10: 「真的有必要跑這麼繁重的測試？」).

## Migration

- An existing string `anchor` is read once into `check`: each command part becomes a `commands[]` entry, the rest becomes one `other` verdict. An anchor with no command part becomes verdict-only and never blocks binding.
- Flow templates gain `setup:`, `commands:`, `verdicts:` per step; `anchor:` keeps working for one release with a warning.
- The contract stays version 1: `check` and `parent` are additive, `anchor` stays a string.

## Boss decisions

1. Re-anchor once, recorded, after locking and before the first witnessed run (today: never after the first command part). Recommended: yes; the alternative is deleting a finished todo, as in failures 1 and 2.
2. A command must exist in the repository at bind time (refuse), or only warn. Recommended: refuse at bind, warn before.
3. Verdict-only checks on bound todos replace the "separate unbound todo" rule. Recommended: yes.
4. sb's train `metadata.sb.spec.check` folds into `check`, or stays separate for trains. Recommended: decide after the sb main's section.
5. Worktree path and merged state on the binding record, for cleanup at wrap. The sb main raised it as pending your go.
