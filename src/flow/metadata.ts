/**
 * `metadata.flow`: which template, revision, step, and run (`key`) a todo was expanded from, and the authorization quoted when it
 * was. The ledger owns this namespace and checks its shape on every change; it records provenance, never progress.
 */

import type { NamespaceValidator } from "../ledger/contract.ts";
import type { Task } from "../tool/types.ts";

export const FLOW_NAMESPACE = "flow";

export interface FlowMetadata {
	name: string;
	rev: number;
	step: string;
	key: string;
	/** The user's words that authorized the expansion; present when the call quoted them. */
	auth?: string;
}

const FIELDS = ["name", "rev", "step", "key", "auth"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Why `value` is no `metadata.flow`, or `undefined` when it is one. */
export function flowMetadataError(value: unknown): string | undefined {
	if (!isRecord(value)) return "must be an object { name, rev, step, key, auth? }";
	const extra = Object.keys(value).filter((k) => !FIELDS.includes(k));
	if (extra.length) return `unknown field ${extra.map((k) => `"${k}"`).join(", ")} (known: ${FIELDS.join(", ")})`;
	if (!nonblank(value.name)) return "name must be a non-empty string";
	if (!Number.isSafeInteger(value.rev) || (value.rev as number) < 1) return "rev must be a whole number from 1";
	if (!nonblank(value.step)) return "step must be a non-empty string";
	if (!nonblank(value.key)) return "key must be a non-empty string";
	if (value.auth !== undefined && !nonblank(value.auth)) return "auth must be a non-empty string when present";
	return undefined;
}

/** Accepts a valid value, and the removal of the key (`metadata: { flow: null }`). */
export const validateFlowMetadata: NamespaceValidator = (value) => (value === undefined ? undefined : flowMetadataError(value));

export function flowOf(task: Task): FlowMetadata | undefined {
	const value = task.metadata?.[FLOW_NAMESPACE];
	return flowMetadataError(value) === undefined ? (value as FlowMetadata) : undefined;
}
