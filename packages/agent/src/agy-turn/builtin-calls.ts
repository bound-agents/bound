/**
 * Built-in harness tool calls of an external turn
 * (2026-12-29-antigravity-external-turns.md R-ET123 to R-ET126).
 *
 * The leader feeds every `tool_call` / `tool_call_update` the harness reports
 * (the ACP client's event sink) to one recorder per turn. The recorder stores
 * each built-in call as an ordinary `tool_call` / `tool_result` pair marked
 * `executed_by: "harness"` with the harness's exit code (R-ET123), runs the
 * native loop's duplicate-call and identical-error guards over them with the
 * same limits (R-ET124), and answers the calls still open when the turn ends
 * or its route fails (R-ET125, R-ET126). It never runs anything: the caller
 * sends a `warn` action's prompt as a further prompt and cancels the turn on
 * `stop`.
 *
 * Guard steps follow the harness's model steps: calls sharing an ACP
 * `messageId` are one step, as one native assistant turn's tool calls are. A
 * call without a `messageId` is a step of its own. A step's duplicate check
 * runs when it closes (the next step starts, or `finish`); its error check runs
 * once every call in it has a result.
 *
 * Bridge entry points (`BRIDGE_ENTRY_POINTS`) take part in the guard steps but
 * store no rows here: the bridge's `ToolCallDispatcher.runInline` stores them.
 *
 * Stored call IDs are `encodeHarnessCallId(toolCallId, sessionId)`, valid for
 * every provider when the history is replayed. Result content gets the native
 * duration suffix and the universal byte cap (`capToolResultContent`, which
 * truncates from the middle; nothing is offloaded).
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { BRIDGE_ENTRY_POINTS } from "@bound/llm";
import {
	DEFAULT_LOOP_GUARD_THRESHOLDS,
	type LoopGuardThresholds,
	toolCallSignature,
	toolErrorSignature,
	truncateForNudge,
} from "@bound/loop";
import { appendToolDuration, capToolResultContent } from "@bound/shared";
import { insertThreadMessage } from "../agent-loop-utils";

/** The recorded result text of a call whose outcome is not known (R-ET125). */
export const BUILTIN_OUTCOME_UNKNOWN = "outcome unknown";

/** The metadata marker on both rows of a built-in call (R-ET123). */
const EXECUTED_BY_HARNESS = { executed_by: "harness" } as const;

/** Longest base64url ACP call ID kept as is; longer ones are hashed. Keeps IDs within 40 characters. */
const MAX_RAW_CALL_ID_CHARS = 24;

/**
 * Input keys the harness adds to describe a call rather than to run it. They
 * change from one repeat to the next, so the guards leave them out (R-ET124).
 * Compared without case.
 */
const DESCRIPTIVE_LABEL_KEYS: ReadonlySet<string> = new Set([
	"toolsummary",
	"toolaction",
	"title",
	"description",
]);

/**
 * One tool event as the ACP client reports it (`AgyEvent`'s tool variants).
 * `title` is the harness's label and never takes part in a comparison.
 */
export interface HarnessToolEvent {
	type: "tool_call" | "tool_call_update";
	toolCallId: string;
	name: string | null;
	kind: string | null;
	status: string | null;
	title: string | null;
	input: unknown;
	content: readonly unknown[] | null;
	exitCode: number | null;
	rawOutput: unknown;
	locations?: unknown;
	messageId?: string | null;
}

export type HarnessGuardReason = "duplicate" | "identical-error";

/** `warn`: send `prompt` as a further prompt. `stop`: cancel the turn (R-ET124). */
export type HarnessGuardAction =
	| { action: "warn"; reason: HarnessGuardReason; prompt: string }
	| { action: "stop"; reason: HarnessGuardReason; detail: string };

/** How an open call was answered at the end of the turn. */
export interface HarnessOpenCallOutcome {
	toolCallId: string;
	/** `cancelled` is a confirmed cancellation, a known outcome (R-ET126); `unknown` is not. */
	outcome: "cancelled" | "unknown";
}

/** An open command: its stored call ID, the harness's own ID (for `finish({ killed })`), and name. */
export interface HarnessOpenCommand {
	callId: string;
	toolCallId: string;
	name: string;
}

export interface HarnessToolRecorderOptions {
	db: Database;
	siteId: string;
	threadId: string;
	/** The harness session, so two sessions' equal ACP call IDs store distinct IDs. */
	sessionId: string;
	modelId: string;
	/** The loop's guard thresholds; unset values are the native loop's defaults. */
	thresholds?: Partial<LoopGuardThresholds>;
	/**
	 * Called with each stored row's id, in insert order, for broadcast: a call's
	 * `tool_call` row always comes before its `tool_result` row.
	 */
	onStored?: (messageId: string) => void;
	now?: () => number;
}

interface TrackedCall {
	toolCallId: string;
	callId: string;
	name: string;
	kind: string | null;
	input: unknown;
	/** A bridge entry point: guarded, but its rows belong to the bridge's dispatcher. */
	bridge: boolean;
	startedAt: number;
	callMessage: string | null;
	/** Output so far, from the latest update with content. */
	output: string;
	answered: boolean;
	result: { content: string; exitCode: number } | null;
}

interface ErrorChain {
	signature: string | null;
	count: number;
	warned: boolean;
}

interface Step {
	messageId: string | null;
	calls: TrackedCall[];
	/** The error chain before this step's check, restored when a call joins after it ran. */
	errorsBefore: ErrorChain | null;
}

/**
 * An ACP call ID as a stored tool call ID, built like the bridge's
 * `encodeMcpRequestId`: tagged with the session, base64url, and hashed when
 * long, so the ID matches `[A-Za-z0-9_-]{1,40}` and two sessions differ.
 */
export function encodeHarnessCallId(toolCallId: string, sessionId: string): string {
	const session = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 8);
	const raw = Buffer.from(toolCallId, "utf8").toString("base64url");
	if (raw.length <= MAX_RAW_CALL_ID_CHARS) return `agy_${session}_${raw}`;
	const hashed = createHash("sha256")
		.update(toolCallId, "utf8")
		.digest("base64url")
		.slice(0, MAX_RAW_CALL_ID_CHARS);
	return `agyh_${session}_${hashed}`;
}

/** Top-level keys sorted and descriptive labels dropped, so equal calls compare equal. */
function comparableInput(input: unknown): unknown {
	if (input === null || typeof input !== "object" || Array.isArray(input)) return input ?? null;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(input).sort()) {
		if (DESCRIPTIVE_LABEL_KEYS.has(key.toLowerCase())) continue;
		out[key] = (input as Record<string, unknown>)[key];
	}
	return out;
}

function parsedCall(name: string, input: unknown) {
	return { id: "", name, input: {}, argsJson: JSON.stringify(comparableInput(input)) };
}

/** The duplicate guard's signature for one built-in call (the native loop's encoding). */
export function harnessCallSignature(name: string, input: unknown): string {
	return toolCallSignature([parsedCall(name, input)]);
}

const lineCount = (text: unknown): number =>
	typeof text === "string" && text !== "" ? text.split("\n").length : 0;

/** The text of an event's content items: text, a diff summary, or a terminal reference. */
function contentText(event: HarnessToolEvent): string {
	const parts: string[] = [];
	for (const block of event.content ?? []) {
		if (block === null || typeof block !== "object") continue;
		const item = block as {
			type?: unknown;
			content?: { type?: unknown; text?: unknown };
			path?: unknown;
			oldText?: unknown;
			newText?: unknown;
			terminalId?: unknown;
		};
		if (item.type === "diff" && typeof item.path === "string") {
			const created = item.oldText === null || item.oldText === undefined ? ", new file" : "";
			parts.push(
				`Edited ${item.path} (-${lineCount(item.oldText)} +${lineCount(item.newText)} lines${created})`,
			);
		} else if (item.type === "terminal" && typeof item.terminalId === "string") {
			parts.push(`Terminal ${item.terminalId}`);
		} else {
			const inner = item.content;
			if (inner && inner.type === "text" && typeof inner.text === "string") parts.push(inner.text);
		}
	}
	return parts.join("\n");
}

function rawText(event: HarnessToolEvent): string {
	const raw = event.rawOutput;
	if (raw === undefined || raw === null) return "";
	return typeof raw === "string" ? raw : JSON.stringify(raw);
}

function isFinished(status: string | null): boolean {
	return status === "completed" || status === "failed";
}

/** The harness's exit code; a failed call always counts as an error. */
function exitCodeOf(event: HarnessToolEvent): number {
	if (event.status === "failed") return event.exitCode && event.exitCode !== 0 ? event.exitCode : 1;
	return event.exitCode ?? 0;
}

const quotedNames = (calls: readonly TrackedCall[]): string =>
	[...new Set(calls.map((c) => c.name))].map((n) => `"${n}"`).join(", ");

export class HarnessToolRecorder {
	private readonly thresholds: LoopGuardThresholds;
	private readonly now: () => number;
	private readonly calls = new Map<string, TrackedCall>();
	private readonly stepOf = new Map<TrackedCall, Step>();
	/** The step with a `messageId` still taking calls. */
	private openStep: Step | null = null;
	private lastCallSignature: string | null = null;
	private consecutiveDuplicates = 0;
	private duplicateWarned = false;
	private errors: ErrorChain = { signature: null, count: 0, warned: false };
	private stoppedBy: HarnessGuardReason | null = null;
	private finished = false;

	constructor(private readonly options: HarnessToolRecorderOptions) {
		this.thresholds = { ...DEFAULT_LOOP_GUARD_THRESHOLDS, ...options.thresholds };
		this.now = options.now ?? Date.now;
	}

	/** A guard stopped the turn. */
	get stopped(): boolean {
		return this.stoppedBy !== null;
	}

	/** The started commands (`execute`) with no result yet, in start order; the leader's kill candidates. */
	openCalls(): HarnessOpenCommand[] {
		const out: HarnessOpenCommand[] = [];
		for (const call of this.calls.values()) {
			if (call.answered || call.bridge || call.kind !== "execute") continue;
			out.push({ callId: call.callId, toolCallId: call.toolCallId, name: call.name });
		}
		return out;
	}

	/**
	 * Records one tool event and returns the guard actions it causes. A call is
	 * stored on its first event and answered on its first finished one; repeats of
	 * either change nothing. After a stop, calls are still recorded but no further
	 * action is returned. After `finish`, events are ignored.
	 */
	onEvent(event: HarnessToolEvent): HarnessGuardAction[] {
		if (this.finished) return [];
		const actions: HarnessGuardAction[] = [];
		let call = this.calls.get(this.key(event.toolCallId));
		if (!call) {
			call = this.start(event);
			actions.push(...this.place(call, event.messageId ?? null));
		}
		if (call.answered) return this.live(actions);
		const streamed = contentText(event);
		if (streamed !== "") call.output = streamed;
		if (!isFinished(event.status)) return this.live(actions);
		const text = streamed !== "" ? streamed : call.output !== "" ? call.output : rawText(event);
		this.answer(call, text, exitCodeOf(event));
		const step = this.stepOf.get(call);
		const action = step ? this.checkStepErrors(step) : null;
		if (action) actions.push(action);
		return this.live(actions);
	}

	/**
	 * The turn ended or its route failed: closes the open step, then answers every
	 * started built-in call that has no result, in the order they started. A
	 * command (`execute`) in `killed`, which the leader confirmed it killed (ACP
	 * call IDs, as `openCalls` lists them), is a confirmed cancellation with its
	 * output so far (R-ET126); every other open call is `outcome unknown`
	 * (R-ET125). Bridge calls are left to the bridge. Runs once; a second call
	 * returns nothing. Closing the final step runs its duplicate check, so
	 * `stopped` can become true here.

	 */
	finish(opts: { killed?: ReadonlySet<string> } = {}): HarnessOpenCallOutcome[] {
		if (this.finished) return [];
		this.closeOpenStep();
		this.finished = true;
		const out: HarnessOpenCallOutcome[] = [];
		for (const call of this.calls.values()) {
			if (call.answered || call.bridge) continue;
			const { toolCallId } = call;
			if (call.kind === "execute" && opts.killed?.has(toolCallId)) {
				const output = call.output === "" ? "(no output)" : call.output;
				this.answer(
					call,
					`Error: tool "${call.name}" was stopped before it finished. Output so far:\n${output}`,
					1,
				);
				out.push({ toolCallId, outcome: "cancelled" });
			} else {
				this.answer(
					call,
					`Error: tool "${call.name}" ${BUILTIN_OUTCOME_UNKNOWN}: it did not confirm it stopped; check whether it ran before repeating it`,
					1,
				);
				out.push({ toolCallId, outcome: "unknown" });
			}
		}
		return out;
	}

	private key(toolCallId: string): string {
		return `${this.options.sessionId}:${toolCallId}`;
	}

	private live(actions: HarnessGuardAction[]): HarnessGuardAction[] {
		if (this.stoppedBy !== null && !actions.some((a) => a.action === "stop")) return [];
		return actions;
	}

	/** Puts a new call in its step, closing the previous step when this one is new. */
	private place(call: TrackedCall, messageId: string | null): HarnessGuardAction[] {
		const open = this.openStep;
		if (open && messageId !== null && open.messageId === messageId) {
			open.calls.push(call);
			this.stepOf.set(call, open);
			if (open.errorsBefore) {
				// The error check ran before this call joined: undo it until the step is whole.
				// Keep a warning already sent for the same chain, so it never warns twice.
				const before = open.errorsBefore;
				const sameChain = before.signature === this.errors.signature;
				this.errors = { ...before, warned: before.warned || (sameChain && this.errors.warned) };
				open.errorsBefore = null;
			}
			return [];
		}
		const actions: HarnessGuardAction[] = [];
		const closed = this.closeOpenStep();
		if (closed) actions.push(closed);
		const step: Step = { messageId, calls: [call], errorsBefore: null };
		this.stepOf.set(call, step);
		if (messageId === null) {
			const action = this.checkDuplicate(step);
			if (action) actions.push(action);
		} else {
			this.openStep = step;
		}
		return actions;
	}

	private closeOpenStep(): HarnessGuardAction | null {
		const step = this.openStep;
		if (!step) return null;
		this.openStep = null;
		return this.checkDuplicate(step);
	}

	private start(event: HarnessToolEvent): TrackedCall {
		const name = event.name ?? event.kind ?? "unknown";
		const input =
			event.input !== null && typeof event.input === "object" && !Array.isArray(event.input)
				? event.input
				: {};
		const bridge = event.name !== null && BRIDGE_ENTRY_POINTS.has(event.name);
		const callId = encodeHarnessCallId(event.toolCallId, this.options.sessionId);
		let callMessage: string | null = null;
		if (!bridge) {
			callMessage = insertThreadMessage(
				this.options.db,
				{
					threadId: this.options.threadId,
					role: "tool_call",
					content: JSON.stringify([{ type: "tool_use", id: callId, name, input }]),
					hostOrigin: this.options.siteId,
					modelId: this.options.modelId,
					metadata: { ...EXECUTED_BY_HARNESS },
				},
				this.options.siteId,
			);
			this.options.onStored?.(callMessage);
		}
		const call: TrackedCall = {
			toolCallId: event.toolCallId,
			callId,
			name,
			kind: event.kind,
			input: event.input,
			bridge,
			startedAt: this.now(),
			callMessage,
			output: "",
			answered: false,
			result: null,
		};
		this.calls.set(this.key(event.toolCallId), call);
		return call;
	}

	private answer(call: TrackedCall, content: string, exitCode: number): void {
		if (!call.bridge) {
			const stored = capToolResultContent(
				appendToolDuration(content, Math.max(0, this.now() - call.startedAt)),
			);
			const id = insertThreadMessage(
				this.options.db,
				{
					threadId: this.options.threadId,
					role: "tool_result",
					content: stored,
					hostOrigin: this.options.siteId,
					modelId: this.options.modelId,
					toolName: call.callId,
					exitCode,
					metadata: { ...EXECUTED_BY_HARNESS, call_message: call.callMessage },
				},
				this.options.siteId,
			);
			this.options.onStored?.(id);
		}
		// Only after the row is stored, so a failed insert leaves the call for `finish`.
		call.answered = true;
		call.result = { content, exitCode };
	}

	/** The native loop's duplicate chain, one model step at a time. */
	private checkDuplicate(step: Step): HarnessGuardAction | null {
		if (this.stoppedBy !== null) return null;
		const signature = toolCallSignature(step.calls.map((c) => parsedCall(c.name, c.input)));
		if (signature === this.lastCallSignature) {
			this.consecutiveDuplicates++;
		} else {
			this.consecutiveDuplicates = 1;
			this.lastCallSignature = signature;
			this.duplicateWarned = false;
		}
		const n = this.consecutiveDuplicates;
		const names = quotedNames(step.calls);
		const { maxConsecutiveDuplicateToolCalls: max, duplicateToolCallNudgeAt: nudgeAt } =
			this.thresholds;
		if (n >= max) {
			this.stoppedBy = "duplicate";
			return {
				action: "stop",
				reason: "duplicate",
				detail: `[Agent loop aborted] Detected ${n} consecutive turns issuing the identical tool call(s) (${names}). Aborting to prevent runaway token usage.`,
			};
		}
		if (!this.duplicateWarned && n >= nudgeAt) {
			this.duplicateWarned = true;
			return {
				action: "warn",
				reason: "duplicate",
				prompt: `[Loop guard] You have issued the same ${names} call with the same arguments ${n} turns in a row. Repeating it is not making progress, and the turn will be aborted after ${max - n} more repeat(s). Change strategy now: if you are waiting on external state, schedule a deferred \`task\` to check back later instead of polling inline; delegate the work; or stop and tell the user the current status and what you are waiting on.`,
			};
		}
		return null;
	}

	/** The native loop's identical-error chain, once every call of a step has its result. */
	private checkStepErrors(step: Step): HarnessGuardAction | null {
		if (step.errorsBefore !== null || this.stoppedBy !== null) return null;
		const results: Array<{
			toolCall: { name: string };
			result: { content: string; exitCode: number };
		}> = [];
		for (const c of step.calls) {
			if (!c.result) return null;
			results.push({ toolCall: { name: c.name }, result: c.result });
		}
		step.errorsBefore = { ...this.errors };
		const signature = toolErrorSignature(results);
		if (signature !== null && signature === this.errors.signature) {
			this.errors = { ...this.errors, count: this.errors.count + 1 };
		} else {
			this.errors = { signature, count: signature !== null ? 1 : 0, warned: false };
		}
		const n = this.errors.count;
		if (n === 0) return null;
		const names = quotedNames(step.calls);
		const last = truncateForNudge(results.map((r) => r.result.content).join("\n"));
		if (n >= this.thresholds.maxConsecutiveErrorToolCalls) {
			this.stoppedBy = "identical-error";
			return {
				action: "stop",
				reason: "identical-error",
				detail: `[Agent loop aborted] The ${names} tool returned the identical error ${n} turns in a row. Last error: ${last}`,
			};
		}
		if (!this.errors.warned && n >= this.thresholds.errorSignatureNudgeAt) {
			this.errors = { ...this.errors, warned: true };
			return {
				action: "warn",
				reason: "identical-error",
				prompt: `[Loop guard] The ${names} tool has returned the same error ${n} times in a row. Stop and re-read the error. Error: ${last}`,
			};
		}
		return null;
	}
}
