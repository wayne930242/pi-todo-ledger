import { t } from '../state/i18n-bridge.ts';
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import { heldBy } from "../state/handover.ts";
import { waitKind, waitParts } from "../state/wait-mark.ts";
import type { Task } from "../tool/types.ts";
import { isOpen } from "../state/list-order.ts";

export { isOpen };

// A legacy task can lack a uid. A made-up one would not identify it to other extensions.
export function uidSuffix(task: Pick<Task, "uid">): string {
	return typeof task.uid === "string" ? ` ${sanitizeTerminalText(task.uid)}` : "";
}

const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });

/** A hint for this render, never a status transition or a stored field. */
export function waitingLabel(task: Pick<Task, "status" | "metadata">, surface: "panel" | "result" = "panel"): string {
	const { waitsOn, until } = waitParts(task);
	const party = waitsOn ? sanitizeTerminalText(waitsOn).trim() : "";
	const kind = waitsOn && waitKind(waitsOn);
	const manual = surface === "result" && (kind === "prose" || kind === "reserved");
	return [
		party && `${t('wait.party','waits')} ${party}`,
		until && `${t('wait.until','until')} ${localTime.format(new Date(until))}`,
		manual && t("wait.manual", "manual follow-up"),
	].filter(Boolean).join(" · ");
}

/** `handed over · train 1224ha, car a1b2c3d`: closed because another owner holds the work, not because its check passed. */
export function handoverLabel(task: { status: Task["status"]; handedOver?: { line: string } }): string {
	const line = task.status === "completed" ? task.handedOver?.line : undefined;
	return line === undefined ? "" : `${t("handover.done", "handed over")} · ${sanitizeTerminalText(line)}`;
}

/** What to say after the blockers that are closed but still hold their dependents. */
export const heldLabel = () => t("handover.held", "handed over, not landed");

/** `#1 handed over, not landed`: the closed blockers that still hold `task`, or an empty string. */
export function heldBlockers(task: Task, tasks: readonly Task[]): string {
	const held = heldBy(task, tasks);
	return held.length ? `${held.map((id) => `#${id}`).join(",")} ${heldLabel()}` : "";
}

export function resultSuffix(task: Task): string {
	const wait = waitingLabel(task, "result"), handed = handoverLabel(task);
	const back = isOpen(task) ? task.returned?.at(-1) : undefined;
	return `${uidSuffix(task)}${handed ? ` ⇢ ${handed}` : ""}${back ? ` ↩ ${t("handover.returned", "returned")}: ${sanitizeTerminalText(back.reason)}` : ""}${wait ? ` ⏸ ${wait}` : ""}`;
}
