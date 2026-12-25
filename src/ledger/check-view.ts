/**
 * The instruction block a check carries on the result of a call that sets it, and on `get` (CONTRACT.md, Rendered instructions).
 */

import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task } from "../tool/types.ts";
import { checkOf, requirementOf } from "./check.ts";
import type { CheckFacts } from "./check-status.ts";
import { reason } from "./reuse.ts";

const PAD = "          ";

/**
 * `launch` names the checkout a launch is about to bind the unbound todo to (the `todo:check` probe, check-launch.ts): the block then
 * says where its runs go once bound.
 */
export function renderCheckBlock(task: Task, facts: CheckFacts, cwd: string, launch?: string): string | undefined {
	const read = checkOf(task);
	const req = requirementOf(task);
	if (!read || !req) return undefined;
	const { check, legacy } = read;
	const clean = (text: string) => sanitizeTerminalText(text);
	const binds = !facts.binding && launch !== undefined;
	const where = facts.binding
		? `bound to ${clean(facts.binding.ref)}${facts.head ? ` @ ${facts.head.slice(0, 7)}` : ""}`
		: binds ? `bound at launch to the branch checked out in ${clean(launch)}` : "not bound";
	const lines = [`Check #${task.id} (${facts.phase}, ${where})${legacy ? ", read from its anchor" : ""}${req.runner ? `, run by ${clean(req.runner.name)}` : ""}`];
	const list = (label: string, items: string[]) => {
		const head = `  ${label}`;
		const first = head.length >= PAD.length ? `${head} ` : head.padEnd(PAD.length);
		items.forEach((item, i) => lines.push(`${i ? " ".repeat(first.length) : first}${item}`));
	};
	if (req.runner) {
		const r = facts.runner;
		const said = r ? `${r.outcome}${r.head ? ` @ ${r.head.slice(0, 7)}` : ""}${r.at ? ` at ${clean(r.at)}` : ""}` : "no outcome yet";
		lines.push(`  result: ${clean(req.runner.result)}: ${said}`);
	}
	if (check.setup?.length) list("setup:", check.setup.map(clean));
	if (req.commands.length) {
		list("run:", req.commands.map((command, i) => {
			const marks: string[] = [];
			if (req.fresh.includes(i)) marks.push(facts.red[i] ? "new: red seen" : "new: run it failing first");
			const kept = facts.reused?.[i];
			if (kept) marks.push(`reused from ${kept.from.slice(0, 12)} (${clean(reason(kept))})`);
			else if (facts.green[i]) marks.push("green on head");
			return `${clean(command)}${marks.length ? `  [${marks.join("; ")}]` : ""}`;
		}));
		const dir = facts.binding?.worktree ?? (facts.binding ? `a checkout of ${facts.binding.ref}` : binds ? launch : cwd);
		if (facts.carry) lines.push(`  carry:  ${clean(facts.carry)}`, `${PAD}Review the project analyzer before running it. Exit 0 carries these checks; otherwise list fewer parts or run them.`);
		const reuse = facts.green.some(Boolean);
		if (reuse) lines.push("  reuse:  do not repeat green runs while this head stays clean and unchanged.");
		lines.push(
			`  how:    commit first; run each ${reuse ? "remaining " : ""}line alone with bash or MonitorCreate in`,
			`${PAD}${clean(dir)} on a clean head;`,
			`${PAD}one leading \`cd <dir> &&\` and trailing redirections are allowed;`,
			`${PAD}pipes, chains, other prefixes and expansions do not count.`,
		);
		if (!facts.binding && !binds) lines.push(`${PAD}${req.fresh.length ? "Until the todo is bound to a branch, only a failing [new] line is witnessed." : "Runs are witnessed only while the todo is bound to a branch."}`);
		if (req.fresh.some((i) => !facts.red[i])) {
			const target = facts.red.some(Boolean) ? "[new] line without a red" : "[new] line";
			lines.push(
				`  new:    run each ${target} once failing on the commit that adds its test, before the fix;`,
				`${PAD}if the fix is in, commit a revert of it that keeps the test, run the line there, and revert that commit.`,
			);
		}
	}
	if (check.verdicts?.length) {
		const informational = legacy && req.commands.length > 0;
		list("verdicts:", check.verdicts.map((v, i) => {
			const r = facts.records[i];
			const status = informational ? "read from the anchor text; does not gate" : r ? `${r.result} by ${clean(r.who)}${r.head ? ` @ ${r.head.slice(0, 7)}` : ""}` : "not recorded";
			return `${i} ${v.kind} (${clean(v.text)}): ${status}`;
		}));
		if (!informational) lines.push(`  record: update { id: ${task.id}, verdict: { index, who, result${facts.binding || binds ? ", head" : ""} } }`);
	}
	if (check.reanchor) {
		lines.push(`  re-anchored at ${clean(check.reanchor.at)} from ${check.reanchor.from.map((c) => `"${clean(c)}"`).join(", ")}: ${clean(check.reanchor.why)}`);
	}
	if (facts.readError) lines.push(`  branch: ${clean(facts.readError)}`);
	return lines.join("\n");
}
