import { t } from '../state/i18n-bridge.ts';
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import { waitKind, waitParts } from "../state/wait-mark.ts";
import type { Task } from "../tool/types.ts";

export function isOpen(task: Task): boolean {
	return task.status === "pending" || task.status === "in_progress";
}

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
		manual && t("wait.manual", "untracked: manual follow-up required; for tracking use monitor:<uuid> or loop:<uuid> alone"),
	].filter(Boolean).join(" · ");
}

export function resultSuffix(task: Task): string {
	const wait = waitingLabel(task, "result");
	return `${uidSuffix(task)}${wait ? ` ⏸ ${wait}` : ""}`;
}
