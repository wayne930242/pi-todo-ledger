/**
 * The child's side of the rollup files (rollup-read.ts) and the parent's cleanup. A child session linked to a parent todo writes its own
 * file after every change of its list or its witnessed runs, by an atomic rename: how many of its todos are done, and the parent check's
 * phase as the child's own witnessed runs stand (Boss decision 7: they count for the parent). A child with no todos writes `total: 0`.
 * When the parent todo completes or is deleted, the parent's ledger removes the files of its children that name its session.
 * The files stay on this device.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TaskState } from "../state/state.ts";
import { getState } from "../state/store.ts";
import { checkFacts } from "./check-status.ts";
import { impactsOn } from "./impact.ts";
import { parentTask, parentUid } from "./parent-link.ts";
import { invalidateRollups, isRollup, type Rollup, rollupRoot, sessionFileOf } from "./rollup-read.ts";
import { failuresOn, witnessesOn } from "./witness.ts";

type Manager = { getSessionId(): string; getBranch(): Iterable<unknown> };

/** What a session's rollup needs between its writes: its session manager (for its witnessed runs) and its run id. */
const sessions = new Map<string, { manager: Manager; run: string | null }>();
const chains = new Map<string, Promise<void>>();

export function noteRollupSession(session: string, manager: Manager, run: string | undefined): void {
	sessions.set(session, { manager, run: run?.trim() || null });
}

export function forgetRollupSession(session: string): void {
	sessions.delete(session);
	chains.delete(session);
}

/** What `session`'s rollup file says now, or `undefined` when its list links to no parent todo with a uid. */
async function rollupOf(session: string): Promise<{ uid: string; rollup: Rollup } | undefined> {
	const known = sessions.get(session);
	const state = getState(session);
	const link = state.parent;
	if (!known || !link) return undefined;
	const uid = parentUid(link);
	if (!uid) return undefined;
	const found = parentTask(link);
	// The parent's ledger removes the files of a todo that completed, was deleted or cleared: a later change of the child writes none
	// again, nor while the parent's list cannot be read.
	if (!("task" in found) || found.task.status === "completed" || found.task.status === "deleted") return undefined;
	const ctx = { sessionManager: known.manager };
	const facts = await checkFacts(found.task, witnessesOn(ctx), failuresOn(ctx), impactsOn(ctx));
	const tasks = state.tasks.filter((t) => t.status !== "deleted");
	return {
		uid,
		rollup: {
			v: 1, parent: { ...link }, run: known.run,
			done: tasks.filter((t) => t.status === "completed").length, total: tasks.length,
			phase: facts?.phase ?? "none", head: facts?.head ?? null, at: new Date().toISOString(),
		},
	};
}

/** Write `rollup` to its file by an atomic rename. */
function publish(uid: string, session: string, rollup: Rollup): void {
	const dir = join(rollupRoot(), uid);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, `${session}.json`);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(rollup)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
	invalidateRollups(dir);
}

/**
 * Write `session`'s rollup file, after the writes queued before it. A child whose list links to no parent writes nothing. A failure to
 * write costs only this update: the next change writes the file again.
 */
export function writeRollup(session: string): Promise<void> {
	if (!sessions.has(session) || !getState(session).parent) return Promise.resolve();
	const next = (chains.get(session) ?? Promise.resolve()).then(async () => {
		try {
			const out = await rollupOf(session);
			if (out) publish(out.uid, session, out.rollup);
		} catch (error) {
			console.warn(`[pi-todo-ledger] rollup not written: ${error instanceof Error ? error.message : String(error)}`);
		}
	});
	chains.set(session, next);
	return next;
}

const closed = (status: string | undefined) => status === undefined || status === "completed" || status === "deleted";

/**
 * Remove the rollups of the todos that a commit of `session` took from open to completed or deleted (a clear removes every todo): the
 * files of their children that name this session. Another session's files for the same uid stay.
 */
export function dropRollups(session: string, before: TaskState, after: TaskState): void {
	const own = sessionFileOf(session);
	if (!own) return;
	for (const task of before.tasks) {
		if (typeof task.uid !== "string" || closed(task.status)) continue;
		if (!closed(after.tasks.find((t) => t.uid === task.uid)?.status)) continue;
		const dir = join(rollupRoot(), task.uid);
		invalidateRollups(dir);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names.filter((n) => n.endsWith(".json"))) {
			try {
				const data = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
				if (isRollup(data) && resolve(data.parent.session) === own) unlinkSync(join(dir, name));
			} catch {
				// Gone already, or not a rollup: leave it.
			}
		}
		try {
			rmdirSync(dir);
		} catch {
			// Not empty: another session's files stay.
		}
	}
}
