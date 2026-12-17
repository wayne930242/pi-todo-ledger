/**
 * The `todo:changed` event (CONTRACT.md, Event `todo:changed`): the full list, and the check phase of each task the change touched, by
 * uid, so the close guard, sb's train wake and the widget need not derive phases. A phase may read the bound branch (check-status.ts),
 * so the event is published after those reads, in order: one session's events go out in the order its changes committed.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskState } from "../state/state.ts";
import type { Task } from "../tool/types.ts";
import { checkFacts, type Phase } from "./check-status.ts";
import { CHANGED_EVENT, toChangedEvent } from "./contract.ts";
import { mapLimited } from "./git-branch.ts";
import { type ImpactFact, impactsOn } from "./impact.ts";
import { childProof } from "./nested-view.ts";
import { inheritedProof } from "./rotation-proof.ts";
import { failuresOn, type Witness, witnessesOn } from "./witness.ts";

type Manager = { getSessionId(): string; getBranch(): Iterable<unknown>; getSessionFile?(): string | undefined };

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

/** The runs a phase is judged on: the given ones, else the session's own witnessed runs on its branch. */
export interface PhaseRuns {
	runs?: () => readonly Witness[];
	fails?: () => readonly Witness[];
	impacts?: () => readonly ImpactFact[];
}

/** The phase of each task of `tasks` that has a uid, in list order. A git read that gives no answer leaves the phase it can show. */
export async function phasesOf(tasks: readonly Task[], runs: readonly Witness[], fails: readonly Witness[], impacts: readonly ImpactFact[] = [], manager?: Manager): Promise<Record<string, Phase>> {
	const keyed = tasks.filter((t): t is Task & { uid: string } => typeof t.uid === "string");
	const phases = await mapLimited(keyed, async (t) => {
		const prior = manager && inheritedProof(manager, t, (files, launcher) => childProof(t, files, launcher));
		return (await checkFacts(t, prior ? [...prior.runs, ...runs] : runs, prior ? [...prior.fails, ...fails] : fails,
			prior ? [...prior.impacts, ...impacts] : impacts))?.phase ?? "none";
	});
	return Object.fromEntries(keyed.map((t, i) => [t.uid, phases[i]]));
}

/**
 * Publish `todo:changed` for `state` with the phases of `touched` (copied now, so a later change cannot reach the payload), after the
 * events of `sessionId` queued before it. Resolves once it is published; rejects when a listener throws, as `emit` did, without stopping
 * the events queued after it.
 */
export function emitChanged(pi: ExtensionAPI, sessionId: string, state: TaskState, touched: readonly Task[], given: PhaseRuns = {}): Promise<void> {
	const event = toChangedEvent(sessionId, state);
	const picked = structuredClone(touched) as Task[];
	const next = (chains.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
		const manager = managers.get(sessionId);
		const ctx = manager ? { sessionManager: manager } : undefined;
		try {
			const runs = given.runs?.() ?? (ctx ? witnessesOn(ctx) : []);
			const fails = given.fails?.() ?? (ctx ? failuresOn(ctx) : []);
			const impacts = given.impacts?.() ?? (ctx ? impactsOn(ctx) : []);
			event.phases = await phasesOf(picked, runs, fails, impacts, given.runs ? undefined : manager);
		} catch (error) {
			console.warn(`[pi-todo-ledger] todo:changed without phases: ${error instanceof Error ? error.message : String(error)}`);
		}
		pi.events.emit(CHANGED_EVENT, event);
	});
	chains.set(sessionId, next);
	return next;
}
