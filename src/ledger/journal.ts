/** The one append seam for tools, launches, spend and parent links. Never search all session entries for a base. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TaskState } from "../state/state.ts";
import type { TodoSnapshotV1 } from "./contract.ts";
import { advanceLedger, encodeLedger, isLedgerEntry, MAX_CHAIN_BYTES, type LedgerHead } from "./delta.ts";

type Manager = ExtensionContext["sessionManager"];

// Provenance belongs to a particular immutable reducer input, not a session id: /tree can replace the slot during a guard.
const heads = new WeakMap<TaskState, LedgerHead>();
export function rememberHead(state: TaskState, head: LedgerHead): void {
	if (head.id) heads.set(state, head);
}

// Pi persists compact JSON plus LF. Count each intervening entry once, from memory. After a restart or tree switch,
// entries on other branches may lie between the checkpoint and EOF: start a new span instead of guessing or doing I/O.
const spans = new WeakMap<Manager, { id: string; bytes: number }>();
const bytesOf = (entry: object) => Buffer.byteLength(JSON.stringify(entry)) + 1;
export function resetJournalSpan(manager: Manager): void {
	spans.delete(manager);
}

interface Base { head: LedgerHead; bytes?: number }

/** Recheck at the actual append, after the last await. An intervening message, witness or launch is not a ledger write. */
function currentBase(manager: Manager, before: TaskState, preparedLeaf?: string | null): Base | undefined {
	const head = heads.get(before);
	if (!head || !manager.getEntry) return undefined;
	const persisted = !!manager.getSessionFile?.();
	const span = spans.get(manager);
	if (persisted && span?.id !== head.id) return undefined;
	let bytes = persisted ? span?.bytes : undefined;
	const seen = new Set<string>();
	let entry = manager.getLeafEntry?.();
	while (entry && !seen.has(entry.id)) {
		seen.add(entry.id);
		if (isLedgerEntry(entry)) {
			if (entry.id !== head.id || (preparedLeaf && !seen.has(preparedLeaf))) return undefined;
			return { head, bytes };
		}
		if (bytes !== undefined) {
			bytes += bytesOf(entry);
			if (bytes >= MAX_CHAIN_BYTES) return undefined;
		}
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	return undefined;
}

/** Only the selected record is cloned for Pi. The returned proposal is used for transfer confirmation, always a checkpoint. */
export function appendLedger(pi: ExtensionAPI, manager: Manager, before: TaskState, after: TaskState, checkpoint = false, preparedLeaf?: string | null): TodoSnapshotV1 {
	const snapshot: TodoSnapshotV1 = { v: 1, sessionId: manager.getSessionId(), ...after };
	const base = checkpoint ? undefined : currentBase(manager, before, preparedLeaf);
	const record = encodeLedger(snapshot, base?.head, checkpoint, base?.bytes);
	const data = structuredClone(record.data);
	pi.appendEntry(record.customType, data);
	const entry = manager.getLeafEntry?.();
	if (entry?.type === "custom" && entry.customType === record.customType && entry.data === data) {
		const head = advanceLedger(base?.head, entry);
		if (head && head !== base?.head) {
			rememberHead(after, head);
			if (manager.getSessionFile?.()) {
				const bytes = (head.depth ? base?.bytes ?? 0 : 0) + bytesOf(entry);
				spans.set(manager, { id: entry.id, bytes });
			}
		}
	}
	return snapshot;
}
