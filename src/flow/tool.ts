/**
 * The `flow` tool: list the flow templates in reach, or expand one into chained todos appended to the session's list in one guarded
 * write (CONTRACT.md, "Flow templates"). Every check runs before anything is written; a refusal leaves the list as it was.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { ABORTED, type FinishCall } from "../ledger/finish-call.ts";
import { runningGuard } from "../ledger/guards.ts";
import { prepareAppend } from "../ledger/import-snapshot.ts";
import { withSessionLock } from "../state/session-lock.ts";
import { getState, sid } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { type FlowCatalog, findTemplate, flowDirs, loadCatalog } from "./catalog.ts";
import { expandTemplate } from "./expand.ts";
import type { FlowTemplate } from "./template.ts";

export const FLOW_TOOL_NAME = "flow";

export const FlowParamsSchema = Type.Object({
	name: Type.Optional(Type.String({ description: "Template to expand. Omit to list the templates and their params." })),
	params: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Param values by name; params with a default may be left out." })),
	auth: Type.Optional(Type.String({ description: "The user's own words authorizing this run, quoted. Required by templates with auth: required." })),
	dryRun: Type.Optional(Type.Boolean({ description: "Return the todos the expansion would append, without writing them." })),
});

export type FlowParams = Static<typeof FlowParamsSchema>;

export const FLOW_DESCRIPTION =
	"Expand a flow template (~/.pi/agent/flows/*.yaml or <repo>/.pi/flows/*.yaml) into chained todos appended to the list in one write, each with its check. Without name, lists the templates and their params. dryRun previews without writing.";

export const FLOW_PROMPT_GUIDELINES: string[] = [
	"Use flow for fixed procedures with a template. After expanding, start the first unblocked todo and record evidence. A Needs approval step waits for the user's answer.",
];

interface FlowResult {
	content: Array<{ type: "text"; text: string }>;
	details: object;
	isError?: boolean;
}

const clean = (text: string) => sanitizeTerminalText(text);

function flowError(message: string): FlowResult {
	return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
}

function describeTemplate(t: FlowTemplate) {
	return {
		name: t.flow,
		rev: t.rev,
		summary: t.summary,
		auth: t.auth,
		key: t.key,
		file: t.file,
		params: [...t.params].map(([name, p]) => ({
			name,
			...(p.doc !== undefined ? { doc: p.doc } : {}),
			pattern: p.pattern,
			...(p.default !== undefined ? { default: p.default } : {}),
			required: p.default === undefined,
		})),
		steps: t.steps.map((s) => s.id),
	};
}

function listResult(catalog: FlowCatalog): FlowResult {
	const templates = [...catalog.templates.values()].flat().sort((a, b) => a.flow.localeCompare(b.flow) || a.file.localeCompare(b.file));
	const lines = [`Flow templates in ${catalog.dirs.map((d) => `${d.level} ${d.dir}${d.skipped ? ` (not read: ${d.skipped})` : ""}`).join(", ")}:`];
	if (!templates.length) lines.push("  none");
	for (const t of templates) {
		lines.push(`${clean(t.flow)} rev ${t.rev}${t.auth === "required" ? " (auth required)" : ""}: ${clean(t.summary)}`);
		lines.push(`  file: ${clean(t.file)}`);
		lines.push(`  key: ${clean(t.key)}`);
		for (const [name, p] of t.params) {
			const value = p.default === undefined ? "required" : `default ${JSON.stringify(p.default)}`;
			lines.push(`  param ${name}: ${value}, pattern ${clean(p.pattern)}${p.doc ? ` — ${clean(p.doc)}` : ""}`);
		}
		lines.push(`  steps: ${t.steps.map((s) => clean(s.id)).join(" → ")}`);
	}
	if (catalog.broken.length) {
		lines.push("Not valid templates:");
		for (const b of catalog.broken) lines.push(`  ${clean(b.file)}${b.flow ? ` (${clean(b.flow)})` : ""}: ${b.errors.map(clean).join("; ")}`);
	}
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: { dirs: catalog.dirs, templates: templates.map(describeTemplate), broken: catalog.broken },
	};
}

function range(ids: readonly number[]): string {
	return ids.length === 1 ? `#${ids[0]}` : `#${ids[0]}–#${ids.at(-1)}`;
}

function previewLines(tasks: readonly Task[]): string[] {
	const lines: string[] = [];
	for (const t of tasks) {
		lines.push(`#${t.id} ${clean(t.subject)}`);
		if (t.blockedBy?.length) lines.push(`  blockedBy: ${t.blockedBy.map((id) => `#${id}`).join(", ")}`);
		if (t.anchor) lines.push(`  anchor: ${clean(t.anchor)}`);
		for (const line of t.description?.split("\n") ?? []) lines.push(`  | ${clean(line)}`);
	}
	return lines;
}

const callsFlow = (text: string) => /\b(?:call|use|invoke|run)\s+(?:the\s+)?(?:`flow`|flow\s+(?:tool\b|without arguments|with name|\{))/i.test(text);

export function registerFlowTool(pi: ExtensionAPI, finish: FinishCall): void {
	function expose(required: boolean) {
		const tools = pi.getAllTools();
		// Old hosts ignore exposure and already register flow directly.
		if (!tools.some(t => t.name === FLOW_TOOL_NAME && t.exposure === "deferred")) return;
		const active = pi.getActiveTools();
		if (active.includes(FLOW_TOOL_NAME)) return;
		if (!required && process.env.PI_SUBAGENT_ID && process.env.PI_SUBAGENT_AUTO_EXIT === "1") return;
		const searchable = tools.some(t => t.name === "tool_search" && t.reachesTools && t.exposure !== "hidden");
		const needed = required || !searchable ? FLOW_TOOL_NAME : "tool_search";
		if (!active.includes(needed)) pi.setActiveTools([...active, needed]);
	}
	pi.on("before_agent_start", event => {
		const skill = event.messageType !== "custom" && event.prompt?.startsWith("<skill ") && callsFlow(event.prompt);
		expose(callsFlow(event.systemPrompt ?? "") || skill);
	});
	pi.on("tool_result", event => {
		if (event.toolName !== "read" || !/(?:^|\/)(?:SKILL|(?:rules|playbooks)\/.+)\.md$/.test(String(event.input?.path))) return;
		if (event.content.some(c => c.type === "text" && callsFlow(c.text))) expose(true);
	});
	pi.registerTool({
		name: FLOW_TOOL_NAME,
		exposure: "deferred",
		label: "Flow",
		description: FLOW_DESCRIPTION,
		promptSnippet: "Expand a flow template into chained todos with checks",
		promptGuidelines: FLOW_PROMPT_GUIDELINES,
		parameters: FlowParamsSchema,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sessionId = sid(ctx);
			const guardId = runningGuard(sessionId);
			if (guardId !== undefined) return flowError(`flow called from inside guard ${guardId}`);
			// Fail closed: a host that cannot say it trusts the project gets no project templates.
			const trusted = typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted() === true;
			const catalog = await loadCatalog(await flowDirs(ctx.cwd, trusted));
			if (params.name === undefined) {
				if (params.params !== undefined || params.auth !== undefined || params.dryRun !== undefined) {
					return flowError("params, auth and dryRun need a name; call flow without arguments to list the templates");
				}
				return listResult(catalog);
			}
			const found = findTemplate(catalog, params.name);
			if ("error" in found) return flowError(found.error);
			const template = found.template;
			return withSessionLock(sessionId, async (): Promise<FlowResult> => {
				if (signal?.aborted) return flowError(ABORTED);
				const before = getState(sessionId);
				const expanded = expandTemplate(template, params, before.tasks);
				if ("error" in expanded) return flowError(expanded.error);
				const { key, values, items, anchored } = expanded.expansion;
				const warning = anchored.length
					? [`Flow warning: steps ${anchored.map(clean).join(", ")} use anchor:, read for this release only; write commands: (one command per entry) and verdicts: instead.`]
					: [];
				let prepared: ReturnType<typeof prepareAppend>;
				try {
					prepared = prepareAppend(before, items);
				} catch (error) {
					return flowError((error as Error).message);
				}
				const added = prepared.state.tasks.slice(before.tasks.length);
				const head = `flow ${clean(template.flow)} rev ${template.rev}, key ${clean(key)}`;
				if (params.dryRun) {
					return {
						content: [{ type: "text", text: [`Dry run, nothing written: ${head} would append ${range(prepared.taskIds)}`, ...previewLines(added), ...warning].join("\n") }],
						details: { dryRun: true, flow: template.flow, rev: template.rev, key, tasks: added },
					};
				}
				// Guards see an import: they opted in to judging tasks they did not see created one by one.
				const input = {
					action: "import",
					flow: template.flow,
					rev: template.rev,
					key,
					params: Object.fromEntries(values),
					...(typeof params.auth === "string" && params.auth.trim() ? { auth: params.auth } : {}),
				};
				const result: FlowResult = await finish(ctx, "import", input, before, { state: prepared.state, op: { kind: "import", taskIds: prepared.taskIds } }, signal);
				if (result.isError) return result;
				return { ...result, content: [{ type: "text", text: `${head}: appended ${range(prepared.taskIds)}` }, ...result.content, ...warning.map((text) => ({ type: "text" as const, text }))] };
			});
		},
	});
}
