/**
 * The parent's side of the rollup files (CONTRACT.md, Nested ledger): `<agentDir>/todo-ledger/rollup/<parentUid>/<childSessionId>.json`,
 * one per child launched on the todo, each written by that child's ledger alone. The parent lists the directory of a todo's uid, keeps
 * the files whose `parent.session` is its own session file, and shows them as one line on the todo. Reads are synchronous and cached by
 * the directory's modification time, which every write changes (an atomic rename), so a widget redraw reads no file again.
 * This module stays free of git and the check code, so the widget can load it.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Task } from "../tool/types.ts";

/** `<agentDir>/todo-ledger/rollup`, where `PI_CODING_AGENT_DIR` names the agent directory when set, as pi reads it. */
export function rollupRoot(): string {
	const dir = process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=$|[\\/])/, homedir()) || join(homedir(), ".pi", "agent");
	return join(resolve(dir), "todo-ledger", "rollup");
}

export const PHASES = ["none", "draft", "locked", "armed", "shown"] as const;

/** One rollup file. */
export interface Rollup {
	v: 1;
	parent: { session: string; item: string };
	/** The child's run id (`PI_SUBAGENT_ID`), or null. */
	run: string | null;
	done: number;
	total: number;
	phase: (typeof PHASES)[number];
	head: string | null;
	at: string;
}

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const count = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

export function isRollup(x: unknown): x is Rollup {
	return record(x) && x.v === 1 && record(x.parent) && typeof x.parent.session === "string" && typeof x.parent.item === "string" &&
		(x.run === null || typeof x.run === "string") && count(x.done) && count(x.total) && (PHASES as readonly unknown[]).includes(x.phase) &&
		(x.head === null || (typeof x.head === "string" && /^[0-9a-f]{40,64}$/.test(x.head))) && typeof x.at === "string";
}

/** Session files by session id, noted at session start: whose rollups a session's todos show. */
const files = new Map<string, string>();
export const noteSessionFile = (session: string, file: string | undefined) => (file ? files.set(session, resolve(file)) : files.delete(session));
export const sessionFileOf = (session: string) => files.get(session);

/** A child's rollup and the session id its file is named after. */
export interface ChildRollup extends Rollup {
	child: string;
}

const dirs = new Map<string, { at: number; mtimeMs?: number; all: ChildRollup[] }>();
const PANEL_STAT_MS = 1000;

/** A local publish or cleanup is already known to have changed the directory. */
export const invalidateRollups = (dir: string) => dirs.delete(dir);

/** The panel probes once a second even for a missing directory. Explicit reads still check the directory immediately. */
function allOf(uid: string, fresh: boolean): ChildRollup[] {
	const dir = join(rollupRoot(), uid);
	const known = dirs.get(dir), at = Date.now();
	if (!fresh && known && at >= known.at && at - known.at < PANEL_STAT_MS) return known.all;
	let mtimeMs: number;
	try {
		mtimeMs = statSync(dir).mtimeMs;
	} catch {
		dirs.set(dir, { at, all: [] });
		return [];
	}
	if (known?.mtimeMs === mtimeMs) {
		known.at = at;
		return known.all;
	}
	const all: ChildRollup[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		names = [];
	}
	for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
		try {
			const data = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
			if (isRollup(data)) all.push({ ...data, child: name.slice(0, -".json".length) });
		} catch {
			// A file removed or half-written by hand: skip it.
		}
	}
	dirs.set(dir, { at, mtimeMs, all });
	return all;
}

/** The rollups of `task`'s children, for session `session`: files whose `parent.session` is another session's are left out. */
export function rollupsOf(session: string, task: Task, fresh = true): ChildRollup[] {
	const own = files.get(session);
	if (!own || typeof task.uid !== "string") return [];
	return allOf(task.uid, fresh).filter((r) => resolve(r.parent.session) === own);
}

/** One line for `task`'s children: `child: 3/5, shown`, or `children: 3/5 shown, 0/0 armed`; `undefined` when it has none. */
export function rollupLabel(session: string, task: Task, fresh = false): string | undefined {
	const kids = rollupsOf(session, task, fresh);
	if (!kids.length) return undefined;
	if (kids.length === 1) return `child: ${kids[0].done}/${kids[0].total}, ${kids[0].phase}`;
	return `children: ${kids.map((k) => `${k.done}/${k.total} ${k.phase}`).join(", ")}`;
}
