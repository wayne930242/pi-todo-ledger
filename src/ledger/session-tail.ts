/**
 * Reads another session's file on this device for the nested ledger (CONTRACT.md, Nested ledger): the latest checkpoint and deltas, by a
 * bounded read from the file's end (a child reads its parent item this way on each check, so it must stay cheap), and, on demand, a
 * child's whole ledger: its list and its own witnessed runs on its current branch, read incrementally (R3C-F002: a large child journal
 * must not stall a todo call). Both are synchronous file reads, cached by the file's size and modification time, and run no process.
 */

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { DELTA_ENTRY_TYPE, type TodoSnapshotV1 } from "./contract.ts";
import { bindingReceipts } from "./launch-record.ts";
import { impactFacts, type ImpactFact } from "./impact.ts";
import { MAX_CHAIN_BYTES, replayChain, replayLedger } from "./delta.ts";
import { isWitness, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE, type Witness } from "./witness.ts";

/** How far back to look for the tip. Only a delta in this window can extend the read by one bounded chain. */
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

/** Follow only the last entry's ancestors. Stop at the byte budget, never at a checkpoint from an abandoned branch. */
function* tailBranch(file: string, size: number): Generator<Slim> {
	const fd = openSync(file, "r");
	try {
		let pos = size, limit = TAIL_LIMIT;
		let wanted: string | undefined;
		let carry = Buffer.alloc(0);
		while (pos > 0 && size - pos < limit) {
			const len = Math.min(CHUNK, pos);
			pos -= len;
			const chunk = Buffer.alloc(len);
			if (readSync(fd, chunk, 0, len, pos) !== len) return;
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
				const entry = parseLine(lines[i]);
				if (!entry || entry.type === "session" || (wanted !== undefined && wanted !== entry.id)) continue;
				// Output after a delta can push its checkpoint outside the tip window. Never extend recursively.
				if (entry.customType === DELTA_ENTRY_TYPE && size - pos <= TAIL_LIMIT) {
					limit = Math.max(limit, size - pos + MAX_CHAIN_BYTES);
				}
				yield entry;
				if (!entry.parentId) return;
				wanted = entry.parentId;
			}
		}
		return undefined;
	} finally {
		closeSync(fd);
	}
}

const snapshots = new Map<string, Stamp & { snapshot: TodoSnapshotV1 | undefined }>();

/** The newest reconstructable state in the bounded tail. A delta without its checkpoint is not a partial list. */
export function latestSnapshot(file: string): TodoSnapshotV1 | undefined {
	const stamp = stampOf(file);
	if (!stamp) return undefined;
	const known = snapshots.get(file);
	if (known && same(known, stamp)) return known.snapshot;
	let snapshot: TodoSnapshotV1 | undefined;
	try {
		snapshot = replayChain(tailBranch(file, stamp.size))?.head.snapshot;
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
	impacts: ImpactFact[];
	bindings: ReturnType<typeof bindingReceipts>;
}

/** What the incremental reads have cost so far: bytes read from journals, and lines parsed as JSON. */
export const tailStats = { bytes: 0, parsed: 0 };

/** One entry of a journal, kept small: its place in the tree, and its data only when it is a ledger entry. */
interface Slim { type?: string; id: string; parentId: string | null; customType?: string; data?: unknown }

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
const LEDGER_LINE = /"customType"\s*:\s*"todo\//;
/** pi writes an entry's `id` next to its `parentId`; a custom entry writes them after its data, others first. */
const PAIR = /"id":"((?:[^"\\]|\\.)*)","parentId":(?:null|"((?:[^"\\]|\\.)*)")/g;
const TYPE = /^\{"type":"([^"]+)"/;

const tails = new Map<string, Tail>();

/** Only parse the header, ledger entries and lines that don't have Pi's usual id pair. */
function parseLine(line: string): Slim | undefined {
	if (!line.trimEnd().endsWith("}")) return undefined;
	try {
		const type = TYPE.exec(line)?.[1];
		if (type && type !== "session" && !LEDGER_LINE.test(line)) {
			const pairs = [...line.matchAll(PAIR)];
			const pair = type === "custom" || type === "custom_message" ? pairs.at(-1) : pairs[0];
			if (pair) {
				const unescape = (text: string) => JSON.parse(`"${text}"`) as string;
				return { type, id: unescape(pair[1]), parentId: pair[2] === undefined ? null : unescape(pair[2]) };
			}
		}
		tailStats.parsed++;
		const entry = JSON.parse(line) as Slim;
		if (typeof entry?.id !== "string" || !entry.id) return undefined;
		const kept = entry.type === "custom" && typeof entry.customType === "string" && entry.customType.startsWith("todo/");
		return { type: entry.type, id: entry.id, parentId: entry.parentId ?? null, ...(kept ? { customType: entry.customType, data: entry.data } : {}) };
	} catch {
		return undefined; // Pi skips a malformed line too.
	}
}

function take(tail: Tail, line: string): void {
	const entry = parseLine(line);
	if (!entry) return;
	if (entry.type === "session") {
		tail.header ??= entry.id;
		return;
	}
	tail.entries.set(entry.id, entry);
	tail.last = entry.id;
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
	const snapshot = replayLedger(branch)?.snapshot;
	return { id: header, ...(snapshot ? { snapshot } : {}), runs: own(WITNESS_ENTRY_TYPE), fails: own(WITNESS_FAIL_ENTRY_TYPE),
		impacts: impactFacts(header, branch), bindings: bindingReceipts(header, branch) };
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
		const tail: Tail = known && stamp.size > known.offset && appended(known, fd, ino, stamp.size) ? known : { ino, offset: 0, guard: Buffer.alloc(0), entries: new Map(), stamp, ledger: "" };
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

// A retired source is immutable. A rewrite anywhere, not just near EOF, invalidates the cached branch.
const retired = new Map<string, { stamp: string; branch: Slim[]; session: string }>();

/** Rebuild just the ledger records on the physical journal's active branch, failing on a gap or partial final append. */
export function journalBranch(file: string, session: string): readonly Slim[] {
	const fd = openSync(file, "r");
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n) throw new Error("not a unique journal");
		const stamp = `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
		const prior = retired.get(file);
		if (prior?.stamp === stamp && prior.session === session) return prior.branch;
		const size = Number(stat.size);
		const tail: Tail = { ino: Number(stat.ino), offset: 0, guard: Buffer.alloc(0), entries: new Map(), stamp: { size, mtimeMs: Number(stat.mtimeMs) }, ledger: "" };
		readOn(tail, fd, size);
		if (tail.offset !== size || tail.header !== session || fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs) throw new Error("session journal incomplete or changed");
		const branch: Slim[] = [];
		let cursor = tail.last;
		while (cursor) {
			const entry = tail.entries.get(cursor);
			if (!entry) throw new Error("session branch incomplete");
			tail.entries.delete(cursor);
			if (entry.customType) branch.push(entry);
			cursor = entry.parentId ?? undefined;
		}
		branch.reverse();
		if (retired.size >= 16) retired.delete(retired.keys().next().value!);
		retired.set(file, { stamp, session, branch });
		return branch;
	} finally {
		closeSync(fd);
	}
}
