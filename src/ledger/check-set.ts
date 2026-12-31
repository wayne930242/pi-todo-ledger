/**
 * Judges a `todo` call that sets a check, before it commits: the commands it sets must exist in the repository (check-repo.ts). On a
 * todo bound to a branch a missing command refuses the call, naming the closest one; otherwise the result carries a warning line. Also
 * names what a change did to a locked check: a re-anchor, or a removed verdict (a gate change).
 */

import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task, TaskMutationParams } from "../tool/types.ts";
import type { Op } from "../state/state-reducer.ts";
import type { TaskState } from "../state/state.ts";
import { commandsOf, gainedVerdicts, removedVerdicts } from "./check.ts";
import { missingCommands } from "./check-repo.ts";
import { suiteWarnings } from "./check-suite.ts";
import { boundBranchOf } from "./head-evidence.ts";

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The tasks whose check this call set, with the task before it (none for a create). */
export function checksSet(op: Op, before: TaskState, after: TaskState, input: TaskMutationParams, includeLegacy = false): Array<{ prev?: Task; next: Task }> {
	const setsCheck = (item: Pick<TaskMutationParams, "check" | "anchor">) => item.check !== undefined || (includeLegacy && item.anchor !== undefined);
	if (op.kind === "create") {
		const given = Array.isArray(input.tasks) ? input.tasks.map(setsCheck) : op.taskIds.map(() => setsCheck(input));
		return op.taskIds.flatMap((id, i) => {
			const next = after.tasks.find((t) => t.id === id);
			return given[i] && next ? [{ next }] : [];
		});
	}
	if (op.kind === "update" && setsCheck(input)) {
		const next = after.tasks.find((t) => t.id === op.id);
		return next ? [{ prev: before.tasks.find((t) => t.id === op.id), next }] : [];
	}
	return [];
}

/** A refusal, or warnings for the result, for the commands a call set that the repository does not have. */
export function reviewCheckSet(op: Op, before: TaskState, after: TaskState, input: TaskMutationParams, cwd: string): { refusal?: string; notes: string[] } {
	const notes: string[] = [];
	for (const { prev, next } of checksSet(op, before, after, input, true)) {
		const commands = commandsOf(next) ?? [], previous = commandsOf(prev) ?? [];
		if (prev && sameSet(previous, commands)) continue;
		notes.push(...suiteWarnings(next, commands, previous));
		if (!next.check) continue; // A legacy anchor never opts into repository validation.
		const binding = boundBranchOf(next);
		const missing = missingCommands(commands, binding?.worktree ?? cwd);
		if (!missing.length) continue;
		const said = missing.map((m) => `"${m.command}" (${m.why}${m.closest ? `; closest: \`${m.closest}\`` : ""})`);
		if (binding) {
			return { refusal: sanitizeTerminalText(`#${next.id} is bound to branch ${binding.ref}: its check names commands its repository does not have: ${said.join("; ")}. Set the command the repository runs.`), notes };
		}
		notes.push(sanitizeTerminalText(`Todo check: #${next.id} names commands the repository does not have: ${said.join("; ")}. On a todo bound to a branch they are refused.`));
	}
	return { notes };
}

/**
 * Lines naming what an update did to a check: a recorded re-anchor; removed verdicts of a locked check, or verdicts read from a legacy
 * anchor's text that now gate (gate changes).
 */
export function checkChangeNotes(prev: Task | undefined, next: Task | undefined): string[] {
	if (!prev || !next?.check) return [];
	const notes: string[] = [];
	const reanchor = next.check.reanchor;
	if (reanchor && !prev.check?.reanchor) {
		notes.push(`#${next.id}: its check was re-anchored from ${reanchor.from.map((c) => `"${c}"`).join(", ")} to ${(next.check.commands ?? []).map((c) => `"${c}"`).join(", ")} (${reanchor.why}). This was its one re-anchor; its commands cannot change again while it is open.`);
	}
	const gained = gainedVerdicts(prev, next);
	if (gained.length) {
		notes.push(`#${next.id}: gate change: verdict ${gained.map((v) => `${v.kind} (${v.text})`).join(", ")}, read from its anchor's text, did not gate completion and now does: record it with update { id: ${next.id}, verdict: { index, who, result } }, or set check.verdicts without it.`);
	}
	const removed = removedVerdicts(prev, next);
	if (removed.length) {
		notes.push(`#${next.id}: gate change: verdict ${removed.map((v) => `${v.kind} (${v.text})`).join(", ")} removed from its locked check; it no longer gates completion.`);
	}
	return notes.map(sanitizeTerminalText);
}
