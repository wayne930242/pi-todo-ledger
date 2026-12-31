# Changelog

## Unreleased

`todo update` with `append: true` adds a paragraph to the description instead of replacing it.
`todo` now names fields the action does not accept and refuses the call without changing the list.

`create` and `update` warn when a small task names a whole test suite instead of the tests that cover it.

## 0.28.1

The task list uses much less processor time while an agent is idle.
Its clocks are redrawn every ten seconds instead of every second, and a change of a task still shows at once.
Looking up the commits of several tasks in one repository starts git once instead of once or twice per task.

## 0.28.0

`todo` keeps the common calls, checks and wait links in its description.
For details, use `action: "help"` with an optional `topic`, such as `check` or `move`.
A wait written as `monitor <uuid>` or with `AND` between links now gets a correction instead of a saved wait that never wakes.

On hosts with tool search, `flow` loads on demand.
Reading a skill, rule or playbook that instructs the agent to call `flow` makes it available for the next call.

## 0.27.0

A question that a main on an unattended computer sent to you can now stand in `waitsOn` as `wait:` and its 12-character id, beside cars, trains and todos.
The todo waits until sb reports the answer, and only that link is cleared then.
This needs pi-straw-boss 0.197.0 or later.

## 0.26.0

When you answer a wait card somewhere else, the answer is now written on the todo that waited for it, even if its tab is idle, and the wait on that card ends.
Other waits on the same todo stay. A wait written as a sentence also stays, since it may name more than the card.
This needs pi-straw-boss 0.194.0 or later.

在別處回答等待卡後，答案會直接寫進等它的那筆待辦，分頁閒置時也一樣，並解除對這張卡的等待。
同一筆待辦的其他等待會保留。用一整句話寫的等待也會保留，因為它等的可能不只這張卡。
需要 pi-straw-boss 0.194.0 以上。

## 0.25.0

The steps for showing a new test failing after its fix now begin with committing your other work, which they could overwrite.
They also cover a fix in several commits and a fix that came in by a merge.
A mistyped command that the shell could not find can still be corrected once, and the refusal names its exit code.
A plain `list` and `/todos` now show the open todos and only the number of completed ones.
`list` with `status: "completed"`, or `/todos all`, still shows them.

補證新測試會失敗的步驟，現在會先請你提交手上的其他工作，避免被蓋掉。
步驟也涵蓋分成幾個提交的修正，以及用合併帶進來的修正。
打錯、shell 找不到的指令仍可更正一次；拒絕結案的說明會寫出它的結束代碼。
`list` 和 `/todos` 現在只列未完成的待辦，已完成的只顯示數量。
要看已完成的，用 `list` 加 `status: "completed"`，或輸入 `/todos all`。

## 0.24.1

Carrying a passed check over a merge now also works in large repositories, whose file list is over 1 MiB. Before, such a check always had to run again.

檔案清單超過 1 MiB 的大型儲存庫，合併後也能沿用已經通過的檢查。以前在這種儲存庫一律要重跑。

## 0.24.0

A passed check stays passed after you merge the base branch, when the project's own analyzer shows that nothing the check reads has changed.
Before, any merge meant running every check again. A merge of another branch still does.
Your analyzer must compare the two trees (`git diff-tree -r`), not list commits.

合併主線之後，已經通過的檢查可以沿用，前提是專案自己的分析程式確認檢查會讀到的內容都沒有變。
以前只要合併過，每一項都得重跑。合併其他分支時仍然要重跑。
分析程式必須比較前後兩份內容（`git diff-tree -r`），不能只列出提交。

## 0.23.1

A todo bound to its branch after the fix can now be finished: the refusal says step by step how to show its new test failing.
A command the shell could not run or find (exit 126 or 127) no longer counts as that failing test.

待辦在修正之後才綁定分支時，現在也能結案：系統拒絕結案時，會一步一步說明怎麼證明新測試在修正前會失敗。
指令無法執行或找不到（結束代碼 126 或 127）時，不再算成測試失敗。

## 0.23.0

An extension can now close a todo as handed over, for example when a merge train takes the branch as a car.
The list shows it as `handed over` with the train and car, and claims no passing check.
If the car comes back, the extension reopens the same todo with the reason.
Tasks blocked by a handed-over todo stay blocked until the car lands.

Extensions can also clear a wait on something that has happened, and create one follow-up todo linked to where it came from.
These requests can arrive in any order, and repeating one changes nothing.
The `todo` tool itself cannot hand a todo over.
Ledger 0.22.2 reads a handed-over todo as `completed`.

擴充套件現在可以把待辦標成「已交車」，例如合併列車收下分支的時候。
清單會顯示「已交車」和列車、車廂，不會宣稱檢查已通過。
車廂被退回時，擴充套件會重新開啟同一個待辦，並附上原因。
被這個待辦擋住的工作，要等車廂落地才能開始。

等待的事情發生後，擴充套件可以清除待辦上的等待標記，也可以建立一個後續待辦，並註明來源。
這些請求不論先後送達，結果都一樣，重複送出也不會再改動清單。
`todo` 工具本身不能把待辦標成已交車。
0.22.2 版會把已交車的待辦讀成 `completed`。

## 0.22.2

After a session has claimed the ledger, reopening that session in another pane no longer leaves the task list read-only.
Only one session can write to the file at a time.

工作階段接手帳本後，從另一個窗格重新開啟同一個工作階段，就能繼續編輯待辦清單。
同一時間仍只允許一個工作階段寫入檔案。

## 0.22.1

`import` with `session` now reads the session file in chunks, so a file of 2 GB or more no longer fails with `Invalid string length`.
It restores the same list as before: the newest checkpoint on the session's current branch, plus the changes after it.
A single line longer than Node's string limit still cannot be read.

用 `import` 搭配 `session` 匯入時，現在會分段讀取工作階段檔案，2 GB 以上的檔案不再出現 `Invalid string length` 錯誤。
還原的清單與先前相同：取目前分支上最新的檢查點，再套用之後的變更。
若單獨一行就超過 Node 的字串長度上限，仍然無法讀取。

## 0.22.0

Use `before: 1` on `create` or `update` to put an open task before #1 without changing its id.
For a batch, set `before` once for the whole batch.
The list shows open prerequisites first and restores their saved positions when the dependencies go away.

A replacement session keeps the saved order and checks each task against its own evidence.
Moving selected tasks to a different list appends them in source id order.

在 `create` 或 `update` 指定 `before: 1`，就能把尚未完成的待辦排到編號 1 的待辦前面，原有編號不變。
批次新增時，整批只要指定一次 `before`。
清單會把要先完成的待辦排在前面，解除相依關係後就恢復原來指定的順序。

新的工作階段接手帳本時，會保留指定的順序，並逐項核對驗證紀錄。
若把選取的待辦移交到不同的清單，接收端會按原編號順序加到清單末尾。

## 0.21.0

After a fix, `get` and a fresh `todo:phase` query can show which checks still need to run.
An earlier pass counts only when the project's declared analyzer confirms that the change left that exact check unaffected.
`todo:attempt` identifies the call before it runs; it reports no result.

A controller can transfer the ledger to a replacement session with `todo-ledger:transfer`.
Confirm the ledger claim and receipt before resuming monitor delivery so the successor can record a late result against the original call.
Use `todo:waits` to read active waits and `monitor:<uuid>` or `loop:<uuid>` to refer to a job across sessions.

修正後，用 `get` 或在 `todo:phase` 查詢時指定 `fresh: true`，就能查看還有哪些檢查要跑。
只有專案指定的分析程式確認這次改動不影響同一條檢查指令，帳本才會沿用先前的通過紀錄。
`todo:attempt` 在執行前標明是哪一次呼叫，不代表執行結果。

控制程式可以用 `todo-ledger:transfer` 把帳本交給新的工作階段。
請先確認新工作階段已接手帳本並取得回執，再恢復傳送監控結果，讓帳本能把晚到的結果記在原來的呼叫上。
用 `todo:waits` 查詢目前等待中的待辦，並以 `monitor:<uuid>` 或 `loop:<uuid>` 跨工作階段指定同一個監控或排程。

## 0.20.0

Extensions can now check for move support with `todo:move-capable` without changing the list.
To move selected tasks, send `todo:move` with the entire source list in `expected`.
If even an unselected task has changed since the preview, the ledger refuses the move.

擴充套件現在可以用 `todo:move-capable` 確認帳本是否支援移交，不會改動清單。
要移交選取的待辦，請發出 `todo:move`，並在 `expected` 帶入預覽時的完整來源清單。
預覽後，即使只有未選取的待辦有變動，帳本也會拒絕這次移交。

## 0.19.0

An extension in the destination session can now emit `todo:import` to append a move file under the same checks as the `todo` tool.
The ledger returns the new local ids after it confirms the write.
If the call fails after the write, retry the same file on the same branch: `ids: []` confirms the earlier import without adding the tasks again.
The `waitsOn` help now lists the links pi-straw-boss accepts, including `todo:<uid>` and `car:<sha>` (7–40 hex digits).

目的會話中的擴充套件現在可以發出 `todo:import`，把移交檔裡的待辦加到清單，檢查規則與 `todo` 工具相同。
帳本確認寫入後，會回傳這批待辦在目的會話中的新編號。
若寫入後才收到失敗回覆，請在同一分支用原檔重試。
回覆中的 `ids: []` 表示上次已匯入，這次沒有重複新增。
`waitsOn` 的說明也列出 pi-straw-boss 接受的連結格式，包括 `todo:<uid>` 和 `car:<sha>`（7 至 40 位十六進位數字）。

## 0.18.0

**Upgrade journal readers before the writer.** Readers that only understand `todo/v1` will miss changes after the latest checkpoint.
Storage v2 writes a full `todo/v1` checkpoint followed by up to 31 `todo/delta-v1` entries containing only changed tasks and the current list header.
The writer starts a new checkpoint if a chain would span more than 4 MiB of the journal, including intervening messages.
Tool results keep the rows needed to display each call instead of a second copy of the list.
The ledger reads older sessions without rewriting them; live events and guards still receive full lists.

**請先更新讀取待辦紀錄的套件，再更新寫入端。** 只認得 `todo/v1` 的舊版工具會漏掉最近一份快照之後的變更。
新版在完整的 `todo/v1` 快照之後，最多連寫 31 筆 `todo/delta-v1`，每筆只記錄有變動的待辦和清單的基本資料。
從快照起算，連同中間的訊息若會超過 4 MiB，就改寫一份新快照。
工具回覆只保留顯示當次結果所需的資料，不再重存整份清單。
新版能直接讀取舊紀錄，不會改寫舊檔；即時事件和變更檢查仍使用完整清單。

## 0.17.0

- `todo:phase` on `pi.events` (contract v1, additive): a reply slot `{ v: 1, session, items, fresh?, out? }` whose `out` is a promise of `{ items: Record<uid, PhaseReport> }`. Each report gives the todo's phase, whether it is bound and its head, whether `update { status: "completed" }` would be accepted now, with the refusal as `reason`, and what blocks it, empty when completable: commands, `new` commands without their red run (both as stored), unrecorded verdicts, and a missing runner outcome. `completable` comes from the same function that judges a real completion, on the same runs, including those of children launched on the todo. Git reads are cached for a minute (`fresh: true` reads again); a git failure gives a reason, never a rejection. Unknown uids are left out; malformed requests and other versions get no `out`.

## 0.16.0

- Tasks gain an optional `check` (contract v1, additive): `setup`, `commands`, `verdicts` (`review`, `visual`, `acceptance`, `other`), `new` and a ledger-recorded `reanchor`. `anchor` is rendered from it, verdicts as `Review verdict: …` so a reader of version 1 takes a verdict-only anchor as prose. The `todo` tool takes `check` on `create`, each `tasks[]` item and `update`, and `verdict: { index, who, result, head?, at? }` on `update`.
- A string `anchor` reads as a check: command parts become `commands`, the rest one `other` verdict. A legacy anchor with commands completes as before; one with none is verdict-only. The first check set on a legacy anchor with commands makes its text's verdict gate, and the result names that gate change.
- Setting a check refuses entries that are not one command, and looks each command up in the repository by file reads (package.json scripts, Makefile targets, `./paths`). A bound todo is refused with the closest match; an unbound one gets a warning.
- Setting a check, recording a verdict and `get` show the check's instructions and its phase (`draft`, `locked`, `armed`, `shown`).
- Locking (bound or in progress) fixes `commands` and `new`, with one recorded re-anchor before their first witnessed run. `setup` stays editable. Verdicts may be added; removing one is allowed and named on the result as a gate change.
- A failing run of a `new` command, run alone on a clean checkout of any commit in the bound repository, is recorded as a `todo/witness-fail` entry. Its green counts only after such a run on a commit after the binding's start, up to the head.
- A monitor whose `MonitorCreate` command pi-straw-boss's heavy-slot guard rewrote after the ledger read it (`… heavy run … -- sh -c '<command>'`) is tied to its call and witnessed as the command the agent wrote. A command the ledger first sees in sb's `MonitorCreate` or `bash` wrapper form is not witnessed, and its result says why. Both forms are part of the contract.
- `todo:check` on `pi.events` (contract v1, additive): a launcher's request `{ v: 1, item, cwd, resume? }` gets `out` synchronously: the check's instructions and phase, `{ ok: true, phase: "none" }` without a check, or refusals naming the closest command the launch's repository has. It reads only files. A launch's result now carries the same instructions or refusal.
- Nested ledger (contract v1, additive): a child session launched on a todo reads `PI_SUBAGENT_PARENT_ITEM` and `PI_SUBAGENT_PARENT_SESSION` at session start and writes `parent: { session, item }` once on its snapshot; a resume naming another parent is refused with a note, and one variable alone links nothing. Its `list` and `get` open with the parent item, read-only from the parent's session file, and say that its own todos only subdivide the item.
- The child writes `<agentDir>/todo-ledger/rollup/<parentUid>/<childSessionId>.json` (`{ v, parent, run, done, total, phase, head, at }`) by atomic rename after each change of its list or witnessed runs. The parent's `list` and panel show one rollup line on the launched todo (`child: 3/5, shown`), and its `get` expands the child's todos, phases and witnessed runs from the child's session file. The parent removes its children's rollups when the todo completes or is deleted.
- A child's witnessed run of the parent todo's own check commands on the bound head, and its witnessed failing run of a `new` command, count for the parent's completion; the completion names the child session. Only child session files the launch hook recorded (new `todo/launch` entries on the launching session's branch) whose list links to that todo count, never paths written into `metadata.herdr`. Relayed claims still never count.
- A launch that binds a todo whose anchor names no command now says it reads as a verdict-only check, completed by recording that verdict, instead of asking for a command in backticks; a bound todo with no check is told it completes without one only while its branch gains no commits.
- Runner checks (contract v1, additive): `check: { runner: "sb", result: "metadata.sb.result" }` registers a check another runner runs, with no commands, setup or new (verdicts allowed). Its phase follows the outcome at `result`: `passed` (on the bound head when it names one) shows it, `void` keeps it locked, otherwise it is armed. Its instructions say "run by sb"; `todo:check` answers for it; a bound one completes on the passed outcome on the head or by the merged-branch rules, and a void outcome by the void rule.
  A runner's result path must point below `metadata.<runner>`; setting a check with another namespace's path is refused.
- `todo:changed` carries `phases: Record<uid, Phase>` for the tasks each change touched (every task of a restored list), published after the phase reads, in commit order. The payload is now explicitly open for extension: readers ignore unknown keys, and `v` is its only version field.
- `list` and `get` show a bound todo's branch state (`unpushed`, `pushed`, `merged into <base>`, `deleted`), read lazily with the five-second git limit and cached for a minute. `todo:branches` (a reply slot whose `out` is a promise) gives pi-straw-boss's wrap each bound todo's state and, for a completed todo whose branch merged and is shared with no open todo, the exact `git -C <repo> worktree remove <path>` and `git -C <repo> branch -d <ref>` lines in `cleanup`.
  Open todos in any session of this process protect their branch and worktree. Cleanup omits `worktree remove` when git cannot confirm the worktree is still on its recorded branch.
- Flow template steps take `setup:`, `commands:` and `verdicts:`, which expand into the todo's `check`. A step's `anchor:` still works for this release; an expansion that uses it carries a `Flow warning:` line. A command that its params render into more than one command is refused.
- A parent reads its children's session files incrementally: only the bytes appended since its last read, parsing only the header and ledger entries, and from the start when the bytes before that point changed (review R3C-F002).
- Behaviour change for bound todos: a check completes only once its commands are green on the head, its `new` commands were seen failing and its verdicts are recorded as passing, or by the merged-branch rules. A verdict-only check, including a prose anchor, completes on its recorded verdicts and no longer needs a separate unbound todo. A bound todo with no check completes while its branch has no commits since the launch's start.

## 0.15.0

- Set `git config --local pi-todo-ledger.base develop` in a repository to check whether a bound branch merged into `origin/develop`, even after the branch was deleted.
  Repositories without the setting keep their existing merge base order.

## 0.14.3

- A literal HEAD pin can precede one declared check such as `uv run pytest tests/x` or `dotnet test App.Tests`.
  Batches of two or more checks still require `npm` or `pnpm` at every step.
- When a check is not witnessed, the note identifies the rejected step and says which shell or anchor rule it failed.

## 0.14.2

- A bound todo can close without passing evidence when the completing update sets `metadata.void` to `{ "why": "…" }` or `metadata.sb.result.outcome` to `"void"`. A void marker beside another `metadata.sb.result.outcome` is refused.
- `metadata.void` is now a ledger-owned namespace: an existing todo holding another value there must drop it before its next update.

## 0.14.1

- A witnessed pass for every anchor command on the bound head now suffices without a duplicate `evidence` entry. An old worker report neither satisfies the guard nor blocks a later witnessed pass. The completion names checks from the commit it accepted.
- Bash and MonitorCreate can witness a fail-fast batch of declared `npm` or `pnpm` checks joined by `&&`, optionally preceded by a literal `git rev-parse HEAD` equality check. A failed batch proves none of its checks; pipes and arbitrary shell wrappers still do not count.
- Bash and MonitorCreate now explain when shell syntax prevents a named check from being witnessed. Switch commits first, then run the check without a pipe; a clean detached worktree at the bound head counts.

## 0.14.0

- A todo bound to a branch completes only on evidence the session ran itself.
  While a bound todo is open, the ledger records a `todo/witness` entry for each `bash` call, and each `MonitorCreate` monitor (pi-loop-monitor) for long checks, that the session runs in a checkout of a bound branch at its head, that ends with exit 0, whose checkout has no uncommitted change and no untracked file (ignored files aside) when it starts, and whose head is unmoved and tracked files unchanged when it ends; new untracked output of the run itself, such as a coverage report, is allowed. Only a run of an open bound todo's anchor command is considered, so other commands read no git. A monitor is tied to its `MonitorCreate` call only when that call is the one pending on its command. The checkout is the session's directory (the pi process's for a monitor) or the one a single leading `cd <dir> &&` names. Runs elsewhere record nothing.
  A passing evidence entry counts only when such a run matches it: the same command (whitespace aside, with or without the leading `cd` and trailing redirections), on the commit its `sha` names.
  The run must be an anchor command alone, optionally with extra arguments other than `--help`, `-h` and `--version`: no chain, pipe, expansion, comment, function or alias. Each command of an anchor needs its own run on the same commit.
  See [CONTRACT.md](CONTRACT.md#witnessed-runs-todowitness), which lists the run forms that count and those that do not.
- A bound todo's anchor must name its check as commands in code spans, one command per span: a path (`` `./check.sh` ``), or a lower-case name with at least one argument (`` `npm test` ``). `` `feat/x` ``, `` `package.json` `` and one-word spans such as `` `main` `` or `` `true` `` are no command and never block completion. A bound todo whose anchor names none cannot complete; a non-command check, such as a visual check or the boss's acceptance, goes in a separate todo that is not bound. Nothing is looked up on `PATH`.
- While a bound todo is open, its anchor's commands cannot change, except that an anchor with none may gain them once, which the update's result reports; a launch that binds such a todo warns the launcher. A completion is judged against the anchor as it stood before the completing call.
- The merged and deleted-branch exemptions, and a launch's rebinding of a merged branch, count only witnessed commits of the branch's own work.
- The ledger owns `metadata.witnessed`: a `todo` call or import that sets it is refused.
- A refused completion says to run the anchor in this session on the head, alone and on a clean checkout, that relayed results do not count, and that long checks go under `MonitorCreate`. When evidence on the head exists, it says why it was not witnessed. A completed bound todo's result lists the witnessed runs (command, commit, checkout) that tested it. A launch that keeps a binding says the launching session must have witnessed the tested commit.
- Behaviour change: hand-written evidence, a failed run, a run on an older head, in another checkout or with uncommitted changes or untracked files, a piped, chained or wrapped run, and a run another session made (a worker's, relayed by its coordinator, or one copied into a fork) no longer complete a bound todo, and neither does any run for a bound todo whose anchor names no command in backticks. Todos without a binding are unaffected.

## 0.13.0

- A todo can be bound to a git branch in `metadata.boundBranch` (`{ repo, ref, base?, worktree?, start? }`), a namespace the ledger owns.
  A `subagent` launch with an `item` binds it when its `cwd` is a linked worktree on a named branch and not the launching session's own checkout, and records the branch's head as `start`; an agent can also bind a todo by hand, without a `start`.
  A later launch onto another branch rebinds the todo, with a new `start`, only when its branch no longer exists or is merged with a tested commit of its own work; otherwise the launch's result names the branch kept. A launch onto the same branch keeps the binding.
- A bound todo completes only on a passing evidence entry whose `sha` names the branch's current head, recorded earlier or in the completing call.
  Otherwise the completion is refused, naming the todo, the branch, its head sha and the evidence shas seen, and telling the agent to run the anchor on the head and record it.
  A launched branch that is merged into its base, or deleted after a merge, completes without evidence on its head only when the base holds a tested commit of its own work: one that descends from `start`, which must resolve in the bound repository. A binding made by hand gets no exemption.
  A branch deleted after a squash or rebase merge is refused with the `git branch` command that restores it at its last head.
  A repository that cannot be read, a git command that times out, is killed or does not know a commit, and a missing branch are refused with the reason. There is no force flag, and deleting the todo stays allowed.
- While a bound todo is open, a `todo` call cannot remove its binding or change its `ref`, `base` or `start`; `repo` may move to another clone only when the bound repository cannot be read. A `base` naming the branch itself or its remote-tracking ref is refused.
  See [CONTRACT.md](CONTRACT.md#branch-binding-metadataboundbranch).
- Behaviour change: a todo launched into a worktree (as `subagent` with `item` and a worktree `cwd`) can no longer be completed on evidence from an older commit or with no evidence. Todos without a binding are unaffected.

## 0.12.1

- A failed move or move-file import no longer truncates the session journal if it grew during the append: those bytes could belong to another writer.
  The error reports why the append failed and why the ledger left the journal alone; repair the journal and restart pi before making further ledger writes in that session.
  A failed append that leaves the journal tail unchanged can still be retried.

## 0.12.0

- Move selected todos across sessions, including separate pi processes, with `move` on the source and `import` with `append: true` on the destination.
  The destination keeps its existing tasks, renumbers the arrivals and their dependencies, and records their old ids without changing their uids or evidence.
  Re-importing the file does not duplicate tasks, even after `clear`.
- Source `list` shows where and when a todo moved; the panel and close guard treat it as closed.
  A crossing dependency needs an explicit `dropBlockers` or a larger selection.
  See the [move contract](CONTRACT.md#move-selected-tasks) for validator and guard registration.

## 0.11.0

- New `flow` tool: expands a YAML flow template into chained todos, appended to the list in one write. Each todo carries its anchor, its `blockedBy` on the steps before it, and `metadata.flow` (`name`, `rev`, `step`, `key`, `auth`). Templates live in `~/.pi/agent/flows/<name>.yaml` and, in a project pi trusts, `<repo>/.pi/flows/<name>.yaml`; a host that cannot say whether it trusts the project gets no project templates. A name defined in two files is refused with both paths, and a broken file refuses only its own name. Without a name, `flow` lists the templates and their params; `dryRun` returns the todos without writing them. See [CONTRACT.md](CONTRACT.md#5-flow-templates).
- Nothing is written unless every check passes. The template is checked for unknown fields, undeclared placeholders, step ids and `after` edges, cycles, and anchors; the call for its params, each value matched in full against its pattern, and the quoted authorization when the template requires one; the list for an open run of the same flow and key. A key that renders blank is refused, in a dry run too.
- The append goes through the import write: change guards see one `create` with `params.action: "import"` and `params.flow`, so a guard that has not opted in to imports refuses it; namespace validators judge only the appended tasks. The ledger owns the `metadata.flow` namespace and checks its shape on every change.
- New dependency: `yaml` 2.9.1.

## 0.10.0

- When a bound subagent's run ends, the ledger records what it spent on its todo in `metadata.herdr.spend`: tokens, cost, wall time, runs, and models, summed over every run of the todo. A resume of the same session replaces that session's figures instead of counting them twice; a forked child's copy of its launcher's turns is not counted; an end is tied only to the todo its launch bound; the host's `subagent:run-end` event counts an end the model never read, once by its run id. A run with fallback models counts every spawned attempt (`attempts` on its end), the failed ones too. `todo get` shows a `spend:` line. The figures are an estimate from the child's transcript, not a bill. See [CONTRACT.md](CONTRACT.md#run-spend-metadataherdrspend).
- A fallback's final session file is recorded on its run (`metadata.herdr.runs[].also`), so a resume of the file the result names binds to the same todo and counts there.
- The event and the message of one run count once however many other runs of the todo end in between: the ledger keeps a proof of a half-counted run until its other half comes, or its pi process ends.
- Known limit: when Maestro fails to read a resumed run's summary as it delivers the end, it sends neither the message nor the host's event, and that end is not counted.
- The spend write is synchronous: it reads the list from the branch pi is on at that moment and appends in the same tick, so it never lands on a branch the session switched to. It waits only behind a `todo` call of the session already running or queued, and does not ask change guards, which are awaited: a spend write changes only `metadata.herdr` and records a run that already happened.

## 0.9.0

- With pi-straw-boss loaded, the panel shows the merge-train cars the session sent, under the todo whose ticket they carry (`🚂 1128c ▰▰▰▱▱▱▱ merge 12m · 等 1128b`), and the questions it asked that wait on you, under the todo they block (`⏸ 等你：要不要連同 ws04 一起部署？ 4m`). A car or question with no todo goes in a group: `其他車廂` / `Other cars`, `火車` / `Trains`, or `等你` / `Waiting on you`. They come from sb's `straw-boss:car-rows:v1` and `straw-boss:ask-rows:v1` probes; without sb nothing of them shows.
- A question goes under its todo only by the uid sb bound it with, so a todo that takes its id after `clear` is not marked blocked; a car's `<session8>#<id>` must carry this session's own prefix. An sb that sends neither the uid nor its session puts the row in its group. A compact row cuts a long question before its `+N`, never the count.
- They rank with the run rows under the row budget, and in compact mode share their todo's row, a question waiting on you first. The collapsed row counts the questions waiting on you. The panel looks for changes every 5 seconds, so a question shows while its dialog waits.
- Placing questions, and cars by `<session8>#<id>`, needs pi-straw-boss 0.116.2 or later, whose probes name their session. With an older sb, questions go in `等你` and only cars placed by uid go under their todo.

## 0.8.2

- Shortened `todo`'s instructions by describing each option once. Task actions, validation and saved snapshots are unchanged.

## 0.8.1

- Over the row budget, the panel ranks the rows: task rows in progress, then their live run rows, then the `Other workers` group, then open and completed tasks with no live run. A long list no longer pushes every worker off the panel: run rows stay under their todos and are claimed, so the host's Subagents box lists only the rest. Both views use the ranking; rows keep their tree or list order.
- Compact mode: when some live run would still get no row of its own, each task's runs share the task's row (`◐ #55 S3 地圖 tab… ⟶ coremaptab-ui · opus · 執行中 4m`), led by the most active run with `+N` for the rest, and `Other workers` takes one row in the same form. The task part is cut first on a narrow row. A painted compact row claims every run it stands for, so the Subagents box empties. When every run fits, the two-row layout stays.
- The full view's summary counts hidden tasks in progress apart from pending ones, as in `+63 more (54 completed, 1 in progress, 8 pending)`.

## 0.8.0

- `todo` `create` and `update` take `waitsOn` (what the task waits on, such as `trains to end`) and `until` (a future ISO time) to mark a task as waiting; `update` with `null` clears either. They write the `metadata.waitsOn` and `metadata.until` keys the panel, `/todos`, and tool results already show as `⏸`, so the `todo/v1` snapshot keeps its shape and older lists read as before.
- `until`, and a `metadata.until` already stored, follow the date rule pi-straw-boss reads: an ISO date or date-time with a `T` on a real calendar day. `2099-02-30` and `2099-12-01 09:00` are refused and mark no wait.
- Completing or deleting a task removes its wait mark; a namespace validator for a wait key runs only when the call sets that key or removes one the task had. A new prompt guideline tells the model to mark a task waiting instead of leaving it open without a word, and to clear both fields to end a wait early.

## 0.7.3

- Warn at startup if rpiv-todo is still installed or another extension provides a competing todo tool or command. The warning identifies the active tool and how to remove a configured package.
- Show runs bound to hidden tasks in Other workers with their task numbers, instead of leaving them in the host panel when there is room.

## 0.7.2

- Runs of this session that belong to no todo, such as a scout sent out on the side, now show on the panel as an `Other workers` group (`其他 worker` in zh-TW) after the tasks, in the same row format as bound runs. It is not a warning. With no todos, the panel shows its heading and the group.
- Tasks keep their rows first; the group gets the rows left, and runs that do not fit are counted in the summary row, such as `+5 待處理、2 worker`. The collapsed row counts them too. The panel claims only the group rows it paints, so the host's Subagents box keeps the rest. A run that gets bound later moves under its todo.

## 0.7.1

- The panel key (`collapseKey`, default `ctrl+shift+t`) now cycles focus view → full view → collapsed → focus view, starting from the configured `view`. The chosen state lasts for the session.
- A dim hint names the key and the next state at the end of the summary row, such as `+5 pending · ctrl+shift+t full` (`+5 待處理 · ctrl+shift+t 完整` in zh-TW). With nothing to summarize it takes a closing row when one is spare. It is cut first on a narrow row, and `"off"` shows none.

## 0.7.0

- The panel shows each live Herdr run beneath its todo. It claims only the run rows it displays, so the Subagents widget can still show runs the panel leaves out.
- Focus view is now the default: the panel lists work in progress and the next open tasks, then summarizes the rest. Set `view` to `"full"` to see the dependency tree instead.
- The panel omits an `activeForm` that repeats the task subject. Run rows distinguish idle and waiting runs once the host reports those states.

## 0.6.0

- A successful Herdr `subagent` launch with a todo `item` sets the task's owner to the full child name and records the run id in `metadata.herdr.id`. Worktree launches that return a pane id also set `metadata.herdr.pane`. Namespace validators and guards can refuse the assignment without undoing the launch.
- Use a stable uid or `<session8>#<id>` from the calling session. A pending assignment to a legacy task without a uid survives ordinary updates but not a list clear or branch replay. The `todo/v1` schema stays unchanged.

## 0.5.0

- `get`, `list`, `create`, and `update` print the task's stable `uid` for use as a subagent `item`. Tasks restored without a `uid` keep their numeric id only.
- The panel and `/todos` show owners as `@owner` and indent open tasks under their first unfinished blocker. A shared graph name appears once in the heading; for a mixed plan each root shows its own graph.
- Set `metadata.waitsOn` to a name or `metadata.until` to a future ISO time to show `⏸` and the reason in the panel, `/todos`, and tool results. Waiting is a display convention, not a new status.

## 0.4.0

- Tasks take an optional `graph`: `single-loop`, `fan-out/fan-in`, or `orchestrator-worker`, the work graph of the plan the task belongs to. `create` (single or each `tasks[]` item) and `update` set it, `update` with `graph: null` clears it, and any other value is refused with the three names. `get` shows it, and `list` groups open tasks by graph, then tasks without one, then closed tasks.
- A task whose `metadata.graph` holds one of the three names is read with that `graph` on replay and import. The metadata stays as it was; other values stay metadata only.
- `import` takes `session` instead of `path`: a full or unique-prefix session id, looked up in pi's session directories, or a session `.jsonl` path. It restores the newest `todo/v1` snapshot on that session's current branch, so a list survives a session that died without a handover file.

## 0.3.0

- New tasks keep the same `uid` when a branch is restored or a snapshot is imported. Older tasks without a `uid` remain valid.
- Snapshots now record their session. Import copies that session id to `origin.session` on each task.
- Evidence accepts an optional `ref` pointing to the tool call or child that ran the check.
