import { StringEnum } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";

// ---------------------------------------------------------------------------
// Tool / command identity — verbatim string boundaries.
// Tool name "todo" is the persistence key for branch replay (filtering
// `toolResult.toolName === "todo"`) and the name agents and prompts call.
// DO NOT rename.
// ---------------------------------------------------------------------------

export const TOOL_NAME = "todo";
export const TOOL_LABEL = "Todo";
export const COMMAND_NAME = "todos";

/**
 * Custom session-entry type rpiv-todo wrote for every state-changing call,
 * carrying the call's `details`. This package writes checkpoints and deltas instead
 * (src/ledger/contract.ts) and reads these only to replay sessions started
 * under rpiv-todo.
 */
export const LEGACY_STATE_ENTRY_TYPE = "rpiv-todo-state";

// ---------------------------------------------------------------------------
// User-facing strings (kept stable for /todos UX parity).
// ---------------------------------------------------------------------------

export const ERR_REQUIRES_INTERACTIVE = "/todos requires interactive mode";
export const MSG_NO_TODOS = "No todos yet. Ask the agent to add some!";

// ---------------------------------------------------------------------------
// Public domain types
// ---------------------------------------------------------------------------

export type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

export type TaskAction = "create" | "update" | "list" | "get" | "delete" | "clear" | "import" | "move";

export type EvidenceResult = "pass" | "fail";

/** One recorded run of a check: what ran, on which revision, how it ended, and when. */
export interface Evidence {
	ref?: string;
	command: string;
	sha?: string;
	result: EvidenceResult;
	/** ISO 8601 timestamp. */
	at: string;
}

/** Evidence as a caller supplies it: `at` defaults to the time of the call. */
export interface EvidenceInput {
	ref?: string;
	command: string;
	sha?: string;
	result: EvidenceResult;
	at?: string;
}

/** The work graphs a plan can name (pi-straw-boss prompts/planning.md §1). */
export const GRAPHS = ["single-loop", "fan-out/fan-in", "orchestrator-worker"] as const;
export type Graph = (typeof GRAPHS)[number];
export const isGraph = (value: unknown): value is Graph =>
	typeof value === "string" && (GRAPHS as readonly string[]).includes(value);

/** The kinds of non-command check a `check.verdicts[]` entry can name. */
export const VERDICT_KINDS = ["review", "visual", "acceptance", "other"] as const;
export type VerdictKind = (typeof VERDICT_KINDS)[number];

/** A non-command check: closed by a recorded verdict, never by a run. */
export interface CheckVerdict {
	kind: VerdictKind;
	text: string;
}

/** A recorded verdict on one of `check.verdicts[]`, matched to it by `kind` and `text`. */
export interface VerdictRecord {
	kind: VerdictKind;
	text: string;
	/** Who gave the verdict, such as a reviewer's name or "the boss". */
	who: string;
	result: EvidenceResult;
	/** The commit it judged; required on a todo bound to a branch. */
	head?: string;
	/** ISO 8601 UTC. */
	at: string;
}

/** The one change of `check.commands` after locking, recorded by the ledger. */
export interface Reanchor {
	from: string[];
	at: string;
	why: string;
}

/** How a task shows it is done (CONTRACT.md, Task check). `anchor` is rendered from it. */
export interface Check {
	/** Commands that prepare the checkout; run, never witnessed. */
	setup?: string[];
	/** Each one witnessed check, one command part per entry. */
	commands?: string[];
	verdicts?: CheckVerdict[];
	/** Indexes of `commands` written for this task: each needs one recorded failing run before its green counts. */
	new?: number[];
	reanchor?: Reanchor;
	/** Recorded verdicts, oldest first. Append-only; written through the tool's `verdict` parameter. */
	recorded?: VerdictRecord[];
	/** A runner check: the runner that runs it, such as sb's train server. It has no `setup`, `commands` or `new`. */
	runner?: string;
	/** With `runner`: the outcome's path below `metadata.<runner>`, such as `metadata.sb.result`. */
	result?: string;
}

/** The outcome a runner writes at its check's `result` path: sb's `metadata.sb.result` shape. */
export interface RunnerOutcome {
	outcome: "passed" | "failed" | "void";
	/** The commit it ran on, when the runner names one. */
	head?: string;
	at?: string;
}

/** `check` as a caller sets it: each given field replaces that field; `reanchor` carries only the reason. */
export interface CheckInput {
	setup?: string[];
	commands?: string[];
	verdicts?: CheckVerdict[];
	new?: number[];
	reanchor?: { why: string };
	runner?: string;
	result?: string;
}

/** A verdict as a caller records it on `update`. */
export interface VerdictInput {
	/** Index into the task's `check.verdicts`. */
	index: number;
	who: string;
	result: EvidenceResult;
	head?: string;
	at?: string;
}

/** Inclusive bounds of `Task.points`. */
export const POINTS_MIN = 0;
export const POINTS_MAX = 10;

/** A closed task whose work another owner now holds. Only an extension's receipt writes it (state/handover.ts). */
export interface Handover {
	/** Who holds the work: one or more links as in `waitsOn`, such as `car:<sha>`. */
	to: string;
	/** The evidence that they took it. */
	receipt: string;
	/** One line for the reader, naming the train and the car. */
	line: string;
	/** ISO 8601 UTC: when they took it. */
	at: string;
}

export interface Task {
	uid?: string;
	origin?: { session: string; id?: number };
	/** A transfer tombstone uses the compatible wire status `deleted`. */
	moved?: { moveId: string; from: string; to: string; at: string; status: Exclude<TaskStatus, "deleted"> };
	id: number;
	/** Saved position among open tasks, independent of ID and dependency precedence. */
	order?: number;
	subject: string;
	description?: string;
	activeForm?: string;
	status: TaskStatus;
	blockedBy?: number[];
	owner?: string;
	metadata?: Record<string, unknown>;
	/** Effort estimate, a number from 0 to 10. */
	points?: number;
	/** The check that shows this task is done, e.g. a test command. Rendered from `check` when the task has one. */
	anchor?: string;
	/** How done is shown: witnessed commands and recorded verdicts. */
	check?: Check;
	/** The work graph of the plan this task belongs to. */
	graph?: Graph;
	/** Runs of checks, oldest first. Append-only. */
	evidence?: Evidence[];
	/** Set while a hand-over, not a pass, is what completed this task. */
	handedOver?: Handover;
	/** The links that came back to this task, and why. */
	returned?: Array<{ link: string; reason: string; at: string }>;
	/** Links this task waited on, or was handed over to, that have happened. */
	settled?: Array<{ link: string; line: string; at: string }>;
	/** The links a follow-up task came from. */
	source?: string;
}

/** Legacy full details remain readable both by replay and by historical cards. */
export interface TaskDetails {
	action: TaskAction;
	params: Record<string, unknown>;
	tasks: Task[];
	nextId: number;
	error?: string;
	movePath?: string;
}

/** A historical card needs the status and id, but a subject only for lists and batches. */
export interface DisplayRow extends Pick<Task, "id" | "uid" | "status"> {
	subject?: string;
	moved?: { to: string };
	handedOver?: { line: string };
	metadata?: { waitsOn?: string; until?: string };
}

/** Never a replay source, not even for an unfiltered list. */
export interface DisplayDetails {
	action: TaskAction;
	partial: true;
	rows?: DisplayRow[];
	/** How many completed todos a list leaves out. */
	hidden?: number;
	error?: string;
	movePath?: string;
}

/**
 * Open-shape input bag the reducer accepts. Stays an interface so the index
 * signature (`[key: string]: unknown`) lets the runtime pass through TypeBox
 * `Static<typeof TodoParamsSchema>` without `as` casts.
 */
/** One item in a batch `create` `tasks[]` payload. Same create-shaped fields as a single create, minus nested `tasks`. */
export interface CreateTaskInput {
	subject: string;
	description?: string;
	activeForm?: string;
	blockedBy?: number[];
	owner?: string;
	metadata?: Record<string, unknown>;
	points?: number;
	anchor?: string;
	check?: CheckInput;
	graph?: string;
	evidence?: EvidenceInput[];
	waitsOn?: string;
	until?: string;
}

export interface TaskMutationParams {
	[key: string]: unknown;
	subject?: string;
	description?: string;
	activeForm?: string;
	status?: TaskStatus;
	blockedBy?: number[];
	addBlockedBy?: number[];
	removeBlockedBy?: number[];
	owner?: string;
	metadata?: Record<string, unknown>;
	points?: number;
	anchor?: string;
	check?: CheckInput;
	/** Record a verdict on the task's check (update only). */
	verdict?: VerdictInput;
	/** A graph name; `null` clears it on update. */
	graph?: string | null;
	evidence?: EvidenceInput[];
	/** What the task waits on, stored as `metadata.waitsOn`; `null` clears it on update. */
	waitsOn?: string | null;
	/** An ISO time the task waits until, stored as `metadata.until`; `null` clears it on update. */
	until?: string | null;
	id?: number;
	/** Insert a single task or an entire create batch before this open local ID. */
	before?: number;
	path?: string;
	session?: string;
	ids?: number[];
	to?: string;
	dropBlockers?: boolean;
	append?: boolean;
	includeDeleted?: boolean;
	/** Batch create items. One-of with `subject` on `create`. */
	tasks?: CreateTaskInput[];
}

// ---------------------------------------------------------------------------
// TypeBox parameter schema. Descriptions are prompt text: document shared
// fields once, on the top-level property rather than in each batch item.
// ---------------------------------------------------------------------------

const PointsSchema = Type.Number({ minimum: POINTS_MIN, maximum: POINTS_MAX });
const AnchorSchema = Type.String({ minLength: 1 });
const EvidenceSchema = Type.Array(Type.Object({
	ref: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: "^\\S*$" })),
	command: Type.String({ minLength: 1 }),
	sha: Type.Optional(Type.String()),
	result: StringEnum(["pass", "fail"] as const),
	at: Type.Optional(Type.String()),
}));

const COMMAND_LIST = Type.Array(Type.String({ minLength: 1 }));
const CheckSchema = Type.Object({
	setup: Type.Optional(COMMAND_LIST),
	commands: Type.Optional(COMMAND_LIST),
	verdicts: Type.Optional(Type.Array(Type.Object({ kind: StringEnum(VERDICT_KINDS), text: Type.String({ minLength: 1 }) }))),
	new: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }))),
	reanchor: Type.Optional(Type.Object({ why: Type.String({ minLength: 1 }) })),
	runner: Type.Optional(Type.String({ minLength: 1 })),
	result: Type.Optional(Type.String({ minLength: 1 })),
});
const CHECK_DESCRIPTION =
	"How done is shown; replaces anchor. commands: one command per entry, witnessed on the bound head; setup: run first, never witnessed; verdicts: {kind: review|visual|acceptance|other, text}; new: indexes of commands written for this todo (show each failing once first); reanchor: {why}, once, to change locked commands; runner + result: a check another runner runs (runner: \"sb\", result: \"metadata.sb.result\"), no commands. Update replaces each given field.";
const VerdictSchema = Type.Object({
	index: Type.Integer({ minimum: 0 }),
	who: Type.String({ minLength: 1 }),
	result: StringEnum(["pass", "fail"] as const),
	head: Type.Optional(Type.String()),
	at: Type.Optional(Type.String()),
}, { description: "Update: record a verdict on check.verdicts[index]: who, result, head (commit judged; required when bound), at." });

const CreateTaskInputSchema = Type.Object({
	subject: Type.String(),
	description: Type.Optional(Type.String()),
	activeForm: Type.Optional(Type.String()),
	blockedBy: Type.Optional(Type.Array(Type.Number())),
	owner: Type.Optional(Type.String()),
	metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	points: Type.Optional(PointsSchema),
	anchor: Type.Optional(AnchorSchema),
	check: Type.Optional(CheckSchema),
	graph: Type.Optional(Type.String()),
	evidence: Type.Optional(EvidenceSchema),
	waitsOn: Type.Optional(Type.String({ minLength: 1 })),
	until: Type.Optional(Type.String()),
});

export const TodoParamsSchema = Type.Object({
	action: StringEnum(["create", "update", "list", "get", "delete", "clear", "import", "move"] as const),
	ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, uniqueItems: true, description: "Move these local task ids together." })),
	to: Type.Optional(Type.String({ minLength: 1, description: "Move destination's exact session id." })),
	dropBlockers: Type.Optional(Type.Boolean({ description: "Move: remove dependency edges crossing the selection instead of refusing." })),
	append: Type.Optional(Type.Boolean({ description: "Import a move file into this list instead of copying a snapshot." })),
	path: Type.Optional(Type.String({ description: "Import snapshot, cwd-relative." })),
	session: Type.Optional(Type.String({ description: "Import alternative: session ID, unique prefix or .jsonl." })),
	subject: Type.Optional(Type.String({ description: "Short imperative title (create, unless tasks is set)." })),
	description: Type.Optional(Type.String({ description: "Long-form detail." })),
	activeForm: Type.Optional(Type.String({ description: "Present-continuous in_progress label, e.g. 'writing tests'." })),
	status: Type.Optional(StringEnum(["pending", "in_progress", "completed", "deleted"] as const, { description: "Set on update; filter on list." })),
	blockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Existing prerequisite IDs (create)." })),
	addBlockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Update: add prerequisite IDs." })),
	removeBlockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Update: drop prerequisite IDs." })),
	owner: Type.Optional(Type.String()),
	metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Update: null drops that key." })),
	points: Type.Optional({ ...PointsSchema, description: "Effort; update replaces." }),
	anchor: Type.Optional({ ...AnchorSchema, description: "Completion check, e.g. test command; update replaces." }),
	check: Type.Optional({ ...CheckSchema, description: CHECK_DESCRIPTION }),
	verdict: Type.Optional(VerdictSchema),
	graph: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "single-loop, fan-out/fan-in or orchestrator-worker; null clears." })),
	evidence: Type.Optional({ ...EvidenceSchema, description: "Check runs: update only appends. ref: run or child:<id>; sha: tested revision; at: ISO 8601 (default now)." }),
	waitsOn: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()], { description: "What is pending, or links: car:<sha> train:<code> ticket:<id> release:<app>/<env>@<v> todo:<s8>#<id> item:<p_id>. Use 7–40 hex digits for <sha>. A todo can also use todo:<uid>. Separate links with spaces; all must be satisfied. Alternatively, use monitor:<uuid> or loop:<uuid> alone (lowercase UUIDv4, not a local number). Free text needs manual follow-up. Wait shows ⏸, suppresses close/stale reminders; complete/delete clears it. null clears on update." })),
	until: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "ISO 8601 deadline; an until-only wait ends then. null clears on update." })),
	id: Type.Optional(Type.Number({ description: "Required for update/get/delete." })),
	before: Type.Optional(Type.Integer({ minimum: 1, description: "Create or update: place the open task (or whole create batch) before this open local ID. Prerequisites still come first." })),
	includeDeleted: Type.Optional(Type.Boolean({ description: "list: show everything, completed and deleted too (default: open todos)." })),
	tasks: Type.Optional(Type.Array(CreateTaskInputSchema, { description: "Atomic batch create instead of subject; same fields, no dependencies within the batch." })),
});

export type TodoParams = Static<typeof TodoParamsSchema>;
