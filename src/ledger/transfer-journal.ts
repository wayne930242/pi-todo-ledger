import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, type Stats } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stateOf } from "../state/replay.ts";
import { isSnapshotV1 } from "./schema.ts";
import type { TransferWriters } from "./transfer-writers.ts";
import { SNAPSHOT_ENTRY_TYPE, type TodoSnapshotV1 } from "./contract.ts";

type Manager = ExtensionContext["sessionManager"];
interface JournalTail {
	size: number;
	line: Buffer;
	dev: number;
	ino: number;
}
const REQUIRED = "transfer needs a persisted session journal; start the session with a message first";

/** Pi writes one compact JSON record plus LF per append. Never load a whole transcript to confirm an append. */
function matchesAt(fd: number, start: number, expected: Buffer): boolean {
	if (start < 0) return false;
	const bytes = Buffer.allocUnsafe(expected.length);
	let n = 0;
	while (n < bytes.length) {
		const count = readSync(fd, bytes, n, bytes.length - n, start + n);
		if (!count) return false;
		n += count;
	}
	return bytes.equals(expected);
}

/** After replay search backwards in chunks. Match a short suffix first, not the entire snapshot at every newline. */
function containsLine(fd: number, size: number, line: Buffer): boolean {
	const chunk = 64 * 1024,
		suffix = line.subarray(-96),
		block = Buffer.allocUnsafe(chunk + suffix.length - 1);
	for (let end = size; end > 0;) {
		const start = Math.max(0, end - chunk),
			count = Math.min(size, end + suffix.length - 1) - start;
		if (readSync(fd, block, 0, count, start) !== count) return false;
		const bytes = block.subarray(0, count);
		for (let i = bytes.lastIndexOf(suffix); i >= 0; i = i ? bytes.lastIndexOf(suffix, i - 1) : -1) {
			const at = start + i + suffix.length - line.length;
			if (at > 0 && matchesAt(fd, at - 1, Buffer.from("\n")) && matchesAt(fd, at, line)) return true;
		}
		end = start;
	}
	return false;
}

export class TransferJournal {
	private readonly manager: Manager;
	readonly path: string;
	private readonly writers: TransferWriters;
	constructor(manager: Manager, writers: TransferWriters) {
		this.manager = manager;
		this.writers = writers;
		const path = manager.getSessionFile?.();
		if (!path) throw new Error(REQUIRED);
		this.path = path;
	}

	/** Capture the file identity and the complete entry at the last verified byte boundary. */
	checkCurrent(): JournalTail {
		return this.inspect((fd, size, stat) => {
			this.writers.claim(this.manager.getSessionId(), this.path);
			const last = this.manager.getEntries().at(-1) ?? this.manager.getHeader();
			const line = Buffer.from(JSON.stringify(last) + "\n");
			const start = size - line.length;
			if (!matchesAt(fd, start, line) || (start > 0 && !matchesAt(fd, start - 1, Buffer.from("\n")))) {
				throw new Error("persisted session journal differs from this writer; reopen it in its owning process");
			}
			return { size, line, dev: stat.dev, ino: stat.ino };
		});
	}

	/** Pi removed the failed entry from memory. Undo any bytes it appended before pi records this tool's error result. */
	rollbackAppend(tail: JournalTail): void {
		this.writers.claim(this.manager.getSessionId(), this.path);
		const last = this.manager.getEntries().at(-1) ?? this.manager.getHeader();
		if (!tail.line.equals(Buffer.from(JSON.stringify(last) + "\n"))) throw new Error("pi did not roll back its journal position");
		const growth = (fd: number, size: number, stat: Stats): boolean => {
			const start = tail.size - tail.line.length;
			if (
				stat.dev !== tail.dev ||
				stat.ino !== tail.ino ||
				size < tail.size ||
				!matchesAt(fd, start, tail.line) ||
				(start > 0 && !matchesAt(fd, start - 1, Buffer.from("\n")))
			) {
				throw new Error("journal identity or original record changed; refusing to truncate");
			}
			return size > tail.size;
		};
		if (!this.inspect(growth)) return; // An unchanged journal needs no write access.
		this.inspect((fd, size, stat) => {
			if (growth(fd, size, stat)) ftruncateSync(fd, tail.size);
			fsyncSync(fd);
		}, "r+");
	}

	/** A fresh write must match the proposal exactly, including the entry at the manager's leaf. */
	confirm(snapshot: TodoSnapshotV1): void {
		this.readVerified(false, true, (raw) => JSON.stringify(raw) === JSON.stringify(snapshot));
	}

	/** On a retry validate the receipt or tombstone in the raw record, not a re-serialization of normalized replay state. */
	confirmRecorded(moveId: string, side: "source" | "target"): void {
		this.readVerified(true, true, (raw) =>
			side === "target" ? raw.receivedMoves?.includes(moveId) === true : raw.tasks.some((t) => t.moved?.moveId === moveId),
		);
	}

	/** A failed sync does not undo an append. Only rebuild from a branch snapshot proven byte-for-byte present on disk. */
	recoverState() {
		this.checkCurrent();
		const raw = this.readVerified(true, false, () => true);
		return stateOf(raw, raw.receivedMoves);
	}

	private readVerified(replay: boolean, sync: boolean, accepts: (raw: TodoSnapshotV1) => boolean): TodoSnapshotV1 {
		const entry = replay
			? this.manager
					.getBranch()
					.findLast((e) => e.type === "custom" && e.customType === SNAPSHOT_ENTRY_TYPE && isSnapshotV1(e.data))
			: this.manager.getLeafEntry();
		const missing = "transfer snapshot not confirmed in session journal; reopen the journal before retrying";
		if (entry?.type !== "custom" || entry.customType !== SNAPSHOT_ENTRY_TYPE || !isSnapshotV1(entry.data) || !accepts(entry.data))
			throw new Error(missing);
		const line = Buffer.from(JSON.stringify(entry) + "\n");
		this.inspect((fd, size) => {
			if (!matchesAt(fd, size - line.length, line) && !(replay && containsLine(fd, size, line))) throw new Error(missing);
			if (sync) fsyncSync(fd);
		});
		return entry.data;
	}

	private inspect<T>(check: (fd: number, size: number, stat: Stats) => T, access: "r" | "r+" = "r"): T {
		if (this.manager.getSessionFile() !== this.path) throw new Error("session journal changed during transfer");
		let fd: number;
		try {
			fd = openSync(this.path, access);
		} catch (error) {
			if (access === "r+") throw error;
			throw new Error(REQUIRED, { cause: error });
		}
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || !stat.size) throw new Error(REQUIRED);
			return check(fd, stat.size, stat);
		} finally {
			closeSync(fd);
		}
	}
}
