import { closeSync, fstatSync, fsyncSync, openSync, readSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TransferWriters } from "./transfer-writers.ts";
import { SNAPSHOT_ENTRY_TYPE, type TodoSnapshotV1 } from "./contract.ts";

type Manager = ExtensionContext["sessionManager"];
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

	/** Without a matching physical tail this manager cannot speak for the journal. */
	checkCurrent(): void {
		this.inspect((fd, size) => {
			this.writers.claim(this.manager.getSessionId(), this.path);
			const last = this.manager.getEntries().at(-1) ?? this.manager.getHeader();
			const line = Buffer.from(JSON.stringify(last) + "\n");
			if (!matchesAt(fd, size - line.length, line))
				throw new Error("persisted session journal differs from this writer; reopen it in its owning process");
		});
	}

	/** Confirm this exact snapshot and entry id, not just a changed file size or a successful void appendEntry. */
	confirm(snapshot: TodoSnapshotV1, replay = false): void {
		const entry = replay
			? this.manager.getBranch().findLast((e) => e.type === "custom" && e.customType === SNAPSHOT_ENTRY_TYPE)
			: this.manager.getLeafEntry();
		const missing = "transfer snapshot not confirmed in session journal; reopen the journal before retrying";
		if (
			entry?.type !== "custom" ||
			entry.customType !== SNAPSHOT_ENTRY_TYPE ||
			JSON.stringify(entry.data) !== JSON.stringify(snapshot)
		)
			throw new Error(missing);
		const line = Buffer.from(JSON.stringify(entry) + "\n");
		this.inspect((fd, size) => {
			if (!matchesAt(fd, size - line.length, line) && !(replay && containsLine(fd, size, line))) throw new Error(missing);
			fsyncSync(fd);
		});
	}

	private inspect(check: (fd: number, size: number) => void): void {
		if (this.manager.getSessionFile() !== this.path) throw new Error("session journal changed during transfer");
		let fd: number;
		try {
			fd = openSync(this.path, "r");
		} catch {
			throw new Error(REQUIRED);
		}
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || !stat.size) throw new Error(REQUIRED);
			check(fd, stat.size);
		} finally {
			closeSync(fd);
		}
	}
}
