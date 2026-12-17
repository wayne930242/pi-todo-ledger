/** Rotation uses Pi's own journals for the list, launches and witnesses. This private receipt only pins an attempt to its
 * two journals, including the interval in which Pi has allocated the destination name but has not flushed its first message. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { SNAPSHOT_ENTRY_TYPE, type TodoSnapshotV1 } from "./contract.ts";
import { advanceLedger, isLedgerEntry, type LedgerHead } from "./delta.ts";
import { journalBranch } from "./session-tail.ts";

export const IN = "todo/rotation-in", OUT = "todo/rotation-out";
export const attemptId = (x: unknown): x is string => typeof x === "string" && /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(x);
export const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
export const pane = () => process.env.HERDR_PANE_ID ?? "";

export interface Offer {
	v: 1;
	transferId: string;
	from: string;
	file: string;
	pane: string;
	digest: string;
}
export interface Link extends Offer { to: string; target: string }
export interface Receipt { marker: string; checkpoint: string }
export type Attempt =
	| { state: "prepared" | "aborted"; offer: Offer }
	| { state: "bound" | "attached"; link: Link }
	| { state: "claimed"; link: Link; receipt: Receipt; seedDigest?: string };

function pathFor(id: string) {
	if (!attemptId(id)) throw new Error("invalid ledger attempt id");
	const dir = process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=$|[\\/])/, homedir()) || join(homedir(), ".pi", "agent");
	return resolve(dir, "todo-ledger", "rotations", `${id}.json`);
}

export function syncFile(path: string) {
	const fd = openSync(path, "r");
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Pi's first conversation append uses wx. Publish the fresh setup once, then reopen it on the *same* manager so
 * subsequent setup work and the first message append normally. Never write a synthetic message or replace an existing file. */
export function publishSetup(sm: SessionManager, link: Link) {
	const file = link.target, dir = dirname(file);
	if (!sm.isPersisted() || sm.getSessionFile() !== file || sm.getHeader()?.id !== link.to) throw new Error("not a persistent rotation target");
	const contents = () => [sm.getHeader(), ...sm.getEntries()].map(e => JSON.stringify(e) + "\n").join("");
	const setup = contents(), tmp = join(dir, `.${randomUUID()}.tmp`);
	writeFileSync(tmp, setup, { flag: "wx", mode: 0o600, flush: true });
	try { linkSync(tmp, file); } finally { unlinkSync(tmp); }
	syncFile(dir);
	sm.setSessionFile(file);
	if (sm.getSessionId() !== link.to || sm.getSessionFile() !== file || contents() !== setup) throw new Error("changed rotation target on reopen");
}

/** A UUID is never recycled. Mutation after reservation is by the single journal writer only, with no await. */
export function saveAttempt(attempt: Attempt) {
	const path = pathFor("offer" in attempt ? attempt.offer.transferId : attempt.link.transferId);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = attempt.state === "prepared" ? path : join(dir, `.${randomUUID()}.tmp`);
	writeFileSync(tmp, JSON.stringify(attempt), { flag: "wx", mode: 0o600, flush: true });
	if (tmp !== path) {
		try { renameSync(tmp, path); } catch (e) { unlinkSync(tmp); throw e; }
	}
	syncFile(dir);
}

export function loadAttempt(id: string): Attempt {
	const raw: unknown = JSON.parse(readFileSync(pathFor(id), "utf8"));
	if (record(raw)) {
		const link = raw.link, offer = link ?? raw.offer;
		if (record(offer) && offer.v === 1 && offer.transferId === id && typeof offer.from === "string" && offer.from &&
			typeof offer.file === "string" && isAbsolute(offer.file) && typeof offer.pane === "string" && typeof offer.digest === "string") {
			if (!link && (raw.state === "prepared" || raw.state === "aborted")) return raw as unknown as Attempt;
			if (link && typeof offer.to === "string" && offer.to && offer.to !== offer.from && typeof offer.target === "string" && isAbsolute(offer.target) && offer.target !== offer.file &&
				(raw.state === "bound" || raw.state === "attached" || (raw.state === "claimed" && record(raw.receipt) && typeof raw.receipt.marker === "string" && typeof raw.receipt.checkpoint === "string" &&
					(raw.seedDigest === undefined || typeof raw.seedDigest === "string")))) return raw as unknown as Attempt;
		}
	}
	throw new Error("invalid ledger transfer record");
}

export interface Row { id: string; parentId: string | null; customType: string; data: unknown; type: "custom" }

/** Only ledger entries from one active branch. Do not serialize the rest of the transcript or copy it to a receipt. */
export function rows(entries: Iterable<unknown>): Row[] {
	const out: Row[] = [];
	for (const e of entries) {
		if (!record(e) || e.type !== "custom" || typeof e.customType !== "string" || !e.customType.startsWith("todo/")) continue;
		if (typeof e.id !== "string" || !e.id || (e.parentId !== null && typeof e.parentId !== "string")) throw new Error("invalid ledger entry identity");
		out.push({ type: "custom", id: e.id, parentId: e.parentId, customType: e.customType, data: e.data });
	}
	return out;
}
export const digest = (branch: Row[]) => createHash("sha256").update(JSON.stringify(branch)).digest("hex");

/** Never silently fall back to an earlier checkpoint on a malformed transfer. */
export function exactSnapshot(branch: Row[], session: string): TodoSnapshotV1 {
	let head: LedgerHead | undefined;
	for (const entry of branch) {
		if (!isLedgerEntry(entry)) continue;
		const next = advanceLedger(head, entry);
		if (!next || next === head) throw new Error(`invalid ledger entry ${entry.id}`);
		head = next;
	}
	return head?.snapshot ?? { v: 1, sessionId: session, tasks: [], nextId: 1 };
}

/** The source is pinned by its own shutdown record and the digest reserved at prepare, not by a pointer in a task. */
export function original(link: Link) {
	const branch = rows(journalBranch(link.file, link.from));
	const last = branch.pop();
	const { to: sessionId, ...out } = link;
	if (last?.customType !== OUT || !isDeepStrictEqual(last.data, out) || digest(branch) !== link.digest) throw new Error("source ledger or transfer changed");
	return { branch, snapshot: { ...exactSnapshot(branch, link.from), sessionId } };
}

/** The first two ledger records are written during setup. The checkpoint identity rules out a later clear/import of the same list. */
export function checkpoint(branch: Row[], link: Link, snapshot: TodoSnapshotV1): Receipt {
	const [marker, first] = branch;
	if (marker?.customType !== IN || !isDeepStrictEqual(marker.data, link) || first?.customType !== SNAPSHOT_ENTRY_TYPE ||
		!isDeepStrictEqual(first.data, snapshot) || branch.slice(1).some(e => e.customType === IN)) throw new Error("destination ledger does not match the transfer");
	return { marker: marker.id, checkpoint: first.id };
}

/** New receipts pin the seed independently of older files, for a local restart when historical proof is lost. */
export function verifySeed(branch: Row[], attempt: Extract<Attempt, { state: "claimed" }>) {
	if (branch[0]?.id !== attempt.receipt.marker || branch[1]?.id !== attempt.receipt.checkpoint ||
		(attempt.seedDigest !== undefined && digest(branch.slice(0, 2)) !== attempt.seedDigest)) throw new Error("stale ledger checkpoint");
}

/** Verify every edge before returning any ancestor. A gap, a fork, or an unclaimed copy confers no proof. */
export function ancestry(session: string, file: string, branch: Row[]) {
	const ancestors: { session: string; file: string; branch: Row[] }[] = [];
	const seen = new Set([file]);
	while (branch[0]?.customType === IN) {
		const marker = branch[0].data;
		if (!record(marker) || !attemptId(marker.transferId)) throw new Error("invalid ledger rotation marker");
		const attempt = loadAttempt(marker.transferId);
		if (attempt.state !== "claimed" || attempt.link.to !== session || attempt.link.target !== file || seen.has(attempt.link.file)) throw new Error("no matching ledger receipt");
		const source = original(attempt.link);
		checkpoint(branch, attempt.link, source.snapshot);
		verifySeed(branch, attempt);
		session = attempt.link.from;
		file = attempt.link.file;
		branch = source.branch;
		seen.add(file);
		ancestors.push({ session, file, branch });
	}
	return ancestors;
}
