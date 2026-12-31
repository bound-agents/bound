import type { ContentBlock } from "@bound/llm";
import type { Message, Task } from "@bound/shared";
import { parseRateLimitParkSpec } from "./rate-limit-park";

/**
 * Scheduled-task wakeup representation (#51).
 *
 * Each firing persists as ONE `developer` row whose content is a
 * `<task-wakeup ...>` element carrying the run identity, with the task payload
 * as its body. When the firing carries connector images (#506) the row content
 * is a JSON `ContentBlock[]` whose leading text block holds the element.
 *
 * Context assembly collapses every wakeup but the latest one in a thread to a
 * one-line marker (see {@link collapseTaskWakeups}), and rewrites legacy forged
 * `retrieve_task` triplets from older threads the same way.
 */

const TASK_WAKEUP_TAG = "task-wakeup";

/** `tasks.error` values for a run that started and was cut off before it finished. */
export const RESTART_ERROR = "interrupted by a host restart";
export const EVICTION_ERROR = "evicted due to heartbeat timeout";
/** Recorded on a firing whose run here stopped because its lease was lost (#1076). */
export const LEASE_LOST_ERROR = "interrupted after losing its lease";
const INTERRUPTION_ERRORS = [RESTART_ERROR, EVICTION_ERROR, LEASE_LOST_ERROR];

const INTERRUPTED_NOTE =
	"[An earlier run of this task was interrupted before it finished. It may already have had side effects, even if no record of them appears here. Check what was already done before repeating any action.]";

/** The interruption a task's stored error records, if any. */
export function findInterruption(error: string | null | undefined): string | undefined {
	return INTERRUPTION_ERRORS.find((reason) => error?.endsWith(reason));
}

/**
 * The error to store when a run fails: keeps an unresolved interruption as a
 * suffix, so later retries are still warned (#941). A successful run clears it.
 */
export function carryInterruption(error: string, previousError: string | null): string {
	const reason = findInterruption(previousError);
	return reason ? `${error}; an earlier run was ${reason}` : error;
}

/** Metadata the scheduler stamps on a wakeup row. */
export interface TaskWakeupMetadata {
	source: "scheduler";
	task_id: string;
	run_count: number;
	fired_at: string;
	previous_run_at: string | null;
}

export interface TaskWakeupAttributes {
	id: string;
	type: string;
	run: number;
	fired: string;
	previousRun: string | null;
	previousStatus: "none" | "succeeded" | "failed" | "interrupted";
	/**
	 * `tasks.origin_thread_id` of a task the agent scheduled itself (#724), else
	 * null. Only the main agent's `task` tool records one, apart from automatic
	 * usage-limit resumes, which nobody scheduled.
	 */
	originThread: string | null;
}

function escapeAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function unescapeAttr(value: string): string {
	return value
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/**
 * Run identity for a firing, derived from the task row snapshot taken at
 * claim time (before completion bumps `run_count` / `last_run_at`).
 */
export function taskWakeupAttributes(
	task: Pick<
		Task,
		| "id"
		| "type"
		| "run_count"
		| "last_run_at"
		| "consecutive_failures"
		| "error"
		| "trigger_spec"
		| "origin_thread_id"
	>,
	firedAt: string,
): TaskWakeupAttributes {
	const previousRun = task.last_run_at ?? null;
	return {
		id: task.id,
		type: task.type,
		run: (task.run_count ?? 0) + 1,
		fired: firedAt,
		previousRun,
		previousStatus: findInterruption(task.error)
			? "interrupted"
			: previousRun === null
				? "none"
				: (task.consecutive_failures ?? 0) > 0
					? "failed"
					: "succeeded",
		originThread: parseRateLimitParkSpec(task.trigger_spec)
			? null
			: (task.origin_thread_id ?? null),
	};
}

function openTag(attrs: TaskWakeupAttributes): string {
	const origin = attrs.originThread
		? ` scheduled_by="you" origin_thread="${escapeAttr(attrs.originThread)}"`
		: "";
	return (
		`<${TASK_WAKEUP_TAG} id="${escapeAttr(attrs.id)}" type="${escapeAttr(attrs.type)}" ` +
		`run="${attrs.run}" fired="${escapeAttr(attrs.fired)}" ` +
		`previous_run="${escapeAttr(attrs.previousRun ?? "none")}" ` +
		`previous_status="${attrs.previousStatus}"${origin}>`
	);
}

/** The `<task-wakeup>` element text for a firing. */
function buildTaskWakeupText(attrs: TaskWakeupAttributes, payload: string): string {
	const note = attrs.previousStatus === "interrupted" ? `${INTERRUPTED_NOTE}\n\n` : "";
	return `${openTag(attrs)}\n${note}${payload}\n</${TASK_WAKEUP_TAG}>`;
}

/**
 * Persisted `messages.content` for a wakeup row: plain text, or a JSON
 * `ContentBlock[]` when connector images ride along (#506).
 */
export function buildTaskWakeupContent(
	attrs: TaskWakeupAttributes,
	payload: string,
	images: ContentBlock[],
): string {
	const text = buildTaskWakeupText(attrs, payload);
	return images.length > 0 ? JSON.stringify([{ type: "text", text }, ...images]) : text;
}

export function buildTaskWakeupMetadata(attrs: TaskWakeupAttributes): TaskWakeupMetadata {
	return {
		source: "scheduler",
		task_id: attrs.id,
		run_count: attrs.run,
		fired_at: attrs.fired,
		previous_run_at: attrs.previousRun,
	};
}

const OPEN_TAG_RE = /^<task-wakeup((?:\s+[a-z_]+="[^"]*")*)\s*>/;
const ATTR_RE = /([a-z_]+)="([^"]*)"/g;

/** Leading text of a message's content (plain string or JSON block array). */
function leadingText(content: string): string {
	if (content.startsWith('[{"type":"text"')) {
		try {
			const parsed = JSON.parse(content) as Array<{ type?: string; text?: unknown }>;
			const first = parsed[0];
			if (first?.type === "text" && typeof first.text === "string") return first.text;
		} catch {
			// Not a block array — treat as text.
		}
	}
	return content;
}

/** Parsed `<task-wakeup>` attributes when the row is a wakeup, else null. */
export function parseTaskWakeup(
	message: Pick<Message, "role" | "content">,
): Record<string, string> | null {
	if (message.role !== "developer" || typeof message.content !== "string") return null;
	const match = OPEN_TAG_RE.exec(leadingText(message.content));
	if (!match) return null;
	const attrs: Record<string, string> = {};
	for (const m of (match[1] ?? "").matchAll(ATTR_RE)) {
		attrs[m[1]] = unescapeAttr(m[2]);
	}
	return attrs;
}

const WAKEUP_MARKER_RE = /<task-wakeup\s/;

/**
 * Whether an assembled LLM message is a scheduler wakeup (#748), so context
 * accounting can give it its own section. Looks for the open tag near the
 * start of the leading text, tolerating annotation prefixes.
 */
export function isTaskWakeupLLMMessage(message: {
	role: string;
	content: string | ReadonlyArray<{ type: string; text?: unknown }>;
}): boolean {
	if (message.role !== "developer") return false;
	let text: string;
	if (typeof message.content === "string") {
		text = leadingText(message.content);
	} else {
		const first = message.content[0];
		text = first?.type === "text" && typeof first.text === "string" ? first.text : "";
	}
	return WAKEUP_MARKER_RE.test(text.slice(0, 512));
}

/** Compact one-line marker for an earlier firing. */
function collapsedTaskWakeupMarker(attrs: Record<string, string>): string {
	const parts = [`<${TASK_WAKEUP_TAG}`];
	for (const key of ["id", "type", "run", "fired"] as const) {
		if (attrs[key]) parts.push(`${key}="${escapeAttr(attrs[key])}"`);
	}
	parts.push('collapsed="earlier firing; payload omitted" />');
	return parts.join(" ");
}

const LEGACY_TOOL_NAME = "retrieve_task";
const LEGACY_HEADER_PREFIX = "[Task wakeup]";
const LEGACY_BANNER_RE = /^\[System-injected on task wakeup[\s\S]*?\]\n\n/;

/** tool_use id of a scheduler-forged `retrieve_task` tool_call row, else null. */
function legacyForgedToolUseId(message: Message): string | null {
	if (message.role !== "tool_call" || message.model_id) return null;
	try {
		const blocks = JSON.parse(message.content) as Array<{
			type?: string;
			name?: string;
			id?: string;
		}>;
		if (
			Array.isArray(blocks) &&
			blocks.length === 1 &&
			blocks[0]?.type === "tool_use" &&
			blocks[0].name === LEGACY_TOOL_NAME &&
			typeof blocks[0].id === "string"
		) {
			return blocks[0].id;
		}
	} catch {
		// Not JSON — not a forged call.
	}
	return null;
}

function stripLegacyBanner(content: string): string {
	if (content.startsWith('[{"type":"text"')) {
		try {
			const parsed = JSON.parse(content) as Array<{ type?: string; text?: unknown }>;
			if (parsed[0]?.type === "text" && typeof parsed[0].text === "string") {
				parsed[0] = { ...parsed[0], text: parsed[0].text.replace(LEGACY_BANNER_RE, "") };
				return JSON.stringify(parsed);
			}
		} catch {
			// fall through
		}
	}
	return content.replace(LEGACY_BANNER_RE, "");
}

function wrapLegacyPayload(content: string, fired: string): string {
	const open = `<${TASK_WAKEUP_TAG} fired="${escapeAttr(fired)}" legacy="true">`;
	const close = `</${TASK_WAKEUP_TAG}>`;
	if (content.startsWith('[{"type":"text"')) {
		try {
			const parsed = JSON.parse(content) as Array<{ type?: string; text?: unknown }>;
			if (parsed[0]?.type === "text" && typeof parsed[0].text === "string") {
				parsed[0] = { ...parsed[0], text: `${open}\n${parsed[0].text}\n${close}` };
				return JSON.stringify(parsed);
			}
		} catch {
			// fall through
		}
	}
	return `${open}\n${content}\n${close}`;
}

type WakeupUnit =
	| { kind: "row"; index: number; attrs: Record<string, string> }
	| {
			kind: "legacy";
			headerIndex: number | null;
			callIndex: number;
			resultIndex: number | null;
			fired: string;
	  };

/**
 * Collapse every scheduler wakeup but the latest in a thread (#51).
 *
 * - `<task-wakeup>` developer rows before the latest wakeup become one-line
 *   markers keeping id, type, run, and fired time.
 * - Legacy forged triplets (`[Task wakeup]` developer → `tool_call(retrieve_task)`
 *   → `tool_result`) become a single developer row: a marker when earlier, the
 *   payload wrapped in `<task-wakeup legacy="true">` when latest. Either way the
 *   forged `retrieve_task` call never reaches the wire.
 *
 * `onFold` receives the ID of each dropped row whose content is carried into
 * the merged row (the latest legacy triplet's result).
 *
 * Pure over its input; returns the same array when nothing changes.
 */
export function collapseTaskWakeups(messages: Message[], onFold?: (id: string) => void): Message[] {
	const units: WakeupUnit[] = [];
	const consumed = new Set<number>();
	for (let i = 0; i < messages.length; i++) {
		if (consumed.has(i)) continue;
		const msg = messages[i];
		const attrs = parseTaskWakeup(msg);
		if (attrs) {
			units.push({ kind: "row", index: i, attrs });
			continue;
		}
		const toolUseId = legacyForgedToolUseId(msg);
		if (toolUseId === null) continue;
		let headerIndex: number | null = null;
		for (let j = i - 1; j >= 0; j--) {
			const prev = messages[j];
			if (consumed.has(j)) break;
			if (prev.role === "developer" && prev.content.startsWith(LEGACY_HEADER_PREFIX)) {
				headerIndex = j;
				break;
			}
			if (prev.role !== "developer") break;
		}
		let resultIndex: number | null = null;
		for (let j = i + 1; j < messages.length; j++) {
			const next = messages[j];
			if (next.role === "tool_result" && next.tool_name === toolUseId) {
				resultIndex = j;
				break;
			}
			if (next.role === "tool_call" || next.role === "user" || next.role === "assistant") break;
		}
		if (headerIndex !== null) consumed.add(headerIndex);
		if (resultIndex !== null) consumed.add(resultIndex);
		units.push({
			kind: "legacy",
			headerIndex,
			callIndex: i,
			resultIndex,
			fired: messages[headerIndex ?? i].created_at,
		});
	}
	if (units.length === 0) return messages;
	const lastUnit = units[units.length - 1];
	if (units.length === 1 && lastUnit.kind === "row") return messages;

	const replace = new Map<number, Message>();
	const drop = new Set<number>();
	for (const unit of units) {
		const isCurrent = unit === lastUnit;
		if (unit.kind === "row") {
			if (isCurrent) continue;
			const msg = messages[unit.index];
			replace.set(unit.index, { ...msg, content: collapsedTaskWakeupMarker(unit.attrs) });
			continue;
		}
		const anchor = unit.headerIndex ?? unit.callIndex;
		const anchorMsg = messages[anchor];
		if (isCurrent && onFold && unit.resultIndex !== null && unit.resultIndex !== anchor) {
			onFold(messages[unit.resultIndex].id);
		}
		const content = isCurrent
			? unit.resultIndex !== null
				? wrapLegacyPayload(stripLegacyBanner(messages[unit.resultIndex].content), unit.fired)
				: wrapLegacyPayload("", unit.fired)
			: collapsedTaskWakeupMarker({ fired: unit.fired });
		replace.set(anchor, {
			...anchorMsg,
			role: "developer",
			content,
			tool_name: null,
			model_id: null,
		});
		for (const idx of [unit.headerIndex, unit.callIndex, unit.resultIndex]) {
			if (idx !== null && idx !== anchor) drop.add(idx);
		}
	}
	const out: Message[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (drop.has(i)) continue;
		out.push(replace.get(i) ?? messages[i]);
	}
	return out;
}
