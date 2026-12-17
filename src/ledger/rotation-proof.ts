/** Only a verified edge relates two session ids. Look up witnesses in the original branches; never mint new ones on import. */
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Task } from "../tool/types.ts";
import { commandsOf } from "./check.ts";
import { advanceLedger, isLedgerEntry, type LedgerHead } from "./delta.ts";
import { boundBranchOf } from "./head-evidence.ts";
import { impactFacts, type ImpactFact } from "./impact.ts";
import { bindingReceipts, LAUNCH_ENTRY_TYPE } from "./launch-record.ts";
import { monitorHistory, monitorKey, START } from "./monitor-witness.ts";
import { ancestry, IN, record, type Row, rows } from "./rotation-journal.ts";
import { checkRun, isWitness, matchedParts, ROTATED, type Witness, WITNESS_ENTRY_TYPE, WITNESS_FAIL_ENTRY_TYPE } from "./witness.ts";

interface Proof { runs: Witness[]; fails: Witness[]; impacts: ImpactFact[] }
interface History extends Proof { receipts: ReturnType<typeof bindingReceipts> }
interface Launcher { file: string; session: string }
interface Manager {
	getSessionId(): string;
	getSessionFile?(): string | undefined;
	getHeader?(): { id: string; parentSession?: string } | null;
	getBranch(): Iterable<unknown>;
}

// Progress, waits, owner, spend and new verdict records can change without defining a different task or test.
function scope(task: Task) {
	const { recorded: _records, ...check } = task.check ?? {};
	return { id: task.id, uid: task.uid, origin: task.origin, subject: task.subject, description: task.description,
		binding: boundBranchOf(task), anchor: task.anchor, check };
}

/** Walk the verified branches in chronological order. A clear/reimport, even of the identical uid,
 * severs the history. A witness predating this task or recorded for a different binding never enters this task's proof. */
function trace(sm: Manager, task: Task, file: string, branch: Row[], readChild?: (files: string[], launcher: Launcher) => Proof): History {
	const session = sm.getSessionId();
	const ancestors = ancestry(session, file, branch);
	const bindings = new Map<string, { launcher: Launcher; files: Set<string> }>();
	const proof: History = { runs: [], fails: [], impacts: [], receipts: [] };
	const expected = scope(task);
	const commands = commandsOf(task);
	const matches = (candidate: Task) => isDeepStrictEqual(scope(candidate), expected);
	const add = (run: Witness, fails: boolean, source: boolean) => {
		if (!commands || !run.checkout || !isAbsolute(run.checkout) || !run.toolCallId) return;
		const plan = checkRun(run.command);
		if (!plan || !matchedParts(plan, commands).length) return;
		// Evidence can refer to a different repository under the normal relocation rule. A transfer cannot.
		const heads = run.heads.filter(h => h.repo === expected.binding?.repo && h.ref === expected.binding.ref);
		if (heads.length) (fails ? proof.fails : proof.runs).push({ ...run, heads, [ROTATED]: { source, matches } });
	};
	const addFacts = (facts: ImpactFact[], source: boolean) => {
		for (const fact of facts) {
			if ("analysis" in fact) proof.impacts.push(fact);
			else if (fact.item === task.uid && fact.start === expected.binding?.start && fact.heads.every(h =>
				h.repo === expected.binding?.repo && h.ref === expected.binding.ref)) {
				proof.impacts.push({ ...fact, [ROTATED]: { source, matches } });
			}
		}
	};
	const owners = [...ancestors.reverse(), { file, session, branch }];
	const monitors = monitorHistory(owners).runs;
	const eligible = new Set<string>();
	for (const owner of owners) {
		let head: LedgerHead | undefined, same = false;
		for (const row of owner.branch) {
			if (isLedgerEntry(row)) {
				const next = advanceLedger(head, row);
				if (!next || head === next) throw new Error("invalid ledger history");
				head = next;
				const candidate = head.snapshot.tasks.find(t => t.uid === task.uid);
				same = !!candidate && candidate.status !== "deleted" && matches(candidate);
				if (!same) {
					bindings.clear();
					eligible.clear();
					proof.runs.length = proof.fails.length = proof.impacts.length = proof.receipts.length = 0;
				}
				continue;
			}
			if (!same || !record(row.data)) continue;
			const data = row.data;
			if (monitorKey(data.waitId)) {
				const monitor = monitors.get(data.waitId);
				if (row.customType === START && monitor?.launch === row && task.uid && monitor.start.items.includes(task.uid)) eligible.add(data.waitId);
				if (monitor?.result === row && monitor.start.session !== session && eligible.has(data.waitId)) {
					if ((row.customType === WITNESS_ENTRY_TYPE || row.customType === WITNESS_FAIL_ENTRY_TYPE) && isWitness(data)) {
						add(data, row.customType === WITNESS_FAIL_ENTRY_TYPE, true);
					} else addFacts(impactFacts(monitor.start.session, [row]), true);
				}
				continue;
			}
			if (data.session !== owner.session) continue;
			if (row.customType === LAUNCH_ENTRY_TYPE && data.v === 1 && data.item === task.uid && typeof data.run === "string" && data.run && typeof data.file === "string" && isAbsolute(data.file)) {
				if (owner.session !== session) proof.receipts.push(...bindingReceipts(owner.session, [row]));
				// Fallback files can arrive in a successor, but the run's original launcher and the child's parent link do not move.
				const known = bindings.get(data.run);
				if (known) known.files.add(data.file);
				else if (owner.session !== session) bindings.set(data.run, { launcher: owner, files: new Set([data.file]) });
			} else if (owner.session !== session && (row.customType === WITNESS_ENTRY_TYPE || row.customType === WITNESS_FAIL_ENTRY_TYPE) && isWitness(data)) {
				add(data, row.customType === WITNESS_FAIL_ENTRY_TYPE, true);
			} else if (owner.session !== session) addFacts(impactFacts(owner.session, [row]), true);
		}
	}
	if (!readChild) return proof;
	for (const { launcher, files } of bindings.values()) {
		const child = readChild([...files], launcher);
		for (const run of child.runs) add(run, false, false);
		for (const run of child.fails) add(run, true, false);
		addFacts(child.impacts, false);
	}
	return proof;
}

export function inheritedProof(sm: Manager, task: Task | undefined, readChild?: (files: string[], launcher: Launcher) => Proof): History {
	const empty: History = { runs: [], fails: [], impacts: [], receipts: [] };
	if (!task?.uid || !boundBranchOf(task)) return empty;
	try {
		const header = sm.getHeader?.();
		if (!header?.parentSession || header.id !== sm.getSessionId()) return empty;
		const file = sm.getSessionFile?.();
		if (!file) return empty;
		const branch = rows(sm.getBranch());
		const first = branch[0];
		if (first?.customType !== IN || !record(first.data) || first.data.file !== header.parentSession) return empty;
		return trace(sm, task, file, branch, readChild);
	} catch { return empty; } // A broken chain requires a fresh run, never a looser completion rule.
}
