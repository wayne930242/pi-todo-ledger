/** Impact analysis is not a check run. Keep its identity separate at both journal boundaries. */
import { createHash } from "node:crypto";
import { commitId, type Declaration, npmScript } from "./impact-git.ts";
import type { Task } from "../tool/types.ts";
import { ATTEMPT_ENTRY_TYPE, type AttemptRef, checkRun, type CheckRun, isWitness, normalize, ROTATED, type Witness } from "./witness.ts";

export const IMPACT = "todo/impact";
export const IMPACT_STOP = "todo/impact-stop";

export interface ImpactRequest {
	base: string;
	parts: string[];
	analyzer: string;
}

/** npm consumes the separator; it belongs to the invocation, not the trusted declaration. */
export const impactPrefix = (analyzer: string) => npmScript(analyzer) ? `${analyzer} --` : analyzer;

/** No prefix matches, expansions, alternates, duplicate flags or concatenated quotes in the protocol. */
export function impactRequest(run: CheckRun): ImpactRequest | "invalid npm forwarding" | undefined {
	if (run.steps.length !== 1 || run.pin) return;
	const { words } = run.steps[0];
	const at = words.indexOf("--base");
	if (at < 1 || !words[at + 1] || !commitId(words[at + 1])) return;
	const prefix = words.slice(0, at).join(" ");
	const analyzer = words[0] === "npm" ? words.slice(0, at - 1).join(" ") : prefix;
	const parts: string[] = [];
	for (let i = at + 2; i < words.length; i += 2) {
		const part = /^'([^'\r\n]+)'$/.exec(words[i + 1] ?? "")?.[1];
		if (words[i] !== "--part" || !part || normalize(part) !== part || parts.includes(part)) return;
		parts.push(part);
	}
	if (!parts.length) return;
	// Keep malformed analysis out of ordinary prefix-based check matching.
	if (prefix !== impactPrefix(analyzer)) return "invalid npm forwarding";
	return { analyzer, base: words[at + 1], parts };
}

export interface Certificate {
	base: string;
	parts: string[];
	declared: Declaration;
	start: string;
	item: string;
}
export interface Impact extends Witness, Certificate {}

/** A non-witness stores no command text. An old, unscoped failure conservatively vetoes every older source. */
export const partKey = (part: string) => createHash("sha256").update(part).digest("hex");
interface Stop extends AttemptRef {
	at: string;
	keys?: string[];
	analysis: boolean;
}
export type ImpactFact = Impact | Stop;

/** A predecessor's analysis is scoped just like its witnesses. Stops never grant credit. */
export function scopedProof(task: Task, runs: readonly Witness[], fails: readonly Witness[], impacts: readonly ImpactFact[]) {
	const eligible = (run: Witness) => run[ROTATED]?.matches(task) ?? true;
	return { runs: runs.filter(eligible), fails: fails.filter(eligible), impacts: impacts.filter(f => "analysis" in f || eligible(f)) };
}
export type LedgerContext = { sessionManager: { getSessionId(): string; getBranch(): Iterable<unknown> } };
const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

export function impactFacts(session: string, entries: Iterable<unknown>): ImpactFact[] {
	const facts: ImpactFact[] = [];
	for (const e of entries) {
		if (!record(e) || e.type !== "custom" || !record(e.data)) continue;
		const d = e.data;
		if (d.v !== 1 || d.session !== session || typeof d.toolCallId !== "string" || typeof d.at !== "string") continue;
		if (e.customType === ATTEMPT_ENTRY_TYPE || e.customType === IMPACT_STOP) {
			const keys = Array.isArray(d.invalidates) && d.invalidates.length && d.invalidates.every(k => typeof k === "string") ? d.invalidates : undefined;
			facts.push({ session, toolCallId: d.toolCallId, at: d.at, keys, analysis: e.customType === IMPACT_STOP });
		} else if (e.customType === IMPACT && isWitness(d) && d.heads.length === 1 && typeof d.checkout === "string" &&
			typeof d.item === "string" && typeof d.start === "string" && typeof d.base === "string" && commitId(d.base) &&
			Array.isArray(d.parts) && d.parts.every(p => typeof p === "string") && record(d.declared) &&
			typeof d.declared.at === "string" && commitId(d.declared.at) && typeof d.declared.command === "string") {
			// Older journals could certify npm calls whose flags never reached the script.
			const run = checkRun(d.command);
			const request = run && impactRequest(run);
			const parts = d.parts;
			if (!request || typeof request === "string" || request.analyzer !== d.declared.command || request.base !== d.base ||
				request.parts.length !== parts.length || request.parts.some((p, i) => p !== parts[i])) continue;
			facts.push({ ...d, item: d.item, start: d.start, base: d.base, parts: d.parts, declared: { at: d.declared.at, command: d.declared.command } });
		}
	}
	return facts;
}
export const impactsOn = ({ sessionManager }: LedgerContext) => impactFacts(sessionManager.getSessionId(), sessionManager.getBranch());
