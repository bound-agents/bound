import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	DEFAULT_MODEL_HINT,
	findFirstLiveUserMessageByThreadSince,
	findLatestLiveAssistantMessageCreatedAtByThread,
	insertMessageRow,
	listRecentLiveMessageContentByThread,
} from "@bound/core";
import type { CapabilityRequirements, ContentBlock, LLMMessage } from "@bound/llm";
import type { Message } from "@bound/shared";
import { parseDiagnosticJson } from "@bound/shared";
import { type AnnotationState, annotateMessagesWithTokens } from "./annotation/annotate";
import { type ProjectedDeliveries, projectBackgroundDeliveries } from "./background-delivery";
import { readFileRef } from "./file-access";
import type { ModelResolution } from "./model-resolution";
import { projectToolResultRows } from "./row-projection";
import { recordMessageSourceId } from "./source-locator";
import type { ReadCaller } from "./task-ownership";
import { extractToolUseIds } from "./tool-pair-sanitize/helpers";
import { answeredCall, reorderPass } from "./tool-pair-sanitize/sanitize";
import { persistImageBlocksAsFileRefs } from "./tool-result-images";
import type { RegisteredTool } from "./types";
import { isYardClientBookkeepingRow } from "./yard-client-rows";

export function refreshModelHintAtTurnBoundary(
	config: { modelId?: string; modelHintBaseline?: string },
	readEffectiveModelHint: () => string,
	onChange: () => void,
): boolean {
	const nextModelId = readEffectiveModelHint();
	// An omitted model and the symbolic default are the same request; treating
	// them as a change would reset cached turn state on every hintless turn.
	// A fallback-dispatched task compares against the hint its fallback model
	// stands in for, so an unchanged primary hint keeps the fallback model.
	const baseline = config.modelHintBaseline ?? config.modelId ?? DEFAULT_MODEL_HINT;
	if (nextModelId === baseline) return false;
	config.modelId = nextModelId;
	config.modelHintBaseline = undefined;
	onChange();
	return true;
}

export function acquireSummaryBackendWithFallback<T>(
	turnModelId: string,
	defaultModelId: string,
	modelIds: string[],
	acquire: (modelId: string) => T | null,
): T | null {
	const candidates = [turnModelId, defaultModelId, ...modelIds];
	for (const modelId of new Set(candidates.filter(Boolean))) {
		const backend = acquire(modelId);
		if (backend) return backend;
	}
	return null;
}

/**
 * Parse persisted message content for the in-memory LLM message path.
 * When content is a JSON-serialized ContentBlock[] carrying a non-text block
 * (image or document), returns the parsed array so drivers can deliver the
 * structured content in the API call. Otherwise returns the original string
 * unchanged.
 *
 * This is the readback counterpart to the live tool-result branch in
 * agent-loop.ts: any role whose row holds a serialized ContentBlock[] — a
 * user prompt with an attached image, or a tool_result with a binary blob —
 * must be parsed back to blocks here, or the driver receives the literal JSON
 * text and the image/document never reaches the model. The image/document
 * guard avoids false-positives on plain-text content that happens to be valid
 * JSON: text-only content is delivered identically as a string.
 */
export function parseContentBlocks(content: string, threadId?: string): string | ContentBlock[] {
	try {
		const parsed = parseDiagnosticJson(content, threadId);
		if (
			Array.isArray(parsed) &&
			parsed.length > 0 &&
			parsed[0]?.type &&
			parsed.some((b: Record<string, unknown>) => b.type === "image" || b.type === "document")
		) {
			return parsed as ContentBlock[];
		}
	} catch {
		// Not JSON — return as-is
	}
	return content;
}

/**
 * Convert persisted assistant content into the public result of an aux invocation.
 * Assistant turns that carry extended-thinking or tool-use blocks are stored as a
 * JSON ContentBlock[] transcript so they can be replayed to the provider. That
 * persistence format is not a caller-facing result: an aux caller receives only
 * the assistant's final visible text.
 */
export function extractAssistantText(content: string): string {
	try {
		const parsed = parseDiagnosticJson(content);
		if (!Array.isArray(parsed) || !parsed.every((block) => block && typeof block === "object")) {
			return content;
		}

		const textBlocks = parsed.filter(
			(block): block is { type: "text"; text: string } =>
				block.type === "text" && typeof block.text === "string",
		);
		return textBlocks.length > 0
			? textBlocks.map((block) => block.text).join("\n")
			: "(no response)";
	} catch {
		return content;
	}
}

/**
 * Finds the first user message in a thread that arrived after the last
 * assistant response — i.e., a message that was likely skipped because
 * the agent loop was already active when it was delivered.
 *
 * Used by the start.ts event handler in its `finally` block: after a loop
 * completes, call this to detect queue-skipped messages and re-trigger.
 */
export function findPendingUserMessage(
	db: Database,
	threadId: string,
): { id: string; content: string; role: "user" } | null {
	const lastAssistant = findLatestLiveAssistantMessageCreatedAtByThread(db, threadId);

	const cutoff = lastAssistant?.created_at ?? "1970-01-01T00:00:00.000Z";

	return findFirstLiveUserMessageByThreadSince(db, threadId, cutoff);
}

interface ThreadMessageOpts {
	threadId: string;
	role: import("@bound/shared").MessageRole;
	content: string;
	hostOrigin: string;
	modelId?: string | null;
	toolName?: string | null;
	exitCode?: number;
	metadata?: Record<string, unknown>;
}

/**
 * Serialize a plain-text assistant reply for the `messages.content` column.
 * Renderers and context replay treat a `[`-prefixed string as a JSON
 * `ContentBlock[]`, so text that itself begins with `[` (including a model's
 * cut-off imitation of the block format, #340) is wrapped in a single text block.
 * The stored value is then always plain text or a complete JSON block array.
 */
export function serializeAssistantText(text: string): string {
	if (!text.startsWith("[")) return text;
	return JSON.stringify([{ type: "text", text }]);
}

/** Insert a message into a thread via the change-log outbox. Returns the message ID. */
export function insertThreadMessage(db: Database, opts: ThreadMessageOpts, siteId: string): string {
	const id = randomUUID();
	const now = new Date().toISOString();
	insertMessageRow(
		db,
		{
			id,
			thread_id: opts.threadId,
			role: opts.role,
			content: opts.content,
			model_id: opts.modelId ?? null,
			tool_name: opts.toolName ?? null,
			created_at: now,
			modified_at: now,
			host_origin: opts.hostOrigin,
			deleted: 0,
			exit_code: opts.exitCode ?? null,
			metadata: opts.metadata === undefined ? null : JSON.stringify(opts.metadata),
		},
		siteId,
	);
	return id;
}

/**
 * An MCP server command in `bms_bash` prints a tool's mixed media as the
 * bridge's JSON ContentBlock[] on stdout. Without this lift the shell path
 * treats it as text: an image past the 50,000-char offload threshold becomes a
 * file pointer and the model never sees it. When stdout alone (no stderr) is a
 * ContentBlock[] carrying an image or document, rewrite inline images to
 * `file_ref` (bytes to `files`) and return the light JSON; otherwise null.
 */
export function liftMediaCommandOutput(
	stdout: string | undefined,
	stderr: string | undefined,
	db: Database,
	siteId: string,
	createdBy: string | null,
): string | null {
	if (!stdout || (stderr && stderr.trim() !== "")) return null;
	const parsed = parseContentBlocks(stdout.trim());
	if (!Array.isArray(parsed)) return null;
	return JSON.stringify(persistImageBlocksAsFileRefs(parsed, db, siteId, createdBy));
}

/** Build a human-readable result string from command stdout/stderr/exitCode. */
export function buildCommandOutput(
	stdout: string | undefined,
	stderr: string | undefined,
	exitCode: number | undefined,
): string {
	const parts: string[] = [];
	if (stdout) parts.push(stdout);
	if (stderr) parts.push(stderr);
	if (parts.length === 0) {
		parts.push(
			(exitCode ?? 0) === 0 ? "Command completed successfully" : `Exit code: ${exitCode ?? 1}`,
		);
	}
	return parts.join("\n");
}

/** Extract a display-safe model ID from a ModelResolution, with fallback. */
export function getResolvedModelId(resolution: ModelResolution | null, fallback?: string): string {
	if (resolution && resolution.kind !== "error") {
		return resolution.modelId;
	}
	return fallback ?? "unknown";
}

/**
 * The `RouteId` that served a resolution, or null when unavailable. For a local
 * resolution it is the router's recorded route identity for the backend id; for
 * a remote resolution it is the serving host's advertised `routeId`. Recorded on
 * the turn row (`turns.route_id`) so the NEXT turn can resolve thread-sticky
 * routing (2026-11-21-model-routing.md §5.3).
 */
export function getResolvedRouteId(
	resolution: ModelResolution | null,
	getLocalRouteId: (backendId: string) => string | null,
): string | null {
	if (!resolution || resolution.kind === "error") return null;
	if (resolution.kind === "local") return getLocalRouteId(resolution.modelId);
	return resolution.hosts[0]?.routeId ?? null;
}

/**
 * Conservative output budget used when neither the loop nor the backend
 * advertises one. This must stay aligned with context assembly's fallback
 * reserve: the number subtracted from the context window is also the number
 * sent on the wire. Omitting max_tokens lets some providers substitute their
 * model-wide maximum (observed: 128k on GLM-5), invalidating assembly's 8k
 * reserve and producing a context-length 400 once history grows.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_000;

/**
 * Reconciles the agent-loop default `max_tokens` budget with a per-backend
 * cap configured in `model_backends.json#max_output_tokens`. Returns
 * `min(defaultMax, cap)` when both are positive integers. When only one is
 * present, returns it. When neither is present, returns the conservative 8k
 * fallback rather than omitting max_tokens and accepting a provider-defined
 * default that may consume most of the context window.
 *
 * Exists because some Bedrock models reject an explicit `maxTokens` above
 * their ceiling with `max_tokens exceeds model limit of N` — notably
 * Nova Pro. The backend cap is treated as an upper bound only: if an operator
 * sets a cap above the configured default, the default still wins.
 *
 * Exported so both the agent-loop (local path) and relay-processor (receiver
 * side) reuse one definition — defence-in-depth against stale requester
 * payloads and provider defaults.
 */
export function clampMaxOutputTokens(
	defaultMax: number | undefined,
	cap: number | undefined,
): number {
	const hasDefault =
		typeof defaultMax === "number" && Number.isFinite(defaultMax) && defaultMax > 0;
	const hasCap = typeof cap === "number" && Number.isFinite(cap) && cap > 0;
	if (hasDefault && hasCap) return Math.min(defaultMax, Math.floor(cap));
	if (hasDefault) return defaultMax;
	if (hasCap) return Math.floor(cap);
	return DEFAULT_MAX_OUTPUT_TOKENS;
}

/** Detect capability requirements for a thread (vision, tool_use). */
export function deriveCapabilityRequirements(
	db: Database,
	threadId: string,
	hasTools: boolean,
): CapabilityRequirements | undefined {
	const req: CapabilityRequirements = {};

	if (hasTools) {
		req.tool_use = true;
	}

	try {
		const recentMsgs = listRecentLiveMessageContentByThread(db, threadId, 5);

		const hasImageBlock = recentMsgs.some((m) => {
			try {
				const blocks = parseDiagnosticJson(m.content, threadId);
				return Array.isArray(blocks) && blocks.some((b: { type?: string }) => b.type === "image");
			} catch {
				return false;
			}
		});

		if (hasImageBlock) {
			req.vision = true;
		}
	} catch {
		// Non-fatal: proceed without vision requirement
	}

	return Object.keys(req).length > 0 ? req : undefined;
}

/**
 * An agent loop's requirements, marked as a loop's whatever its tools
 * (R-ET20, R-ET34): an `external` route is excluded unless `whole_turn` is
 * honoured. A `noTools` run (only cache-warm pokes set it) never keeps `whole_turn`.
 */
export function markAgentLoop(
	requirements: CapabilityRequirements | undefined,
	noTools: boolean,
): CapabilityRequirements {
	const marked: CapabilityRequirements = { ...requirements, agent_loop: true };
	if (noTools) delete marked.whole_turn;
	return marked;
}

export interface DbMessageRow {
	id: string;
	thread_id: string;
	role: string;
	content: string;
	model_id: string | null;
	tool_name: string | null;
	created_at: string;
	modified_at: string | null;
	host_origin: string;
	deleted: number;
	metadata?: string | null;
	exit_code?: number | null;
}

/** Purges and results referring back into the immutable prefix need a cold rebuild. */
export function deltaRequiresColdReassembly(
	rows: DbMessageRow[],
	carried: ReadonlyArray<LLMMessage> = [],
	state?: Pick<AnnotationState, "knownToolUseIds">,
): boolean {
	const cachedCallIds = new Set<string>(state?.knownToolUseIds);
	for (const msg of carried) {
		if (msg.role !== "tool_call") continue;
		for (const id of extractToolUseIds(
			typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
		))
			cachedCallIds.add(id);
	}
	// Providers may reuse IDs in every response. Only a result whose call has
	// not yet appeared in this delta can answer a call in the immutable prefix.
	const declaredInDelta = new Set<string>();
	const callsInDelta = new Set<string>();
	for (const row of rows) {
		if (row.role === "purge") return true;
		if (row.role === "tool_call") {
			callsInDelta.add(row.id);
			for (const id of extractToolUseIds(row.content)) declaredInDelta.add(id);
		} else if (row.role === "tool_result" && !isYardClientBookkeepingRow(row)) {
			// It names an earlier call whose ID a call in this delta reused (#1016).
			const named = answeredCall({ role: "tool_result", metadata: row.metadata ?? null });
			if (named !== null && !callsInDelta.has(named) && cachedCallIds.has(row.tool_name ?? ""))
				return true;
			// A result with no call in this delta answers a cached call, or a purged one whose text cold
			// assembly hides (#1028). Either way only full-history repair pairs it correctly.
			if (row.tool_name === null) {
				if (declaredInDelta.size === 0) return true;
			} else if (!declaredInDelta.has(row.tool_name)) {
				return true;
			}
		}
	}
	return false;
}

/** Warm rows use cold annotation, including model markers and canonical key order. */
export function convertDeltaMessages(
	rows: DbMessageRow[],
	options: {
		db?: Database;
		nowMs?: number;
		state?: AnnotationState;
		taskId?: string;
		operatorUserId?: string;
		/** #1099: delivered rows outside the delta whose results this turn appends. */
		deliveries?: ReadonlyArray<Message>;
		onProjected?: (projected: ProjectedDeliveries | null) => void;
	} = {},
): LLMMessage[] {
	const projectedRows = projectToolResultRows(
		rows
			.filter(
				(row) => !isYardClientBookkeepingRow(row) && row.role !== "purge" && row.role !== "system",
			)
			.map((row): Message => ({
				...row,
				role: (row.role === "alert" ? "developer" : row.role) as Message["role"],
				content: row.role === "alert" ? `[system alert] ${row.content}` : row.content,
				metadata: row.metadata ?? null,
				exit_code: row.exit_code ?? null,
			})),
		options.db,
		{ taskId: options.taskId, operatorUserId: options.operatorUserId },
	);
	const extra = projectToolResultRows(options.deliveries ?? [], options.db, {
		taskId: options.taskId,
		operatorUserId: options.operatorUserId,
	});
	const deliveries = projectBackgroundDeliveries(projectedRows, extra);
	options.onProjected?.(deliveries.projected);
	const messages = deliveries.messages;
	// Reorder complete delta pairs just like cold. Do not manufacture repair stubs
	// here: hasOrphanedToolCall must send incomplete windows through full cold repair.
	const reordered = reorderPass(messages);
	const projected = annotateMessagesWithTokens({
		messages: reordered,
		nowMs: options.nowMs,
		state: options.state,
	});
	projected.messages.forEach((msg, i) => {
		recordMessageSourceId(msg, projected.sourceIds[i]);
	});
	return projected.messages;
}

/**
 * Scan an LLMMessage[] for tool_calls whose tool_use ids are not matched by a
 * following tool_result before any non-tool message appears.
 *
 * The warm path appends delta messages to a previously-assembled prefix
 * WITHOUT re-running the full tool-pair sanitizer in `context-assembly.ts`.
 * When a tool_call was left pending at turn boundary (e.g. a long-running
 * client tool that hadn't returned before the user sent a follow-up, or the
 * agent loop yielded mid-batch), the merged warm-path array can contain a
 * tool_call with no tool_result. Sending that to the AI SDK raises
 * `MissingToolResultsError` and the whole turn errors out. Detect the
 * condition so the caller can fall through to the cold path, where Stage 3
 * sanitization synthesizes the missing results.
 *
 * Matches the semantics used by the AI SDK's prompt validator: a tool_call's
 * tool_use ids are considered answered only when every id is followed by a
 * tool_result (in any order) BEFORE the next user / assistant / system turn.
 * Tool-call content that fails to parse as JSON ContentBlock[] is treated as
 * a single opaque tool_use — absent any matching tool_result it is still an
 * orphan.
 *
 * A second result for an id already answered in the open window also returns
 * true: cold repair keeps only the first, so the warm path must not send both
 * (#896).
 */
export function hasOrphanedToolCall(messages: LLMMessage[]): boolean {
	const pending = new Set<string>();
	const answered = new Set<string>();
	let inActiveToolCall = false;

	const closeWindow = (): boolean => {
		if (pending.size > 0 || inActiveToolCall) return true;
		return false;
	};

	for (const msg of messages) {
		if (msg.role === "tool_call") {
			// A new tool_call opens a fresh pending window. If the previous
			// tool_call still has unmatched ids, that's already an orphan —
			// report it up.
			if (closeWindow()) return true;
			pending.clear();
			answered.clear();
			inActiveToolCall = true;
			const content = Array.isArray(msg.content) ? msg.content : msg.content;
			try {
				const blocks =
					typeof content === "string" ? JSON.parse(content) : (content as ContentBlock[]);
				if (Array.isArray(blocks)) {
					for (const b of blocks) {
						if ((b as { type?: string }).type === "tool_use" && (b as { id?: string }).id) {
							pending.add((b as { id: string }).id);
						}
					}
				}
			} catch {
				// Non-parseable content: treat as one opaque tool_use. The
				// inActiveToolCall flag alone is enough to flag it as an
				// orphan if no tool_result follows.
			}
			continue;
		}

		if (msg.role === "tool_result") {
			if (!inActiveToolCall) {
				// Orphan tool_result on its own — no tool_call in scope.
				return true;
			}
			if (msg.tool_use_id) {
				if (answered.has(msg.tool_use_id)) return true;
				if (pending.delete(msg.tool_use_id)) answered.add(msg.tool_use_id);
			}
			// Any result satisfies the opaque single-tool case.
			if (pending.size === 0) {
				inActiveToolCall = false;
			}
			continue;
		}

		if (msg.role === "cache" || msg.role === "developer") {
			// Cache markers and developer tails are protocol-internal and
			// can legitimately appear anywhere — they do NOT close a tool
			// pair window.
			continue;
		}

		// Any real conversation role (user / assistant / system) closes the
		// tool pair window. Unmatched ids at this point are orphans.
		if (closeWindow()) return true;
		pending.clear();
		inActiveToolCall = false;
	}

	// End of messages — surviving pending ids are orphans.
	return closeWindow();
}

/**
 * Decide whether a relay tool call should be re-dispatched after a failure.
 *
 * Retry policy:
 *   - Aborted runs never retry.
 *   - The retry budget (`attempt < maxAttempts`) is hard-capped.
 *   - `retriable=false` is final; never retry.
 *   - `definitely_not_executed=true` (hub fast-fail) — always retry. Strongest
 *     signal; the target tool provably never ran, so retry is safe even for
 *     non-idempotent tools.
 *   - `annotations.readOnly === true` or `annotations.idempotent === true` —
 *     retry safe. A duplicate execution leaves the system in the same final
 *     state as a single execution. Used for ambiguous failures (full timeouts,
 *     target-side errors) where the target may have started executing.
 *   - Otherwise — refuse. The agent surfaces the error to the model rather
 *     than risking a silent double-execution.
 *
 * Annotation trust model: per the MCP spec, `idempotentHint`/`readOnlyHint`
 * are HINTS, not guarantees. A target's tool can lie about being idempotent.
 * Worst case: their bug → double execution. We use these for retry policy
 * only, never for security gating.
 */
export interface ToolAnnotations {
	idempotent?: boolean;
	readOnly?: boolean;
}

/**
 * Look up a tool's idempotency annotations from the local registry. Prefers
 * `resolveAnnotations(args)` (per-action) when defined; falls back to the
 * static `idempotent`/`readOnly` fields. Returns an empty object for unknown
 * tools — the agent loop treats that as "no annotation info".
 *
 * Currently scoped to the local tool registry. Relay-routed tools (where the
 * target's annotations live on a different host) are resolved separately at
 * dispatch time and the result is carried on the relay request itself.
 */
export function resolveToolAnnotations(
	registry: Map<string, RegisteredTool>,
	toolName: string,
	args: Record<string, unknown>,
): ToolAnnotations {
	const tool = registry.get(toolName);
	if (!tool) return {};
	if (tool.resolveAnnotations) {
		return tool.resolveAnnotations(args);
	}
	const result: ToolAnnotations = {};
	if (tool.idempotent !== undefined) result.idempotent = tool.idempotent;
	if (tool.readOnly !== undefined) result.readOnly = tool.readOnly;
	return result;
}

/**
 * Build a `resolveFileRef` callback for ChatParams that fetches base64 file
 * bytes from the local `files` table. Used as defense-in-depth so file_ref
 * images and documents survive even when context-assembly's pre-resolution
 * was bypassed (test paths, future code paths). When the file row is missing
 * or has empty content, returns null and the LLM bridge emits a clear
 * `[Image unavailable: …]` placeholder rather than silently dropping. A file
 * the caller may not read resolves as missing (#865).
 */
export function createFileRefResolver(
	db: Database,
	caller: ReadCaller,
): (fileId: string) => string | null {
	return (fileId) => readFileRef(db, fileId, caller);
}
