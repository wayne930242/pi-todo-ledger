/**
 * Expansion: a checked template and a call's params and authorization become the todos to append, or the one reason the call is
 * refused. Pure: it reads the list only to refuse a second open expansion of the same run, and writes nothing.
 */

import { applyCheck, checkInputError } from "../ledger/check.ts";
import type { AppendItem } from "../ledger/import-snapshot.ts";
import type { Check, CheckInput, Task } from "../tool/types.ts";
import { FLOW_NAMESPACE, type FlowMetadata, flowOf } from "./metadata.ts";
import { type FlowStep, type FlowTemplate, render } from "./template.ts";

export const APPROVAL_PREFIX = "Needs approval: ";

export interface FlowInput {
	params?: unknown;
	auth?: unknown;
}

export interface Expansion {
	key: string;
	/** Every param's value, defaults filled in, in declaration order. */
	values: Map<string, string>;
	items: AppendItem[];
	/** The ids of the steps that still use `anchor:`, read for one release. */
	anchored: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

const isOpen = (task: Task) => task.status === "pending" || task.status === "in_progress";

function paramValues(template: FlowTemplate, given: unknown): Map<string, string> | string {
	if (given !== undefined && !isRecord(given)) return "params must be an object of name to string value";
	const input = given ?? {};
	const declared = [...template.params.keys()];
	const undeclared = Object.keys(input).filter((name) => !template.params.has(name));
	if (undeclared.length) {
		return `flow ${template.flow} declares no param ${undeclared.join(", ")} (declared: ${declared.length ? declared.join(", ") : "none"})`;
	}
	const values = new Map<string, string>();
	const missing: string[] = [];
	for (const [name, param] of template.params) {
		const value = input[name];
		if (value === undefined) {
			if (param.default === undefined) missing.push(name);
			else values.set(name, param.default);
			continue;
		}
		if (typeof value !== "string") return `param ${name} must be a string`;
		if (!param.matcher.test(value)) return `param ${name} ${JSON.stringify(value)} does not match ${param.pattern}`;
		values.set(name, value);
	}
	if (missing.length) return `flow ${template.flow} needs param ${missing.join(", ")}`;
	return values;
}

function description(step: FlowStep, values: ReadonlyMap<string, string>): string | undefined {
	const lines: string[] = [];
	if (step.do) lines.push(render(step.do, values));
	if (step.approve) {
		lines.push(`Approval: ask the user "${render(step.approve, values)}" and stop until they answer; quote their words in this todo's evidence.`);
	}
	if (step.run) lines.push(`${step.monitor ? "Run under MonitorCreate" : "Run"}: ${render(step.run, values)}`);
	if (step.waits) lines.push(`Waits on: ${render(step.waits, values)} (set waitsOn when the wait starts)`);
	return lines.length ? lines.join("\n") : undefined;
}

/** The todos `template` expands into for this call, or why it is refused. */
export function expandTemplate(template: FlowTemplate, input: FlowInput, tasks: readonly Task[]): { expansion: Expansion } | { error: string } {
	const values = paramValues(template, input.params);
	if (typeof values === "string") return { error: values };
	if (input.auth !== undefined && typeof input.auth !== "string") return { error: "auth must be a string" };
	const auth = nonblank(input.auth) ? input.auth : undefined;
	if (template.auth === "required" && !auth) {
		return { error: `flow ${template.flow} needs auth: quote the user's own words that authorize this run` };
	}
	const key = render(template.key, values);
	if (!key.trim()) return { error: `flow ${template.flow} key ${JSON.stringify(template.key)} renders blank with these params; give values that name the run` };
	const open = tasks.filter((t) => {
		const flow = flowOf(t);
		return isOpen(t) && flow?.name === template.flow && flow.key === key;
	});
	if (open.length) {
		return {
			error: `flow ${template.flow} key ${key} already has open todos ${open.map((t) => `#${t.id}`).join(", ")}; finish or delete them before expanding it again`,
		};
	}
	// A step's check, its placeholders filled; a param can still render a command into more than one, which the check's rule refuses.
	const checks = new Map<string, Check>();
	for (const step of template.steps) {
		if (!step.commands && !step.verdicts) continue;
		const input: CheckInput = {
			...(step.setup ? { setup: step.setup.map((c) => render(c, values)) } : {}),
			...(step.commands ? { commands: step.commands.map((c) => render(c, values)) } : {}),
			...(step.verdicts ? { verdicts: step.verdicts.map((v) => ({ kind: v.kind, text: render(v.text, values) })) } : {}),
		};
		const shape = checkInputError(input);
		if (shape) return { error: `step ${step.id}: ${shape}` };
		const made = applyCheck({ id: 0, subject: "", status: "pending" }, input, new Date().toISOString());
		if ("error" in made) return { error: `step ${step.id}: ${made.error.replace(/^#0: /, "")}` };
		checks.set(step.id, made.check);
	}
	const position = new Map(template.steps.map((step, i) => [step.id, i + 1]));
	const items = template.steps.map((step): AppendItem => {
		const flow: FlowMetadata = { name: template.flow, rev: template.rev, step: step.id, key, ...(auth ? { auth } : {}) };
		const text = description(step, values);
		const subject = render(step.subject, values);
		return {
			subject: step.approve ? `${APPROVAL_PREFIX}${subject}` : subject,
			...(text ? { description: text } : {}),
			...(checks.has(step.id)
				? { check: checks.get(step.id)! }
				: { anchor: step.approve ? `The user approves, quoted: ${render(step.approve, values)}` : render(step.anchor!, values) }),
			blockedBy: step.after.map((id) => position.get(id)!),
			metadata: { [FLOW_NAMESPACE]: flow },
		};
	});
	const anchored = template.steps.filter((step) => step.anchor !== undefined).map((step) => step.id);
	return { expansion: { key, values, items, anchored } };
}
