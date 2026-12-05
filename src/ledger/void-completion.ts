import type { NamespaceValidator } from "./contract.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validMarker(value: unknown): boolean {
	return isRecord(value) && Object.keys(value).length === 1 && typeof value.why === "string" &&
		value.why.trim().length > 0 && Array.from(value.why).length <= 160;
}

export const validateVoid: NamespaceValidator = value => value === undefined || validMarker(value)
	? undefined : "must be { why: a nonblank reason of at most 160 characters }";

/** Why `metadata` declares void yet names another Straw Boss outcome, or `undefined`: a void completion never reads as a pass. */
export function voidConflict(metadata: Record<string, unknown> | undefined): string | undefined {
	const sb = metadata?.sb;
	const outcome = isRecord(sb) && isRecord(sb.result) ? sb.result.outcome : undefined;
	return outcome !== undefined && outcome !== "void" ? `metadata.void cannot stand beside metadata.sb.result.outcome ${JSON.stringify(outcome)}` : undefined;
}

/** metadata.void is the ledger contract. Also recognize the existing Straw Boss train outcome without requiring that extension. */
export function declaresVoid(metadata: Record<string, unknown> | undefined): boolean {
	const sb = metadata?.sb;
	return validMarker(metadata?.void) || (isRecord(sb) && isRecord(sb.result) && sb.result.outcome === "void");
}
