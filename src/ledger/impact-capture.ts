/** Validate an explicit analyzer request. The result still needs the normal checkout confirmation and an observed exit zero. */
import type { BoundBranch } from "./head-evidence.ts";
import { pathIdentity } from "./git-branch.ts";
import type { Certificate, ImpactRequest, LedgerContext } from "./impact.ts";
import { plainHistory, policyFor } from "./impact-git.ts";
import { bindingReceipts } from "./launch-record.ts";
import { readSessionLedger } from "./session-tail.ts";

interface Target { uid?: string; parentFile?: string; binding: BoundBranch; parts: string[] }

function launched(ctx: LedgerContext, { uid, parentFile, binding }: Target): boolean {
	const parent = parentFile ? readSessionLedger(parentFile) : undefined;
	if (typeof parent === "string") return false;
	const receipts = parent?.bindings ?? bindingReceipts(ctx.sessionManager.getSessionId(), ctx.sessionManager.getBranch());
	return receipts.some(r => r.item === uid && r.binding.ref === binding.ref && r.binding.repo === binding.repo &&
		r.binding.start === binding.start && r.binding.worktree === binding.worktree);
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
