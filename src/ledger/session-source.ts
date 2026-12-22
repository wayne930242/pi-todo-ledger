import { open, readdir, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DELTA_ENTRY_TYPE } from "./contract.ts";
import { advanceLedger, isLedgerEntry, type LedgerHead, type LedgerRecord } from "./delta.ts";

/** Pi's session directories: `PI_CODING_AGENT_SESSION_DIR` when set, and `<agent dir>/sessions`. */
async function sessionRoots(): Promise<string[]> {
	const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
	const custom = process.env.PI_CODING_AGENT_SESSION_DIR;
	const roots = [...(custom ? [custom.replace(/^~(?=$|[\\/])/, homedir())] : []), join(getAgentDir(), "sessions")];
	return [...new Set(roots.map((root) => resolve(root)))];
}

/** Session files (`<time>_<id>.jsonl`) directly in a root or one directory below it, by session id. */
async function sessionFiles(roots: string[], signal?: AbortSignal): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	const add = (dir: string, name: string) => {
		const match = /_([^_]+)\.jsonl$/.exec(name);
		if (match && !files.has(match[1]!)) files.set(match[1]!, join(dir, name));
	};
	const list = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);
	for (const root of roots) {
		for (const entry of await list(root)) {
			signal?.throwIfAborted();
			if (entry.isFile()) add(root, entry.name);
			else if (entry.isDirectory()) {
				const dir = join(root, entry.name);
				for (const child of await list(dir)) if (child.isFile()) add(dir, child.name);
			}
		}
	}
	return files;
}

/** The session file a `session` import names: a `.jsonl` path, or a full or unique-prefix session id. */
async function resolveSessionFile(session: string, cwd: string, self: string, signal?: AbortSignal): Promise<string> {
	if (session.endsWith(".jsonl") || session.includes("/") || session.includes(sep)) return resolve(cwd, session);
	const roots = await sessionRoots();
	const files = await sessionFiles(roots, signal);
	files.delete(self);
	const exact = files.get(session);
	if (exact) return exact;
	const matches = [...files.keys()].filter((id) => id.startsWith(session)).sort();
	if (matches.length === 0) throw new Error(`no session ${session} in ${roots.join(", ")}`);
	if (matches.length > 1) throw new Error(`session ${session} is ambiguous: ${matches.join(", ")}`);
	return files.get(matches[0]!)!;
}

const CHUNK = 256 * 1024;

interface LedgerLocation {
	id: string;
	parentId?: string;
	customType: LedgerRecord["customType"];
	offset: number;
	length: number;
}

interface Link {
	parentId?: string;
	ledger?: LedgerLocation;
}

/** Positional reads share one open journal, including when a checkpoint spans many chunks. */
async function readRange(file: FileHandle, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	const bytes = Buffer.allocUnsafe(length);
	for (let done = 0; done < length;) {
		const { bytesRead } = await file.read(bytes, done, Math.min(CHUNK, length - done), offset + done);
		signal?.throwIfAborted();
		if (!bytesRead) throw new Error("session journal changed during import");
		done += bytesRead;
	}
	return bytes;
}

function parseLine(bytes: Buffer) {
	const line = bytes.toString("utf8");
	if (!line.trim()) return;
	try {
		const entry = JSON.parse(line) as { type?: unknown; id: string; parentId?: unknown } | null;
		if (typeof entry?.id === "string" && entry.id) return entry;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error; // Pi skips malformed JSON too.
	}
}

/** Keep only the tree and byte ranges. Split on LF before decoding so neither UTF-8 nor CRLF shifts the offsets. */
async function indexJournal(file: FileHandle, signal?: AbortSignal) {
	const links = new Map<string, Link>();
	let header: string | undefined, last: string | undefined;
	let offset = 0;
	const parts: Buffer[] = [];
	function take(end: Buffer) {
		const bytes = parts.length ? Buffer.concat([...parts, end]) : end;
		parts.length = 0;
		const entry = parseLine(bytes);
		if (entry?.type === "session") header ??= entry.id;
		else if (entry) {
			const { id } = entry;
			const parentId = typeof entry.parentId === "string" ? entry.parentId : undefined;
			const ledger = isLedgerEntry(entry) ? { id, parentId, customType: entry.customType, offset, length: bytes.length } : undefined;
			links.set(id, { parentId, ledger });
			last = id;
		}
		offset += bytes.length + 1;
	}

	const { size } = await file.stat();
	for (let pos = 0; pos < size; pos += CHUNK) {
		const chunk = await readRange(file, pos, Math.min(CHUNK, size - pos), signal);
		let start = 0;
		for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
			take(chunk.subarray(start, nl));
			start = nl + 1;
		}
		if (start < chunk.length) parts.push(chunk.subarray(start));
	}
	if (parts.length) take(Buffer.alloc(0)); // A complete last entry need not have a newline.
	return { header, last, links };
}

/** Find the newest valid checkpoint, then read its branch's deltas one at a time in chronological order. */
async function replayBranch(file: FileHandle, links: Map<string, Link>, cursor?: string, signal?: AbortSignal) {
	async function apply(location: LedgerLocation, head?: LedgerHead) {
		const entry = parseLine(await readRange(file, location.offset, location.length, signal));
		if (!isLedgerEntry(entry) || entry.id !== location.id || entry.customType !== location.customType ||
			(typeof entry.parentId === "string" ? entry.parentId : undefined) !== location.parentId) {
			throw new Error("session journal changed during import");
		}
		return advanceLedger(head, entry);
	}

	const deltas: LedgerLocation[] = [];
	while (cursor) {
		const link = links.get(cursor);
		if (!link) break;
		links.delete(cursor); // Also terminates a parent cycle.
		cursor = link.parentId;
		if (!link.ledger) continue;
		if (link.ledger.customType === DELTA_ENTRY_TYPE) {
			deltas.push(link.ledger);
			continue;
		}
		let head = await apply(link.ledger);
		if (!head) continue;
		for (const delta of deltas.reverse()) head = await apply(delta, head);
		return head?.snapshot;
	}
}

/**
 * The newest valid checkpoint and deltas on the current branch of a session file
 * (the branch ending at its last entry), stamped with the source session's id
 * when the snapshot does not carry one. Unvalidated beyond the schema; the
 * caller checks it as it checks a snapshot file.
 */
export async function readSessionSnapshot(session: string, cwd: string, self: string, signal?: AbortSignal): Promise<unknown> {
	const file = await resolveSessionFile(session, cwd, self, signal);
	signal?.throwIfAborted();
	const handle = await open(file, "r");
	try {
		const { header, last, links } = await indexJournal(handle, signal);
		const id = header ?? /_([^_]+)\.jsonl$/.exec(file)?.[1] ?? session;
		const snapshot = await replayBranch(handle, links, last, signal);
		signal?.throwIfAborted();
		if (!snapshot) throw new Error(`session ${id} has no todo/v1 snapshot`);
		return snapshot.sessionId ? snapshot : { ...snapshot, sessionId: id };
	} finally {
		await handle.close();
	}
}
