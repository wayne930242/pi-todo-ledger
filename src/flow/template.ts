/**
 * Flow templates: a YAML file that describes a fixed sequence of todos, each with its anchor, which the `flow` tool expands into
 * the list in one write (CONTRACT.md, "Flow templates"). This module reads one file into a checked template, or into the reasons it
 * cannot; it touches no list. A template only describes a shape: once expanded, the todos are the record and the file is not read again.
 */

import { parseDocument } from "yaml";
import { type CheckVerdict, VERDICT_KINDS, type VerdictKind } from "../tool/types.ts";

/** What a value matches when its param names no `pattern`: letters, digits, and `._@/+-`. */
export const DEFAULT_PARAM_PATTERN = "[A-Za-z0-9._@/+-]+";

const FLOW_NAME = /^[a-z0-9][a-z0-9-]*$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const STEP_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** `{{name}}`, spaces allowed inside the braces. Text such as `{{.State}}` is no placeholder and stays as written. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

const TOP_FIELDS = ["flow", "rev", "summary", "auth", "key", "params", "steps"] as const;
const PARAM_FIELDS = ["doc", "pattern", "default"] as const;
const STEP_FIELDS = ["id", "after", "subject", "do", "setup", "commands", "verdicts", "anchor", "run", "monitor", "waits", "approve"] as const;
/** Step fields that may hold placeholders, with the template's `key`. */
const RENDERED_STEP_FIELDS = ["subject", "do", "anchor", "run", "waits", "approve"] as const;

export type FlowAuth = "required" | "none";

export interface FlowParam {
	doc?: string;
	/** The pattern as written, or the default one. */
	pattern: string;
	/** Matches a whole value: the pattern is wrapped in `^(?:…)$`. */
	matcher: RegExp;
	/** A param without a default is required. */
	default?: string;
}

export interface FlowStep {
	id: string;
	after: string[];
	subject: string;
	do?: string;
	/** The step's check: commands prepared by `setup`, witnessed `commands`, and `verdicts`, each text with placeholders. */
	setup?: string[];
	commands?: string[];
	verdicts?: CheckVerdict[];
	/** The legacy form of the check, read for one release: absent when the step has a check, and on an `approve` step. */
	anchor?: string;
	run?: string;
	monitor: boolean;
	waits?: string;
	approve?: string;
}

export interface FlowTemplate {
	flow: string;
	rev: number;
	summary: string;
	auth: FlowAuth;
	key: string;
	params: Map<string, FlowParam>;
	/** In an order where every step comes after the steps it names in `after`, else as written. */
	steps: FlowStep[];
	file: string;
}

/** A file that is not a valid template; `flow` is the name it was read for, its file name in a catalog. */
export interface BrokenTemplate {
	file: string;
	flow?: string;
	errors: string[];
}

export type ParsedTemplate = { ok: true; template: FlowTemplate } | { ok: false; broken: BrokenTemplate };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** The placeholder names in `text`, in order of first use. */
export function placeholders(text: string): string[] {
	return [...new Set(Array.from(text.matchAll(PLACEHOLDER), (m) => m[1]!))];
}

/** `text` with every placeholder replaced by its value; the caller has checked that each is declared. */
export function render(text: string, values: ReadonlyMap<string, string>): string {
	return text.replace(PLACEHOLDER, (_whole, name: string) => values.get(name) ?? "");
}

function unknownFields(where: string, value: Record<string, unknown>, known: readonly string[]): string[] {
	return Object.keys(value)
		.filter((k) => !known.includes(k))
		.map((k) => `${where}: unknown field "${k}" (known: ${known.join(", ")})`);
}

function parseParams(raw: unknown, errors: string[]): Map<string, FlowParam> {
	const params = new Map<string, FlowParam>();
	if (raw === undefined) return params;
	if (!isRecord(raw)) {
		errors.push("params must be a mapping of name to { doc, pattern, default }");
		return params;
	}
	for (const [name, spec] of Object.entries(raw)) {
		const where = `params.${name}`;
		if (!PARAM_NAME.test(name)) errors.push(`${where}: a param name is letters, digits and _, not starting with a digit`);
		if (!isRecord(spec)) {
			errors.push(`${where} must be a mapping with doc, pattern, and default`);
			continue;
		}
		errors.push(...unknownFields(where, spec, PARAM_FIELDS));
		if (spec.doc !== undefined && typeof spec.doc !== "string") errors.push(`${where}.doc must be a string`);
		if (spec.pattern !== undefined && !nonblank(spec.pattern)) errors.push(`${where}.pattern must be a non-empty string`);
		const pattern = typeof spec.pattern === "string" && spec.pattern.trim() ? spec.pattern : DEFAULT_PARAM_PATTERN;
		let matcher: RegExp;
		try {
			matcher = new RegExp(`^(?:${pattern})$`, "u");
		} catch (error) {
			errors.push(`${where}.pattern is not a valid regular expression: ${(error as Error).message}`);
			continue;
		}
		// YAML reads `0.10` as the number 0.1 and `yes` as a string; a default is taken only as a quoted string.
		if (spec.default !== undefined && typeof spec.default !== "string") {
			errors.push(`${where}.default must be a string; quote it (YAML read ${JSON.stringify(spec.default)})`);
			continue;
		}
		if (typeof spec.default === "string" && !matcher.test(spec.default)) {
			errors.push(`${where}.default ${JSON.stringify(spec.default)} does not match its pattern ${pattern}`);
		}
		params.set(name, {
			...(typeof spec.doc === "string" ? { doc: spec.doc } : {}),
			pattern,
			matcher,
			...(typeof spec.default === "string" ? { default: spec.default } : {}),
		});
	}
	return params;
}

function parseStep(raw: unknown, index: number, errors: string[]): FlowStep | undefined {
	const where = `steps[${index}]`;
	if (!isRecord(raw)) {
		errors.push(`${where} must be a mapping`);
		return undefined;
	}
	const at = nonblank(raw.id) ? `step ${raw.id}` : where;
	const before = errors.length;
	errors.push(...unknownFields(at, raw, STEP_FIELDS));
	if (!nonblank(raw.id) || !STEP_ID.test(raw.id)) errors.push(`${at}: id must be letters, digits, _ and -, starting with a letter or digit`);
	if (!nonblank(raw.subject)) errors.push(`${at}: subject must be a non-empty string`);
	for (const field of ["do", "anchor", "run", "waits", "approve"] as const) {
		if (raw[field] !== undefined && !nonblank(raw[field])) errors.push(`${at}: ${field} must be a non-empty string`);
	}
	const after = raw.after ?? [];
	if (!Array.isArray(after) || !after.every(nonblank)) errors.push(`${at}: after must be a list of step ids`);
	if (raw.monitor !== undefined && typeof raw.monitor !== "boolean") errors.push(`${at}: monitor must be true or false`);
	if (raw.monitor === true && raw.run === undefined) errors.push(`${at}: monitor needs run, the command to watch`);
	for (const field of ["setup", "commands"] as const) {
		const list = raw[field];
		if (list !== undefined && !(Array.isArray(list) && list.length > 0 && list.every(nonblank))) errors.push(`${at}: ${field} must be a list of commands, one per entry`);
	}
	if (raw.verdicts !== undefined) {
		if (!Array.isArray(raw.verdicts) || raw.verdicts.length === 0) errors.push(`${at}: verdicts must be a list of { kind, text }`);
		else raw.verdicts.forEach((v, i) => {
			if (!isRecord(v) || Object.keys(v).some((k) => k !== "kind" && k !== "text") || !(VERDICT_KINDS as readonly string[]).includes(v.kind as string) || !nonblank(v.text)) {
				errors.push(`${at}: verdicts[${i}] must be { kind: ${VERDICT_KINDS.join(" | ")}, text }`);
			}
		});
	}
	const checked = raw.commands !== undefined || raw.verdicts !== undefined;
	if (raw.approve !== undefined && raw.anchor !== undefined) {
		errors.push(`${at}: an approve step takes no anchor; the user's approval is its anchor`);
	}
	if (raw.approve !== undefined && (checked || raw.setup !== undefined)) errors.push(`${at}: an approve step takes no check; the user's approval is its check`);
	if (raw.anchor !== undefined && (checked || raw.setup !== undefined)) errors.push(`${at}: write commands and verdicts, or anchor, not both`);
	if (raw.approve === undefined && raw.anchor === undefined && !checked) {
		errors.push(`${at}: commands or verdicts are required (how this step counts as done); setup alone shows nothing`);
	}
	if (errors.length > before) return undefined;
	return {
		id: raw.id as string,
		after: [...(after as string[])],
		subject: raw.subject as string,
		...(raw.do !== undefined ? { do: raw.do as string } : {}),
		...(raw.setup !== undefined ? { setup: [...(raw.setup as string[])] } : {}),
		...(raw.commands !== undefined ? { commands: [...(raw.commands as string[])] } : {}),
		...(raw.verdicts !== undefined ? { verdicts: (raw.verdicts as Array<{ kind: VerdictKind; text: string }>).map((v) => ({ kind: v.kind, text: v.text })) } : {}),
		...(raw.anchor !== undefined ? { anchor: raw.anchor as string } : {}),
		...(raw.run !== undefined ? { run: raw.run as string } : {}),
		monitor: raw.monitor === true,
		...(raw.waits !== undefined ? { waits: raw.waits as string } : {}),
		...(raw.approve !== undefined ? { approve: raw.approve as string } : {}),
	};
}

/**
 * The steps in dependency order, stable by position: a step comes right after the last step it waits on, unless an earlier-written
 * step is also ready. Reports a duplicate id, an `after` naming no step or the step itself, and a cycle.
 */
function orderSteps(steps: FlowStep[], errors: string[]): FlowStep[] {
	const byId = new Map<string, FlowStep>();
	for (const step of steps) {
		if (byId.has(step.id)) errors.push(`step ${step.id}: duplicate step id`);
		byId.set(step.id, step);
	}
	for (const step of steps) {
		for (const dep of step.after) {
			if (dep === step.id) errors.push(`step ${step.id}: after names the step itself`);
			else if (!byId.has(dep)) errors.push(`step ${step.id}: after names ${dep}, which is no step of this flow`);
		}
	}
	if (errors.length) return steps;
	const placed = new Set<string>();
	const ordered: FlowStep[] = [];
	while (ordered.length < steps.length) {
		const next = steps.find((s) => !placed.has(s.id) && s.after.every((dep) => placed.has(dep)));
		if (!next) {
			const stuck = steps.filter((s) => !placed.has(s.id)).map((s) => s.id);
			errors.push(`steps ${stuck.join(", ")} wait on each other in a cycle`);
			return steps;
		}
		placed.add(next.id);
		ordered.push(next);
	}
	return ordered;
}

/** Read one template file's text. Every problem in it is reported, not only the first. */
export function parseTemplate(text: string, file: string): ParsedTemplate {
	const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, merge: false, schema: "core", strict: true });
	if (doc.errors.length) return { ok: false, broken: { file, errors: doc.errors.map((e) => `YAML: ${e.message}`) } };
	let raw: unknown;
	try {
		raw = doc.toJS({ maxAliasCount: 50 });
	} catch (error) {
		return { ok: false, broken: { file, errors: [`YAML: ${(error as Error).message}`] } };
	}
	if (!isRecord(raw)) return { ok: false, broken: { file, errors: ["a template is a YAML mapping with flow, rev, summary, key, params, steps"] } };
	const errors: string[] = unknownFields("template", raw, TOP_FIELDS);
	const name = nonblank(raw.flow) ? raw.flow : undefined;
	if (!name || !FLOW_NAME.test(name)) errors.push("flow must be a name of lowercase letters, digits and -");
	if (!Number.isSafeInteger(raw.rev) || (raw.rev as number) < 1) errors.push("rev must be a whole number from 1");
	if (!nonblank(raw.summary)) errors.push("summary must be a non-empty string");
	if (raw.auth !== undefined && raw.auth !== "required" && raw.auth !== "none") errors.push('auth must be "required" or "none"');
	if (!nonblank(raw.key)) errors.push("key must be a non-empty string naming one run of the flow, such as \"{{pkg}}@{{version}}\"");
	const params = parseParams(raw.params, errors);
	let steps: FlowStep[] = [];
	if (!Array.isArray(raw.steps) || raw.steps.length === 0) errors.push("steps must be a non-empty list");
	else {
		const parsed = raw.steps.map((step, i) => parseStep(step, i, errors));
		if (parsed.every((s): s is FlowStep => s !== undefined)) steps = orderSteps(parsed, errors);
	}
	const undeclared = (where: string, value: string | undefined) => {
		for (const p of placeholders(value ?? "")) {
			if (!params.has(p)) errors.push(`${where}: placeholder {{${p}}} names no declared param`);
		}
	};
	if (typeof raw.key === "string") undeclared("key", raw.key);
	for (const step of steps) {
		for (const field of RENDERED_STEP_FIELDS) undeclared(`step ${step.id}.${field}`, step[field]);
		for (const field of ["setup", "commands"] as const) step[field]?.forEach((c, i) => undeclared(`step ${step.id}.${field}[${i}]`, c));
		step.verdicts?.forEach((v, i) => undeclared(`step ${step.id}.verdicts[${i}].text`, v.text));
	}
	if (errors.length) return { ok: false, broken: { file, ...(name ? { flow: name } : {}), errors } };
	return {
		ok: true,
		template: {
			flow: name!,
			rev: raw.rev as number,
			summary: raw.summary as string,
			auth: raw.auth === "required" ? "required" : "none",
			key: raw.key as string,
			params,
			steps,
			file,
		},
	};
}

export { RENDERED_STEP_FIELDS };
