/**
 * Reads another session's file on this device for the nested ledger (CONTRACT.md, Nested ledger): the newest `todo/v1` snapshot, by a
 * bounded read from the file's end (a child reads its parent item this way on each check, so it must stay cheap), and, on demand, a
 * child's whole ledger: its list and its own witnessed runs on its current branch, read incrementally (R3C-F002: a large child journal
 * must not stall a todo call). Both are synchronous file reads, cached by the file's size and modification time, and run no process.
 */

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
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

const snapshots = new Map<string, Stamp & { snapshot: TodoSnapshotV1 | undefined }>();

/** The newest valid `todo/v1` snapshot in session file `file`, or `undefined` when it has none (or cannot be read). */
export function latestSnapshot(file: string): TodoSnapshotV1 | undefined {
	const stamp = stampOf(file);
	if (!stamp) return undefined;
	const known = snapshots.get(file);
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
	snapshots.set(file, { ...stamp, snapshot });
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

/** What the incremental reads have cost so far: bytes read from journals, and lines parsed as JSON. */
export const tailStats = { bytes: 0, parsed: 0 };

/** One entry of a journal, kept small: its place in the tree, and its data only when it is a ledger entry. */
type Slim = { parentId: string | null; customType?: string; data?: unknown };

/** What the reads of one journal have gathered, up to `offset`, the end of its last complete line. */
interface Tail {
	ino: number;
	offset: number;
	/** The bytes just before `offset`: when they change, the file was rewritten and is read again from the start. */
	guard: Buffer;
	header?: string;
	entries: Map<string, Slim>;
	last?: string;
	stamp: Stamp;
	ledger: SessionLedger | string;
}

const GUARD_BYTES = 64;
const LEDGER_LINE = '"customType":"todo/';
const LEDGER_TYPES = new Set<string>([SNAPSHOT_ENTRY_TYPE, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE]);
/** pi writes an entry's `id` next to its `parentId`; a custom entry writes them after its data, others first. */
const PAIR = /"id":"((?:[^"\\]|\\.)*)","parentId":(?:null|"((?:[^"\\]|\\.)*)")/g;
const TYPE = /^\{"type":"([^"]+)"/;

const tails = new Map<string, Tail>();

/** Take one complete line into `tail`. Only the header, ledger entries, and a line whose id the cheap read cannot find are parsed. */
function take(tail: Tail, line: string): void {
	if (!line.trim()) return;
	const ledger = line.includes(LEDGER_LINE);
	if (ledger || line.includes('"type":"session"') || tail.header === undefined) {
		let entry: { type?: string; id?: string; parentId?: string | null; customType?: string; data?: unknown };
		try {
			tailStats.parsed++;
			entry = JSON.parse(line) as typeof entry;
		} catch {
			return; // Pi skips a malformed line too.
		}
		if (entry.type === "session") {
			if (typeof entry.id === "string" && tail.header === undefined) tail.header = entry.id;
			return;
		}
		if (typeof entry.id !== "string") return;
		const kept = entry.type === "custom" && typeof entry.customType === "string" && LEDGER_TYPES.has(entry.customType);
		tail.entries.set(entry.id, { parentId: entry.parentId ?? null, ...(kept ? { customType: entry.customType, data: entry.data } : {}) });
		tail.last = entry.id;
		return;
	}
	const type = TYPE.exec(line)?.[1];
	const pairs = [...line.matchAll(PAIR)];
	const pair = type === "custom" || type === "custom_message" ? pairs.at(-1) : pairs[0];
	if (!pair) {
		// No id where pi writes one: read the line whole, as before.
		let entry: { type?: string; id?: string; parentId?: string | null };
		try {
			tailStats.parsed++;
			entry = JSON.parse(line) as typeof entry;
		} catch {
			return;
		}
		if (entry.type === "session" || typeof entry.id !== "string") return;
		tail.entries.set(entry.id, { parentId: entry.parentId ?? null });
		tail.last = entry.id;
		return;
	}
	const unescape = (text: string) => JSON.parse(`"${text}"`) as string;
	const id = unescape(pair[1]);
	tail.entries.set(id, { parentId: pair[2] === undefined ? null : unescape(pair[2]) });
	tail.last = id;
}

/** Read `file` from `tail.offset` to `size`, taking each complete line; a line still being written waits for the next read. */
function readOn(tail: Tail, fd: number, size: number): void {
	let pos = tail.offset;
	let carry = Buffer.alloc(0);
	while (pos < size) {
		const len = Math.min(CHUNK, size - pos);
		const chunk = Buffer.alloc(len);
		const got = readSync(fd, chunk, 0, len, pos);
		if (got <= 0) break;
		tailStats.bytes += got;
		pos += got;
		const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, got)]) : chunk.subarray(0, got);
		const end = data.lastIndexOf(10);
		if (end < 0) {
			carry = data;
			continue;
		}
		for (const line of data.subarray(0, end).toString("utf8").split("\n")) take(tail, line);
		carry = data.subarray(end + 1);
		tail.offset = pos - carry.length;
	}
	const from = Math.max(0, tail.offset - GUARD_BYTES);
	tail.guard = Buffer.alloc(tail.offset - from);
	if (tail.guard.length) readSync(fd, tail.guard, 0, tail.guard.length, from);
}

/** Whether the bytes before `tail.offset` are still the ones the last read saw: the file grew by appends only. */
function appended(tail: Tail, fd: number, ino: number, size: number): boolean {
	if (tail.ino !== ino || size < tail.offset) return false;
	const now = Buffer.alloc(tail.guard.length);
	if (now.length) readSync(fd, now, 0, now.length, tail.offset - now.length);
	return now.equals(tail.guard);
}

/** The session ledger `tail` holds: its newest snapshot and own witnessed runs on the branch that ends at its last entry. */
function ledgerOf(file: string, tail: Tail): SessionLedger | string {
	if (!tail.header) return `${file} has no session header`;
	const branch: Slim[] = [];
	const seen = new Set<string>();
	let cursor = tail.last;
	while (cursor !== undefined && !seen.has(cursor)) {
		seen.add(cursor);
		const entry = tail.entries.get(cursor);
		if (!entry) break;
		if (entry.customType) branch.push(entry);
		cursor = entry.parentId ?? undefined;
	}
	branch.reverse();
	const header = tail.header;
	const own = (type: string) => branch.flatMap((e) => (e.customType === type && isWitness(e.data) && e.data.session === header ? [e.data] : []));
	const snapshot = branch.findLast((e) => e.customType === SNAPSHOT_ENTRY_TYPE && isSnapshotV1(e.data))?.data as TodoSnapshotV1 | undefined;
	return { id: header, ...(snapshot ? { snapshot } : {}), runs: own(WITNESS_ENTRY_TYPE), fails: own(WITNESS_FAIL_ENTRY_TYPE) };
}

/**
 * Session file `file`'s newest snapshot and the session's own `todo/witness` and `todo/witness-fail` entries on the branch that ends at
 * its last entry. Entries a fork copied from another session (whose `data.session` is not this session's id) are left out. The read is
 * bounded: an unchanged file is not read, a grown one only from where the last read stopped (unless the bytes before that point changed,
 * when it starts over), and only the header and ledger entries are parsed whole. Returns why it cannot be read instead.
 */
export function readSessionLedger(file: string): SessionLedger | string {
	const stamp = stampOf(file);
	if (!stamp) return `no session file ${file}`;
	const known = tails.get(file);
	if (known && same(known.stamp, stamp)) return known.ledger;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const { ino } = fstatSync(fd);
		const tail: Tail = known && appended(known, fd, ino, stamp.size) ? known : { ino, offset: 0, guard: Buffer.alloc(0), entries: new Map(), stamp, ledger: "" };
		readOn(tail, fd, stamp.size);
		tail.stamp = stamp;
		tail.ledger = ledgerOf(file, tail);
		tails.set(file, tail);
		return tail.ledger;
	} catch (error) {
		tails.delete(file);
		return `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
