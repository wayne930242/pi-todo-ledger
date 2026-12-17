/** A carry is a join of two real calls. It never becomes a witness that can feed another carry. */
import type { BoundBranch } from "./head-evidence.ts";
import { type Impact, type ImpactFact, impactPrefix, partKey } from "./impact.ts";
import { pathIdentity } from "./git-branch.ts";
import { policyFor } from "./impact-git.ts";
import { attemptRef, type AttemptRef, checkRun, matchedParts, MAX_WITNESSED_COMMAND, type Witness } from "./witness.ts";

export interface Reused {
	kind: "impact";
	from: string;
	source: AttemptRef;
	proof: AttemptRef;
	declaredAt: string;
	analyzer: string;
}

const later = (a: string, b: string) => !(Date.parse(a) < Date.parse(b));
const eligible = (part: string) => /^[\w@./:+-]+(?: [\w@./:+=-]+)+$/.test(part) && !/^(?:cd|git|sb) /.test(part);
const onBranch = (binding: BoundBranch, run: Witness) => run.heads.filter(h => h.repo === binding.repo && h.ref === binding.ref);

/** A stricter match than same-head coverage: no narrowing arguments, alternate directory or partial batch. */
function sources(part: string, parts: string[], binding: BoundBranch, runs: readonly Witness[], fails: readonly Witness[], facts: readonly ImpactFact[]) {
	if (!binding.start || !binding.worktree || !eligible(part)) return [];
	const key = partKey(part);
	const stops = facts.filter(f => "analysis" in f && !f.analysis && (!f.keys || f.keys.includes(key))).map(f => f.at);
	for (const fail of fails) {
		const run = checkRun(fail.command);
		if (run && onBranch(binding, fail).length && matchedParts(run, [part]).length) stops.push(fail.at);
	}
	const checkout = pathIdentity(binding.worktree);
	return runs.flatMap(run => {
		if (run.impactSource !== true || !run.checkout || stops.some(at => later(at, run.at))) return [];
		const plan = checkRun(run.command);
		if (!plan || !plan.steps.some(s => s.core === part) || !matchedParts(plan, parts).length || pathIdentity(run.checkout) !== checkout) return [];
		return onBranch(binding, run).map(h => ({ run, sha: h.sha }));
	}).sort((a, b) => b.run.at.localeCompare(a.run.at));
}

export function carried(item: string | undefined, binding: BoundBranch, head: string, parts: string[], runs: readonly Witness[], fails: readonly Witness[], facts: readonly ImpactFact[]): Array<Reused | undefined> {
	const proofs = facts.filter((f): f is Impact => !("analysis" in f) && !!item && f.item === item && f.start === binding.start &&
		f.base !== head && onBranch(binding, f).some(h => h.sha === head));
	if (!proofs.length) return [];
	return parts.map(part => {
		const key = partKey(part);
		for (const proof of proofs) {
			if (!proof.parts.includes(part) || facts.some(f => "analysis" in f && f.analysis && (!f.keys || f.keys.includes(key)) && later(f.at, proof.at))) continue;
			const source = sources(part, parts, binding, runs, fails, facts).find(s => s.sha === proof.base && !later(s.run.at, proof.at) &&
				pathIdentity(s.run.checkout!) === pathIdentity(proof.checkout!));
			if (source) return { kind: "impact", from: proof.base, source: attemptRef(source.run), proof: attemptRef(proof), declaredAt: proof.declared.at, analyzer: proof.declared.command };
		}
	});
}

/** Suggest a single candidate group. The caller, not this read, decides whether to run project code. */
export async function carryHint(binding: BoundBranch, head: string, parts: string[], missing: string[], runs: readonly Witness[], fails: readonly Witness[], facts: readonly ImpactFact[]): Promise<string | undefined> {
	if (!missing.length) return;
	const candidates = parts.flatMap(part => {
		const source = sources(part, parts, binding, runs, fails, facts).find(s => missing.includes(part) ? s.sha !== head : s.sha === head);
		return source ? [{ part, sha: source.sha }] : [];
	});
	const sha = candidates.find(c => c.sha !== head)?.sha ?? candidates[0]?.sha;
	if (!sha) return;
	const declaration = await policyFor(binding, head, sha);
	if (typeof declaration === "string") return;
	const args = candidates.filter(c => c.sha === sha).map(c => `--part '${c.part}'`).join(" ");
	const command = `${impactPrefix(declaration.command)} --base ${sha} ${args}`;
	if (command.length <= MAX_WITNESSED_COMMAND) return sha === head ? `after a fix commit: ${command}` : command;
}

export const reason = (r: Reused) => `unaffected per ${r.analyzer} @ ${r.declaredAt.slice(0, 12)}, run ${r.proof.toolCallId} in session ${r.proof.session.slice(0, 8)}`;
