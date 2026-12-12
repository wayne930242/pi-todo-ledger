/** The one append seam for tools, launches, spend and parent links. Never search all session entries for a base. */
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TaskState } from "../state/state.ts";
import type { TodoSnapshotV1 } from "./contract.ts";
import { advanceLedger, encodeLedger, isLedgerEntry, replayLedger, type LedgerHead } from "./delta.ts";

type Manager = ExtensionContext["sessionManager"];

// Provenance belongs to a particular immutable reducer input, not a session id: /tree can replace the slot during a guard.
const heads = new WeakMap<TaskState, LedgerHead>();
export function rememberHead(state: TaskState, head: LedgerHead): void {
	if (head.id) heads.set(state, head);
}

/** Recheck at the actual append, after the last await. An intervening message, witness or launch is not a ledger write. */
function currentBase(manager: Manager, before: TaskState, preparedLeaf?: string | null): LedgerHead | undefined {
	const head = heads.get(before);
	if (!manager.getEntry || (!head && preparedLeaf === manager.getLeafId?.())) return undefined;
	const seen = new Set<string>();
	let entry = manager.getLeafEntry?.();
	while (entry && !seen.has(entry.id)) {
		seen.add(entry.id);
		if (isLedgerEntry(entry)) {
			if (entry.id === head?.id) return !preparedLeaf || seen.has(preparedLeaf) ? head : undefined;
			// A changed base with the same list is safe to checkpoint. Never overwrite another list with a proposal
			// approved for the previous branch. The caller can retry; this does not fence the journal.
			const active = replayLedger(manager.getBranch());
			if (active && !isDeepStrictEqual(head?.snapshot, active.snapshot)) {
				throw new Error("session branch changed during todo write; retry on the intended branch");
			}
			return undefined;
		}
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	return undefined;
}

/** Only the selected record is cloned for Pi. The returned proposal is used for transfer confirmation, always a checkpoint. */
export function appendLedger(pi: ExtensionAPI, manager: Manager, before: TaskState, after: TaskState, checkpoint = false, preparedLeaf?: string | null): TodoSnapshotV1 {
	const snapshot: TodoSnapshotV1 = { v: 1, sessionId: manager.getSessionId(), ...after };
	const base = currentBase(manager, before, preparedLeaf);
	const record = encodeLedger(snapshot, base, checkpoint);
	const data = structuredClone(record.data);
	pi.appendEntry(record.customType, data);
	const entry = manager.getLeafEntry?.();
	if (entry?.type === "custom" && entry.customType === record.customType && entry.data === data) {
		const head = advanceLedger(base, entry);
		if (head && head !== base) rememberHead(after, head);
	}
	return snapshot;
}
