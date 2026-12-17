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
import { emitChanged } from "./phase-event.ts";
import { ancestry, attemptId, checkpoint, digest, exactSnapshot, IN, type Link, loadAttempt, type Offer, original, OUT, pane, record, type Row, rows, saveAttempt, syncFile } from "./rotation-journal.ts";
import { journalBranch } from "./session-tail.ts";
import { TransferJournal } from "./transfer-journal.ts";
import type { TransferWriters } from "./transfer-writers.ts";

type Manager = ExtensionContext["sessionManager"];
interface Active { sm: Manager; event: SessionStartEvent; pending: boolean }
interface Reservation { offer: Offer; count: number; target?: string; cancelled?: boolean }

function address(sm: Manager) {
	const id = sm.getSessionId(), file = sm.getSessionFile?.();
	if (!id || !file || !isAbsolute(file) || sm.getHeader()?.id !== id) throw new Error("ledger rotation needs a named local journal");
	return { id, file };
}

function consistent(sm: Manager, writers: TransferWriters, allowUnflushed = false) {
	const { id, file } = address(sm);
	if (!listGeneration(id) || sessionBusy(id)) throw new Error("ledger not ready or a write is pending");
	// A /tree rewind cannot restore a retired controller, even if its old incoming checkpoint is still on that branch.
	if (sm.getEntries().some(e => e.type === "custom" && e.customType === OUT && record(e.data) && e.data.file === file && e.data.from === id)) throw new Error("ledger already transferred");
	const branch = rows(sm.getBranch());
	if (allowUnflushed && !existsSync(file)) writers.claim(id, file);
	else {
		new TransferJournal(sm, writers).checkCurrent();
		if (digest(branch) !== digest(rows(journalBranch(file, id)))) throw new Error("journal differs from the active ledger");
	}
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
		seed(rows(sm.getBranch()), link, snapshot, (type, data) => sm.appendCustomEntry(type, data));
		checkpoint(rows(sm.getBranch()), link, snapshot);
	};
}

/** The successor alone may attest its live list. Pi does not flush a new manager until the first user/assistant message. */
function receive(pi: ExtensionAPI, writers: TransferWriters, active: Active, op: "claim" | "receipt", from: string, to: unknown, transferId: string) {
	const { sm, event } = active;
	const attempt = loadAttempt(transferId);
	if (attempt.state !== "claimed" && ((attempt.state !== "bound" && attempt.state !== "attached") || op !== "claim")) throw new Error("no ledger receipt for this attempt");
	const { link } = attempt;
	const { id, file, branch } = consistent(sm, writers, true);
	if (link.from !== from || link.to !== id || to !== id || link.target !== file || pane() !== link.pane || sm.getHeader()?.parentSession !== link.file) throw new Error("wrong ledger rotation address");
	if (event.reason === "new" ? event.previousSessionFile !== link.file : attempt.state === "bound" || !["startup", "reload", "resume"].includes(event.reason)) throw new Error("not the expected new session");
	const { snapshot, branch: before } = original(link);
	ancestry(from, link.file, before);
	if (attempt.state !== "claimed" && branch.length < 2) {
		seed(branch, link, snapshot, (type, data) => pi.appendEntry(type, data));
		replaceState(id, replayFromBranch({ sessionManager: sm }));
	}
	const current = consistent(sm, writers, true).branch;
	const receipt = checkpoint(current, link, snapshot);
	if (current.length !== 2) throw new Error("destination ledger changed since setup");
	if (existsSync(file)) syncFile(file);
	if (attempt.state === "claimed") {
		if (!isDeepStrictEqual(receipt, attempt.receipt)) throw new Error("stale ledger receipt");
	} else saveAttempt({ state: "claimed", link, receipt });
	if (active.pending || attempt.state !== "claimed") {
		active.pending = false;
		holdForRotation(id, false);
		void emitChanged(pi, id, getState(id), getState(id).tasks).catch(error => console.warn("[pi-todo-ledger] rotation notification failed", error));
	}
	return { ok: true, transferId, count: snapshot.tasks.length };
}

export function registerRotation(pi: ExtensionAPI, writers: TransferWriters) {
	let active: Active | undefined, reserved: Reservation | undefined;
	pi.on("session_start", (event, ctx) => {
		const sm = ctx.sessionManager;
		active = { sm, event, pending: false };
		reserved = undefined;
		const file = sm.getSessionFile?.();
		if (!file) return;
		const marker = sm.getBranch().find(e => e.type === "custom" && e.customType === IN);
		if (marker?.type !== "custom" || !record(marker.data) || marker.data.target !== file || !attemptId(marker.data.transferId)) return;
		try {
			const attempt = loadAttempt(marker.data.transferId);
			if ((attempt.state === "bound" || attempt.state === "attached") && isDeepStrictEqual(attempt.link, marker.data)) {
				active.pending = true;
				holdForRotation(sm.getSessionId(), true);
				// Remember the newSession event independently of the first claim: a partial recovery may itself reload.
				const { link } = attempt;
				if (attempt.state === "bound" && event.reason === "new" && event.previousSessionFile === link.file &&
					sm.getHeader()?.parentSession === link.file && sm.getSessionId() === link.to && pane() === link.pane) {
					writers.claim(link.to, file);
					saveAttempt({ state: "attached", link });
				}
			}
		} catch { /* A missing proof record cannot grant authority or change ordinary replay. */ }
	});
	pi.on("session_before_switch", (event) => {
		if (!active || !reserved || reserved.cancelled) return;
		try {
			if (event.reason === "new" && source(active.sm, writers).digest === reserved.offer.digest) return;
		} catch { /* veto while the source can still abort */ }
		return { cancel: true };
	});
	pi.on("session_shutdown", (event, ctx) => {
		active = undefined;
		if (!reserved || reserved.cancelled || event.reason !== "new" || !event.targetSessionFile) return;
		const { offer } = reserved, target = event.targetSessionFile;
		const { from, file, digest } = source(ctx.sessionManager, writers);
		if (offer.from !== from || offer.file !== file || offer.digest !== digest || offer.pane !== pane() || target === file || !isAbsolute(target)) throw new Error("ledger changed during replacement");
		pi.appendEntry(OUT, { ...offer, target });
		syncFile(file);
		reserved.target = target;
	});
	function answer(q: Record<string, unknown>) {
		if (!active) throw new Error("no active ledger");
		const { sm } = active;
		const { op, from, transferId, to } = q;
		if (q.mode !== "rotate" || typeof from !== "string" || !from) throw new Error("invalid ledger rotation request");
		if (op === "claim" || op === "receipt") {
			if (!attemptId(transferId)) throw new Error("invalid ledger rotation id");
			return receive(pi, writers, active, op, from, to, transferId);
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
