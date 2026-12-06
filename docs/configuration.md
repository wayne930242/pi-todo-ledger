# Configuration reference

Every option pi-todo-ledger reads, where the file lives, and exactly what
happens when a value is wrong.

## Repository integration branch

In a repository that merges work into `develop`, run:

```sh
git config --local pi-todo-ledger.base develop
```

Use the branch name on `origin`, without the remote prefix.
The ledger checks `refs/remotes/origin/develop` as last fetched; it does not fetch, consult local `develop`, or fall back to `main` if that ref is missing.
Git stores the setting in the clone's local config, shared by its linked worktrees; run the command inside a submodule to set its base independently of the parent repository.
The ledger does not read this key from the global Git config or the JSON file below.

A launch records the configured ref in `metadata.boundBranch.base`.
A binding without a recorded base reads the current setting when checked; a recorded base always wins.
An invalid branch name or a base naming the bound branch itself cannot prove a merge.
Use `git config --local --unset pi-todo-ledger.base` to restore the default (`origin/HEAD`, else `main`, else `master`) for bindings without a recorded base.

## Where the file lives

The config file is optional. The extension reads the first of these files that
exists:

1. `$XDG_CONFIG_HOME/pi-todo-ledger/config.json`, when `XDG_CONFIG_HOME` is set
   to an absolute path. A bare `~` or a leading `~/` is expanded first; a `~user`
   form is not expanded, so the variable is ignored.
2. `~/.config/pi-todo-ledger/config.json`.
3. `$XDG_CONFIG_HOME/rpiv-todo/config.json`, then `~/.config/rpiv-todo/config.json`:
   rpiv-todo's file, so settings carry over from rpiv-todo until you create a
   `pi-todo-ledger` one.

The first existing file wins even when it is malformed: you get a warning and
defaults, and the extension does **not** quietly read the next file instead.
No file means every default applies. Malformed JSON prints a
`pi-todo-ledger: invalid JSON at …` warning, and a JSON array or another
non-object value (`null`, a string, a number, a boolean) prints a
`… is not a JSON object` warning; both are treated as `{}`.

The extension never writes this file — you create and edit it yourself.

## Example

```json
{
  "maxWidgetLines": 8,
  "collapseKey": "alt+t",
  "view": "full",
  "guidance": {
    "promptSnippet": "Use the `todo` tool to track multi-step work before starting it.",
    "promptGuidelines": [
      "Create one task per discrete step.",
      "Mark a task in_progress while working on it; completed when done."
    ]
  }
}
```

## `view`

**Default `"focus"`.** How the overlay lays out the list.

- `"focus"` shows the tasks in progress with their worker runs, the next two
  open tasks (three when nothing is in progress), and one summary row for the
  rest, such as `+1 in progress, 5 pending, 2 completed`.
- `"full"` shows the whole dependency tree, as releases up to 0.6.0 did.
- Any other value, or none, means `"focus"`.
- Read fresh on every render, like `maxWidgetLines`, so no `/reload`.
- It sets the starting state only. The `collapseKey` shortcut then cycles
  focus → full → collapsed from there, and the chosen state holds for the rest
  of the session.

[overlay.md](./overlay.md#focus-view) describes both layouts.

## `maxWidgetLines`

**Default `12`.** The content-row budget for the overlay — the heading row and,
on overflow, the summary row both count against it. Only the trailing
blank spacer sits outside the budget, so `12` renders up to 13 terminal rows.

- Floor of `3`. A number below `3` falls back to the default.
- A non-number falls back to the default.
- No ceiling.
- Read fresh on every render, so a change takes effect on the next repaint —
  no `/reload`.
- Pi's tool-output expansion mode (`ctrl+o` by default) temporarily lifts
  this budget; collapsing restores it. In the full view that shows every task.
  The focus view keeps its selection and only stops cutting rows for space.

## `collapseKey`

**Default `"ctrl+shift+t"`.** The shortcut that cycles the overlay through
the focus view, the full view, and the collapsed state, in that order, starting
from `view`. Each state shows a dim hint with this key and the next state; see
[overlay.md](./overlay.md#switching-views).

The value is trimmed and lowercased, then matched against Pi's keybinding
grammar: zero or more distinct modifiers joined by `+`, then a base key.

| Part | Accepted |
| --- | --- |
| Modifiers | `ctrl`, `shift`, `alt`, `super` — each at most once |
| Base key | one printable character (`a`, `7`, `]`, `/`, …) |
| Base key | a named key: `escape`, `esc`, `enter`, `return`, `tab`, `space`, `backspace`, `delete`, `insert`, `clear`, `home`, `end`, `pageup`, `pagedown`, `up`, `down`, `left`, `right`, `f1`–`f12` |

Examples: `alt+o`, `ctrl+shift+t`, `super+alt+f5`.

- A missing, empty, blank, non-string, or ungrammatical value falls back to the
  default. The grammar is checked strictly on purpose: Pi takes the last `+`-part
  as the base key and ignores unknown parts, so a typo like `ctr+]` would
  otherwise capture every bare `]` keypress globally.
- `"off"` disables the feature: no shortcut is registered and no hint is shown.
- The binding is resolved **once at extension load**. After editing this value,
  run `/reload` to rebind; until you do, the old key stays active even though the
  panel's hint text (which is resolved per render) already shows the new one.

## Guidance

`guidance.promptSnippet` (string) and `guidance.promptGuidelines` (array of
strings) replace the prompt copy the `todo` tool advertises to the model. Both
are absent by default, in which case the built-in snippet and the nine built-in
guideline bullets are used.

- `promptSnippet` must be a non-empty string; an empty string or a wrong type
  falls back to the default.
- `promptGuidelines` must be a non-empty array of non-empty strings. A non-array,
  or an array containing an empty string, falls back to the default — the array
  is all-or-nothing, not merged item by item.
- Both are read at extension load, so `/reload` after editing them.

## Environment variables

| Variable | Effect |
| --- | --- |
| `XDG_CONFIG_HOME` | Relocates the config directory, as described above. |
| `HOME` | Anchors `~/.config` when `XDG_CONFIG_HOME` does not apply. |

pi-todo-ledger reads no environment variables of its own. If you have
[`@juicesharp/rpiv-i18n`](https://www.npmjs.com/package/@juicesharp/rpiv-i18n)
installed, that package has its own locale configuration and its own env-var
chain — see its README.
