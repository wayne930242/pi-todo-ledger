import { sanitizeTerminalText } from "./sanitize.ts";
import { TodoParamsSchema, type TaskAction, type TodoParams } from "./types.ts";

const shared = ["subject", "description", "activeForm", "owner", "metadata", "points", "anchor", "check", "graph", "evidence", "waitsOn", "until"] as const;
const itemFields: readonly (keyof TodoParams)[] = [...shared, "blockedBy"];
const isItemField = (key: string) => (itemFields as readonly string[]).includes(key);
const fields: Record<TaskAction | "help" | "batch", readonly (keyof TodoParams)[]> = {
	create: [...itemFields, "before"],
	batch: ["tasks", "before"],
	update: [...shared, "id", "before", "status", "addBlockedBy", "removeBlockedBy", "verdict", "append"],
	list: ["status", "includeDeleted"],
	get: ["id"],
	delete: ["id"],
	clear: [],
	import: ["session", "path", "append"],
	move: ["ids", "to", "dropBlockers"],
	help: ["topic"],
};

function allowed(args: Record<string, unknown>): readonly string[] {
	if (args.action === "create" && Array.isArray(args.tasks) && (args.tasks.length || !args.subject)) return fields.batch;
	return fields[args.action as keyof typeof fields];
}

/** Model-filled, unused schema slots must disappear before Pi validates e.g. ids: [] or to: "".
 * Never strip a field the action reads: on update, null can clear a wait and "" can erase a description. */
export function omitPlaceholders(args: Record<string, unknown>): Record<string, unknown> {
	if (typeof args.action !== "string" || !Object.hasOwn(fields, args.action)) return args;
	const accepted = allowed(args);
	let clean = args;
	for (const [key, value] of Object.entries(args)) {
		if (key === "action" || !Object.hasOwn(TodoParamsSchema.properties, key)) continue;
		if (accepted.includes(key)) continue;
		const empty = value == null || value === false || value === 0 || (typeof value === "string" && !value.trim()) ||
			(typeof value === "object" && !Object.keys(value).length);
		if (!empty && !(args.action === "create" && key === "status" && value === "pending")) continue;
		if (clean === args) clean = { ...args };
		delete clean[key];
	}
	return clean;
}

/** Validate the whole tool call before even read-only and transfer actions take their own paths. */
export function actionFieldsError(args: TodoParams): string | undefined {
	const { action, tasks } = args;
	const accepted = allowed(args);
	const extra = Object.keys(args).filter(key => key !== "action" && !accepted.includes(key));
	if (action === "create" && Array.isArray(tasks)) {
		for (const [i, item] of tasks.entries()) {
			if (!item || typeof item !== "object") continue;
			for (const key of Object.keys(item)) {
				if (!isItemField(key)) extra.push(`tasks[${i}].${key}`);
			}
		}
		if (extra.length && extra.every(isItemField)) {
			if (extra.length === 1 && extra[0] === "subject") return "create requires subject or tasks[], not both";
			return `create with tasks[] takes ${extra.join(", ")} on each item, not at the top level`;
		}
		if (extra.length === 1 && /^tasks\[\d+\]\.before$/.test(extra[0])) return "set before once at the top level for the whole batch";
	}
	if (extra.length === 1 && extra[0] === "before") return "before requires create or update";
	if (extra.length) return sanitizeTerminalText(`${action} does not take ${extra.join(", ")}`);
	if (action === "update" && args.append && !args.description?.trim()) {
		return "update with append:true needs a description to add below the current description";
	}
	return undefined;
}
