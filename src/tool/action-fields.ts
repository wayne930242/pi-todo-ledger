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

/** Whether an unused slot says nothing: empty, or the status every new todo has anyway. */
function placeholder(action: unknown, key: string, value: unknown): boolean {
	return value == null || value === false || value === 0 || (typeof value === "string" && !value.trim()) ||
		(typeof value === "object" && !Object.keys(value).length) || (action === "create" && key === "status" && value === "pending");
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
		if (!placeholder(args.action, key, value)) continue;
		if (clean === args) clean = { ...args };
		delete clean[key];
	}
	if (args.action === "create" && Array.isArray(args.tasks)) {
		const unused = (key: string, value: unknown) => !isItemField(key) && Object.hasOwn(TodoParamsSchema.properties, key) && placeholder("create", key, value);
		if (args.tasks.some(item => item && typeof item === "object" && Object.entries(item).some(([key, value]) => unused(key, value)))) {
			clean = { ...clean, tasks: args.tasks.map(item => item && typeof item === "object" ? Object.fromEntries(Object.entries(item).filter(([key, value]) => !unused(key, value))) : item) };
		}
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
	if (extra.length) {
		const start = action === "create" && extra.some(key => key === "status" || key.endsWith("].status")) ? ": a new todo starts pending; update it to in_progress when you begin" : "";
		return sanitizeTerminalText(`${action} does not take ${extra.join(", ")}${start}`);
	}
	if (action === "update" && args.append && !args.description?.trim()) {
		return "update with append:true needs a description to add below the current description";
	}
	return undefined;
}
