/**
 * The `todo:changed` event (CONTRACT.md, Event `todo:changed`): the full list, and the check phase of each task the change touched, by
 * uid, so the close guard, sb's train wake and the widget need not derive phases. A phase may read the bound branch (check-status.ts),
 * so the event is published after those reads, in order: one session's events go out in the order its changes committed.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskState } from "../state/state.ts";
import type { Task } from "../tool/types.ts";
import { checkOf } from "./check.ts";
import { checkFacts, type Phase } from "./check-status.ts";
import { CHANGED_EVENT, toChangedEvent } from "./contract.ts";
import { cachedGitReads, mapLimited } from "./git-branch.ts";
import { boundBranchOf } from "./head-evidence.ts";
import type { ImpactFact } from "./impact.ts";
import { completionProof, type ProofSession } from "./nested-view.ts";
import type { Witness } from "./witness.ts";

type Manager = ProofSession["sessionManager"];

/** Each session's manager, so a change that comes with no context (a run's spend) reads the session's witnessed runs. */
const managers = new Map<string, Manager>();
const chains = new Map<string, Promise<void>>();

export function notePhaseSession(session: string, manager: Manager): void {
	managers.set(session, manager);
}

/** The manager `notePhaseSession` last noted for `session`, if any. */
export function phaseSession(session: string): Manager | undefined {
	return managers.get(session);
}

export function forgetPhaseSession(session: string): void {
	managers.delete(session);
	chains.delete(session);
}

/** Reuse the gate's proof only for the updated task. Its child runs and inherited impact facts are not session-wide. */
interface JudgedTask {
	id: number;
	runs: () => readonly Witness[];
	fails: () => readonly Witness[];
	impacts: () => readonly ImpactFact[];
}

/** A placement can touch several tasks. Only bound tasks consult witnesses. */
async function phasesOf(tasks: readonly Task[], ctx?: ProofSession, judged?: JudgedTask): Promise<Record<string, Phase>> {
	const keyed = tasks.filter((t): t is Task & { uid: string } => typeof t.uid === "string");
	const bindings = keyed.flatMap(t => (checkOf(t) && boundBranchOf(t)) ?? []);
	const phases = await cachedGitReads("event", () => mapLimited(keyed, async (t) => {
		const proof = boundBranchOf(t) && (judged?.id === t.id ? judged : ctx && completionProof(ctx, t));
		return (await checkFacts(t, proof?.runs() ?? [], proof?.fails() ?? [], proof?.impacts() ?? []))?.phase ?? "none";
	}), bindings);
	return Object.fromEntries(keyed.map((t, i) => [t.uid, phases[i]]));
}

/**
 * Publish `todo:changed` for `state` with the phases of `touched` (copied now, so a later change cannot reach the payload), after the
 * events of `sessionId` queued before it. Resolves once it is published; rejects when a listener throws, as `emit` did, without stopping
 * the events queued after it.
 */
export function emitChanged(pi: ExtensionAPI, sessionId: string, state: TaskState, touched: readonly Task[], judged?: JudgedTask): Promise<void> {
	const event = toChangedEvent(sessionId, state);
	const picked = structuredClone(touched) as Task[];
	const next = (chains.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
		const manager = managers.get(sessionId);
		const ctx = manager ? { sessionManager: manager } : undefined;
		try {
			event.phases = await phasesOf(picked, ctx, judged);
		} catch (error) {
			console.warn(`[pi-todo-ledger] todo:changed without phases: ${error instanceof Error ? error.message : String(error)}`);
		}
		pi.events.emit(CHANGED_EVENT, event);
	});
	chains.set(sessionId, next);
	return next;
}
