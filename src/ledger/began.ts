/**
 * Where a todo's work began (CONTRACT.md, Start of work): `metadata.began`, the HEAD of the repository the session stood in when the todo
 * became `in_progress`. A main often writes the test and the fix first, and the launch that binds the todo to the branch comes later: a
 * red run made between the two counts on a commit after this one. Only the ledger writes it; imports, moves and rotations carry it.
 */

import type { TaskState } from "../state/state.ts";
import type { Task, TaskMutationParams } from "../tool/types.ts";
import { GitReadError, headAt } from "./git-branch.ts";

const BEGAN = "began";

export interface Began {
	/** The repository's shared git directory, one for all its worktrees. */
	repo: string;
	sha: string;
	at: string;
}

export function beganOf(task: Task): Began | undefined {
	const value = task.metadata?.[BEGAN] as Partial<Began> | null | undefined;
	return typeof value?.repo === "string" && /^[0-9a-f]{40,64}$/.test(String(value.sha)) ? (value as Began) : undefined;
}

export const setsBegan = (input: TaskMutationParams) => [input, ...(input.tasks ?? [])].some((spec) => spec.metadata && BEGAN in spec.metadata);

/** `after`, with the start of work on each todo this change makes, or brings, `in_progress`. One that began in this repository keeps its start. */
export async function markBegan(before: TaskState, after: TaskState, cwd: string): Promise<TaskState> {
	const was = new Map(before.tasks.map((t) => [t.id, t.status]));
	const starts = (t: Task) => t.status === "in_progress" && was.get(t.id) !== "in_progress";
	if (!after.tasks.some(starts)) return after;
	const here = await headAt(cwd).catch((error) => { if (!(error instanceof GitReadError)) throw error; });
	if (!here) return after;
	const began: Began = { repo: here.commonDir, sha: here.head, at: new Date().toISOString() };
	return { ...after, tasks: after.tasks.map((t) => (starts(t) && beganOf(t)?.repo !== began.repo ? { ...t, metadata: { ...t.metadata, [BEGAN]: began } } : t)) };
}
