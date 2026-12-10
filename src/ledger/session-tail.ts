/**
 * Reads another session's file on this device for the nested ledger (CONTRACT.md, Nested ledger): the newest `todo/v1` snapshot, by a
 * bounded read from the file's end (a child reads its parent item this way on each check, so it must stay cheap), and, on demand, a
 * child's whole ledger: its list and its own witnessed runs on its current branch. Both are synchronous file reads, cached by the
 * file's size and modification time, and run no process.
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { TodoSnapshotV1 } from "./contract.ts";
import { SNAPSHOT_ENTRY_TYPE } from "./contract.ts";
import { isSnapshotV1 } from "./schema.ts";
import { isWitness, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE, type Witness } from "./witness.ts";

/** How far back from the end the snapshot read looks; a list larger than this is not read. */
export const TAIL_LIMIT = 16 * 1024 * 1024;
const CHUNK = 256 * 1024;

type Stamp = { mtimeMs: number; size: number };
const stampOf = (file: string): Stamp | undefined => {
	try {
		const s = statSync(file);
		return s.isFile() ? { mtimeMs: s.mtimeMs, size: s.size } : undefined;
	} catch {
		return undefined;
	}
};
const same = (a: Stamp, b: Stamp) => a.mtimeMs === b.mtimeMs && a.size === b.size;

/** The newest line of `file`, read backwards, for which `pick` returns a value. */
function lastLine<T>(file: string, size: number, pick: (line: string) => T | undefined): T | undefined {
	const fd = openSync(file, "r");
	try {
		let pos = size;
		let carry = Buffer.alloc(0);
		while (pos > 0 && size - pos < TAIL_LIMIT) {
			const len = Math.min(CHUNK, pos);
			pos -= len;
			const chunk = Buffer.alloc(len);
			readSync(fd, chunk, 0, len, pos);
			const data = Buffer.concat([chunk, carry]);
			const nl = data.indexOf(10);
			// Before the file's start the first line may be partial: keep it for the next, earlier chunk.
			if (pos > 0 && nl < 0) {
				carry = data;
				continue;
			}
			const from = pos === 0 ? 0 : nl + 1;
			carry = data.subarray(0, from);
			const lines = data.subarray(from).toString("utf8").split("\n");
			for (let i = lines.length - 1; i >= 0; i--) {
				const found = lines[i].trim() ? pick(lines[i]) : undefined;
				if (found !== undefined) return found;
			}
		}
		return undefined;
	} finally {
		closeSync(fd);
	}
}

const tails = new Map<string, Stamp & { snapshot: TodoSnapshotV1 | undefined }>();

/** The newest valid `todo/v1` snapshot in session file `file`, or `undefined` when it has none (or cannot be read). */
export function latestSnapshot(file: string): TodoSnapshotV1 | undefined {
	const stamp = stampOf(file);
	if (!stamp) return undefined;
	const known = tails.get(file);
	if (known && same(known, stamp)) return known.snapshot;
	let snapshot: TodoSnapshotV1 | undefined;
	try {
		snapshot = lastLine(file, stamp.size, (line) => {
			if (!line.includes(SNAPSHOT_ENTRY_TYPE)) return undefined;
			try {
				const entry = JSON.parse(line) as { type?: string; customType?: string; data?: unknown };
				return entry.type === "custom" && entry.customType === SNAPSHOT_ENTRY_TYPE && isSnapshotV1(entry.data) ? entry.data : undefined;
			} catch {
				return undefined;
			}
		});
	} catch {
		snapshot = undefined;
	}
	tails.set(file, { ...stamp, snapshot });
	return snapshot;
}

/** A child session's ledger as its file holds it on its current branch. */
export interface SessionLedger {
	/** The session's id, from the file's header. */
	id: string;
	snapshot?: TodoSnapshotV1;
	/** Its own witnessed passing runs, oldest first. */
	runs: Witness[];
	/** Its own witnessed failing runs of `new` commands, oldest first. */
	fails: Witness[];
}

type Entry = { type?: string; id?: string; parentId?: string | null; customType?: string; data?: unknown };
const ledgers = new Map<string, Stamp & { ledger: SessionLedger | string }>();

/**
 * Session file `file` read whole: the newest snapshot and the session's own `todo/witness` and `todo/witness-fail` entries on the branch
 * that ends at its last entry. Entries a fork copied from another session (whose `data.session` is not this session's id) are left out.
 * Returns why it cannot be read instead.
 */
export function readSessionLedger(file: string): SessionLedger | string {
	const stamp = stampOf(file);
	if (!stamp) return `no session file ${file}`;
	const known = ledgers.get(file);
	if (known && same(known, stamp)) return known.ledger;
	let ledger: SessionLedger | string;
	try {
		const entries: Entry[] = [];
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				entries.push(JSON.parse(line) as Entry);
			} catch {
				// Pi skips a malformed line too.
			}
		}
		const header = entries.find((e) => e.type === "session");
		if (!header?.id) ledger = `${file} has no session header`;
		else {
			const byId = new Map(entries.filter((e) => e.id && e.type !== "session").map((e) => [e.id!, e]));
			const branch: Entry[] = [];
			const seen = new Set<string>();
			let cursor = [...byId.values()].at(-1);
			while (cursor && !seen.has(cursor.id!)) {
				seen.add(cursor.id!);
				branch.push(cursor);
				cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
			}
			branch.reverse();
			const own = (type: string) =>
				branch.flatMap((e) => (e.type === "custom" && e.customType === type && isWitness(e.data) && e.data.session === header.id ? [e.data] : []));
			const snapshot = branch.findLast((e) => e.type === "custom" && e.customType === SNAPSHOT_ENTRY_TYPE && isSnapshotV1(e.data))?.data as TodoSnapshotV1 | undefined;
			ledger = { id: header.id, ...(snapshot ? { snapshot } : {}), runs: own(WITNESS_ENTRY_TYPE), fails: own(WITNESS_FAIL_ENTRY_TYPE) };
		}
	} catch (error) {
		ledger = `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`;
	}
	ledgers.set(file, { ...stamp, ledger });
	return ledger;
}
