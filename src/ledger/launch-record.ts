/**
 * Which child session files may prove a todo's check (CONTRACT.md, Nested ledger; Boss decision 7). `metadata.herdr.runs` names the
 * children for readers, but any `todo` call may rewrite it, so it cannot say which files the ledger itself saw a launch acknowledge. The
 * ledger's launch hook records each acknowledged child session file of a todo as a `todo/launch` entry on the launching session's branch,
 * as it records witnessed runs: no `todo` call writes one. A completion reads a child's witnessed runs only from those files.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BoundBranch } from "./head-evidence.ts";
import { isAbsolute, resolve } from "node:path";

export const LAUNCH_ENTRY_TYPE = "todo/launch";

/** One acknowledged child session file of a todo. */
export interface LaunchRecord {
	v: 1;
	/** The launching session; a copy of the entry in a fork does not count there. */
	session: string;
	/** The todo's uid. */
	item: string;
	/** The child's run id. */
	run: string;
	/** The child's session file, absolute. */
	file: string;
	/** Present only when this launch established the binding. A snapshot cannot manufacture it. */
	binding?: BoundBranch;
	at: string;
}

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Record that a launch, resume or fallback of run `run` on todo `item` of session `session` went on in session file `file`. */
export function recordLaunch(pi: ExtensionAPI, session: string, item: string | undefined, run: string, file: string | undefined, binding?: BoundBranch): void {
	if (!item || !file || !isAbsolute(file)) return;
	const entry: LaunchRecord = { v: 1, session, item, run, file: resolve(file), ...(binding ? { binding } : {}), at: new Date().toISOString() };
	pi.appendEntry(LAUNCH_ENTRY_TYPE, entry);
}

type SessionCtx = { sessionManager: { getSessionId(): string; getBranch(): Iterable<unknown> } };

export function bindingReceipts(session: string, branch: Iterable<unknown>): Array<{ item: string; binding: Record<string, unknown> }> {
	const receipts = [];
	for (const entry of branch) {
		if (!record(entry) || entry.type !== "custom" || entry.customType !== LAUNCH_ENTRY_TYPE || !record(entry.data)) continue;
		const { v, session: owner, item, binding } = entry.data;
		if (v === 1 && owner === session && typeof item === "string" && record(binding)) receipts.push({ item, binding });
	}
	return receipts;
}

/** The child session files the launch hook recorded for todo `uid` on this session's current branch. */
export function launchedFiles(ctx: SessionCtx, uid: string | undefined): string[] {
	if (!uid) return [];
	const session = ctx.sessionManager.getSessionId();
	const files = new Set<string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (!record(entry) || entry.type !== "custom" || entry.customType !== LAUNCH_ENTRY_TYPE || !record(entry.data)) continue;
		const d = entry.data;
		if (d.v === 1 && d.session === session && d.item === uid && typeof d.file === "string" && isAbsolute(d.file)) files.add(d.file);
	}
	return [...files];
}
