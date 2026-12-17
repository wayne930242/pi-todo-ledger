/** Validate an explicit analyzer request. The result still needs the normal checkout confirmation and an observed exit zero. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BoundBranch } from "./head-evidence.ts";
import type { CheckRun } from "./witness.ts";
import { pathIdentity } from "./git-branch.ts";
import type { Certificate, ImpactRequest, LedgerContext } from "./impact.ts";
import { plainHistory, policyFor } from "./impact-git.ts";
import { bindingReceipts } from "./launch-record.ts";
import { inheritedProof } from "./rotation-proof.ts";
import { getState } from "../state/store.ts";
import { readSessionLedger } from "./session-tail.ts";

interface Target { uid?: string; parentFile?: string; binding: BoundBranch; parts: string[] }

/** Do not infer shell directory semantics from an unquoted token (tilde, OLDPWD, CDPATH or `..` across symlinks). */
export function exactDirectory(command: string, run: CheckRun): boolean {
	if (/[\r\n<]/.test(command)) return false;
	if (run.cd === undefined) return true;
	const literal = /^[ \t]*cd[ \t]+(\/[\w./+@-]*)[ \t]*&&/.exec(command)?.[1];
	return literal === run.cd && !literal.split("/").includes("..");
}

/** The local declaration is only a cheap opt-in to extra checks. Only the trusted Git object can authorize the analyzer. */
export async function sourceCandidate(dir: string, head: string, bindings: BoundBranch[]): Promise<boolean> {
	return bindings.some(b => b.start) && existsSync(join(dir, ".pi/ledger-impact.json")) && await plainHistory(dir, head).catch(() => false);
}

function launched(ctx: LedgerContext, { uid, parentFile, binding }: Target): boolean {
	const parent = parentFile ? readSessionLedger(parentFile) : undefined;
	if (typeof parent === "string") return false;
	const matches = (r: ReturnType<typeof bindingReceipts>[number]) => r.item === uid && r.binding.ref === binding.ref && r.binding.repo === binding.repo &&
		r.binding.start === binding.start && r.binding.worktree === binding.worktree;
	if (parent) return parent.bindings.some(matches);
	const sm = ctx.sessionManager;
	if (bindingReceipts(sm.getSessionId(), sm.getBranch()).some(matches)) return true;
	const task = getState(sm.getSessionId()).tasks.find(t => t.uid === uid);
	return inheritedProof(sm, task).receipts.some(matches);
}

export async function certify(ctx: LedgerContext, request: ImpactRequest, targets: Target[], dir: string, head: string): Promise<Certificate | string> {
	const { parts, base, analyzer } = request;
	if (base === head) return "need a distinct source commit";
	const target = targets.find(t => t.uid && t.binding.start && t.binding.worktree && pathIdentity(t.binding.worktree) === pathIdentity(dir) && launched(ctx, t));
	if (!target) return "no matching launch binding for this checkout";
	if (!await plainHistory(dir, head).catch(() => false)) return "not a root checkout with plain history (check grafts and replacements)";
	const declared = await policyFor(target.binding, head, base);
	if (typeof declared === "string") return declared;
	if (declared.command !== analyzer) return "command does not match the project declaration";
	return { base, parts, declared, start: target.binding.start!, item: target.uid! };
}
