/** Same-pane replacement, not a copy/import API. Pi tells us both sides of the switch; only setup gets the binder. */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, SessionManager, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { replayFromBranch, stateOf } from "../state/replay.ts";
import { sessionBusy } from "../state/session-lock.ts";
import { getState, listGeneration, replaceState } from "../state/store.ts";
import { SNAPSHOT_ENTRY_TYPE, type TodoSnapshotV1 } from "./contract.ts";
import { blockedWrite, holdForRotation } from "./finish-call.ts";
import { validateSnapshot } from "./import-snapshot.ts";
import { monitorHistory } from "./monitor-witness.ts";
import { emitChanged } from "./phase-event.ts";
import { ancestry, attemptId, checkpoint, digest, exactSnapshot, IN, type Link, loadAttempt, type Offer, original, OUT, pane, publishSetup, record, type Row, rows, saveAttempt, syncFile, verifySeed } from "./rotation-journal.ts";
import { journalBranch } from "./session-tail.ts";
import { TransferJournal } from "./transfer-journal.ts";
import type { TransferWriters } from "./transfer-writers.ts";

type Manager = ExtensionContext["sessionManager"];
interface Active { sm: Manager; event: SessionStartEvent; pending: boolean; notification?: Promise<void> }
interface Reservation { offer: Offer; count: number; target?: string; cancelled?: boolean }

function isReopen(event: SessionStartEvent) {
	return event.reason === "startup" || event.reason === "reload" || event.reason === "resume";
}

function address(sm: Manager) {
	const id = sm.getSessionId(), file = sm.getSessionFile?.();
	if (!id || !file || !isAbsolute(file) || sm.getHeader()?.id !== id) throw new Error("ledger rotation needs a named local journal");
	return { id, file };
}

// A /tree rewind cannot restore a retired controller, even on a branch without the outgoing entry.
function retired(sm: Manager, file: string) {
	return (sm.getEntries?.() ?? sm.getBranch()).some(e => e.type === "custom" && e.customType === OUT && record(e.data) && e.data.file === file && e.data.from === sm.getSessionId());
}

function consistent(sm: Manager, writers: TransferWriters) {
	const { id, file } = address(sm);
	if (!listGeneration(id) || sessionBusy(id)) throw new Error("ledger not ready or a write is pending");
	if (retired(sm, file)) throw new Error("ledger already transferred");
	const branch = rows(sm.getBranch());
	new TransferJournal(sm, writers).checkCurrent();
	if (digest(branch) !== digest(rows(journalBranch(file, id)))) throw new Error("journal differs from the active ledger");
	if (!isDeepStrictEqual(getState(id), replayFromBranch({ sessionManager: sm }))) throw new Error("live ledger differs from its branch");
	return { id, file, branch };
}

function source(sm: Manager, writers: TransferWriters) {
	const { id, file, branch } = consistent(sm, writers);
	const snapshot = exactSnapshot(branch, id);
	validateSnapshot(snapshot);
	if (snapshot.parent || !isDeepStrictEqual(getState(id), stateOf(snapshot, snapshot.receivedMoves))) throw new Error("rotation requires a main's complete v1 ledger");
	ancestry(id, file, branch);
	return { from: id, file, digest: digest(branch), count: snapshot.tasks.length };
}

/** A retry may finish either interrupted append, never replace a mismatching record. */
function seed(branch: Row[], link: Link, snapshot: TodoSnapshotV1, append: (kind: string, data: unknown) => void) {
	if (branch.length > 2) throw new Error("destination ledger changed before acceptance");
	if (!branch.length) append(IN, structuredClone(link));
	else if (branch[0].customType !== IN || !isDeepStrictEqual(branch[0].data, link)) throw new Error("not this ledger's destination");
	if (branch.length < 2) append(SNAPSHOT_ENTRY_TYPE, structuredClone(snapshot));
}

/** Called after disposal. This closure holds plain data only, never an old pi or context. */
function binder(reservation: Reservation) {
	return (sm: SessionManager) => {
		const { offer, target } = reservation;
		const { id: to, file } = address(sm);
		if (reservation.cancelled || !target || target !== file || to === offer.from || pane() !== offer.pane || sm.getHeader()?.parentSession !== offer.file) throw new Error("wrong ledger rotation target");
		const link = { ...offer, to, target };
		const attempt = loadAttempt(offer.transferId);
		const { snapshot } = original(link);
		if (attempt.state === "prepared" && isDeepStrictEqual(attempt.offer, offer)) {
			if (rows(sm.getBranch()).length || existsSync(file)) throw new Error("rotation target is not fresh");
			saveAttempt({ state: "bound", link });
		} else if (attempt.state !== "bound" || !isDeepStrictEqual(attempt.link, link)) throw new Error("stale ledger binder");
		const existing = rows(sm.getBranch()), persisted = existsSync(file);
		if (persisted && (!existing.length || digest(existing) !== digest(rows(journalBranch(file, to))))) throw new Error("rotation target changed during setup");
		try {
			seed(existing, link, snapshot, (type, data) => sm.appendCustomEntry(type, data));
			checkpoint(rows(sm.getBranch()), link, snapshot);
		} finally {
			// Normally publish the whole seed at once. Even if the second append threw, preserve the marker for recovery.
			const marker = rows(sm.getBranch())[0];
			if (!persisted && marker?.customType === IN && isDeepStrictEqual(marker.data, link)) publishSetup(sm, link);
		}
		syncFile(file);
	};
}

/** The successor alone may attest its live list, after checking both physical journals. */
function receive(pi: ExtensionAPI, writers: TransferWriters, active: Active, op: "claim" | "receipt", from: string, to: unknown, transferId: string, resumeWitnesses: () => void) {
	const { sm, event } = active;
	const attempt = loadAttempt(transferId);
	if (attempt.state !== "claimed" && ((attempt.state !== "bound" && attempt.state !== "attached") || op !== "claim")) throw new Error("no ledger receipt for this attempt");
	const { link } = attempt;
	const { id, file, branch } = consistent(sm, writers);
	if (link.from !== from || link.to !== id || to !== id || link.target !== file || pane() !== link.pane || sm.getHeader()?.parentSession !== link.file) throw new Error("wrong ledger rotation address");
	if (event.reason === "new" ? event.previousSessionFile !== link.file : attempt.state === "bound" || !isReopen(event)) throw new Error("not the expected new session");
	const { snapshot, branch: before } = original(link);
	const prior = ancestry(from, link.file, before);
	if (attempt.state !== "claimed" && branch.length < 2) {
		seed(branch, link, snapshot, (type, data) => pi.appendEntry(type, data));
		replaceState(id, replayFromBranch({ sessionManager: sm }));
	}
	const current = consistent(sm, writers).branch;
	const receipt = checkpoint(current, link, snapshot);
	if (current.length !== 2) {
		// Monitor adoption can synchronously deliver a terminal between the controller's two receipt checks.
		const history = monitorHistory([...prior.reverse(), { session: from, file: link.file, branch: before }, { session: id, file, branch: current }]);
		if (attempt.state !== "claimed" || current.slice(2).some(row => !history.accepted.has(row))) throw new Error("destination ledger changed since setup");
	}
	syncFile(file);
	if (attempt.state === "claimed") {
		verifySeed(current, attempt);
	} else saveAttempt({ state: "claimed", link, receipt, seedDigest: digest(current) });
	if (active.pending || attempt.state !== "claimed") {
		active.pending = false;
		holdForRotation(id, false);
		resumeWitnesses();
		active.notification = emitChanged(pi, id, getState(id), getState(id).tasks).catch(error => console.warn("[pi-todo-ledger] rotation notification failed", error));
	}
	return { ok: true, transferId, count: snapshot.tasks.length };
}

export function registerRotation(pi: ExtensionAPI, writers: TransferWriters, resumeWitnesses: () => void) {
	let active: Active | undefined, reserved: Reservation | undefined;
	pi.on("session_start", (event, ctx) => {
		const sm = ctx.sessionManager;
		active = { sm, event, pending: false };
		reserved = undefined;
		const file = sm.getSessionFile?.();
		if (!file) return;
		if (retired(sm, file)) {
			active.pending = true;
			holdForRotation(sm.getSessionId(), true);
			return;
		}
		const marker = sm.getBranch().find(e => e.type === "custom" && e.customType === IN);
		if (marker?.type !== "custom" || !record(marker.data) || marker.data.target !== file || !attemptId(marker.data.transferId)) return;
		active.pending = true;
		holdForRotation(sm.getSessionId(), true);
		try {
			const attempt = loadAttempt(marker.data.transferId);
			if (!("link" in attempt) || !isDeepStrictEqual(attempt.link, marker.data) || attempt.link.to !== sm.getSessionId() ||
				sm.getHeader()?.parentSession !== attempt.link.file) return;
			// The pane binds the handoff, not a later reopen of the already claimed journal.
			if (pane() !== attempt.link.pane && !(attempt.state === "claimed" && isReopen(event))) return;
			writers.claim(attempt.link.to, file);
			if (attempt.state === "claimed") {
				// The local claim and its exact checkpoint establish who owns this ledger. Historical proof is
				// checked separately: losing a source journal requires new runs, not a different owner.
				const branch = rows(sm.getBranch());
				if (attempt.seedDigest === undefined) ancestry(attempt.link.to, file, branch);
				else verifySeed(branch, attempt);
				new TransferJournal(sm, writers).checkCurrent();
				if (digest(branch) !== digest(rows(journalBranch(file, attempt.link.to)))) return;
				active.pending = false;
				holdForRotation(attempt.link.to, false);
			} else {
				// Remember the newSession event independently of the first claim: a partial recovery may itself reload.
				const { link } = attempt;
				if (attempt.state === "bound" && event.reason === "new" && event.previousSessionFile === link.file) saveAttempt({ state: "attached", link });
			}
		} catch { /* Uncertain ownership stays read-only. */ }
	});
	const veto = () => active && (active.pending || (reserved && !reserved.cancelled)) ? { cancel: true } : undefined;
	pi.on("session_before_fork", veto);
	pi.on("session_before_tree", veto);
	pi.on("session_before_switch", (event) => {
		if (!active || !reserved || reserved.cancelled) return;
		try {
			if (event.reason === "new" && source(active.sm, writers).digest === reserved.offer.digest) return;
		} catch { /* veto while the source can still abort */ }
		return { cancel: true };
	});
	pi.on("session_shutdown", async (event, ctx) => {
		const notification = active?.notification;
		active = undefined;
		// A second replacement can begin before the first restoration has read its bound branches.
		await notification;
		if (!reserved || reserved.cancelled || reserved.target) return;
		const { offer } = reserved, target = event.targetSessionFile;
		try {
			if (event.reason !== "new" || !target) return;
			const { from, file, digest } = source(ctx.sessionManager, writers);
			if (offer.from !== from || offer.file !== file || offer.digest !== digest || offer.pane !== pane() || target === file || !isAbsolute(target)) throw new Error("ledger changed during replacement");
			pi.appendEntry(OUT, { ...offer, target });
			syncFile(file);
			reserved.target = target;
		} finally {
			if (!reserved.target) {
				reserved.cancelled = true;
				// A failed append may have changed the file. Only lift the hold if memory AND disk still match the offer.
				try {
					const data = source(ctx.sessionManager, writers);
					if (data.from === offer.from && data.file === offer.file && data.digest === offer.digest) holdForRotation(offer.from, false);
				} catch { /* No proof of ownership. Never roll back a possible OUT. */ }
				writers.release(offer.from);
			}
		}
	});
	function answer(q: Record<string, unknown>) {
		if (!active) throw new Error("no active ledger");
		const { sm } = active;
		const { op, from, transferId, to } = q;
		if (q.mode !== "rotate" || typeof from !== "string" || !from) throw new Error("invalid ledger rotation request");
		if (op === "claim" || op === "receipt") {
			if (!attemptId(transferId)) throw new Error("invalid ledger rotation id");
			return receive(pi, writers, active, op, from, to, transferId, resumeWitnesses);
		}
		if (from !== sm.getSessionId() || to !== undefined) throw new Error("wrong ledger source");
		if (op === "probe") {
			if (transferId !== undefined) throw new Error("a probe takes no ledger rotation id");
			if (blockedWrite(from)) throw new Error(blockedWrite(from));
			return { ok: true, count: source(sm, writers).count };
		}
		if (!attemptId(transferId)) throw new Error("invalid ledger rotation id");
		if (op === "abort") {
			if (!reserved || reserved.offer.transferId !== transferId || reserved.target) throw new Error("no matching ledger reservation");
			const attempt = loadAttempt(transferId);
			if (!("offer" in attempt) || !isDeepStrictEqual(attempt.offer, reserved.offer)) throw new Error("cannot withdraw a bound ledger");
			if (!reserved.cancelled) saveAttempt({ state: "aborted", offer: reserved.offer });
			reserved.cancelled = true;
			holdForRotation(from, false);
			resumeWitnesses();
			return { ok: true, count: reserved.count, transferId };
		}
		if (op !== "prepare") throw new Error("unknown ledger rotation operation");
		const { count, ...data } = source(sm, writers);
		const offer: Offer = { ...data, v: 1, transferId, pane: pane() };
		if (reserved && !reserved.cancelled) {
			if (!isDeepStrictEqual(reserved.offer, offer) || loadAttempt(transferId).state !== "prepared") throw new Error("another ledger transfer is pending");
		} else {
			if (blockedWrite(from)) throw new Error(blockedWrite(from));
			saveAttempt({ state: "prepared", offer });
			reserved = { offer, count };
			holdForRotation(from, true);
		}
		return { ok: true, count, transferId, bind: binder(reserved) };
	}
	pi.events.on("todo-ledger:transfer", q => {
		if (!record(q) || q.v !== 1 || q.out !== undefined) return;
		try { q.out = answer(q); }
		catch (error) { q.out = { ok: false, unresolved: [error instanceof Error ? error.message : String(error)] }; }
	});
	return { pending: () => active?.pending === true };
}
