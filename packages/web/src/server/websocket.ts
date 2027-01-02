import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { persistImageBlocksAsFileRefs, resolveSatelliteUserIds } from "@bound/agent";
import {
	acknowledgeClientToolCall,
	advertiseWorkspaceSession,
	assignQueuedClientToolCallConnection,
	clientResultLink,
	countBackgroundToolCallsByThread,
	countProcessingClientToolCallsForConnection,
	enqueueToolResult,
	expireClientToolCallsForConnection,
	findClientSessionIdById,
	findClientToolCallEntry,
	findFileByIdActive,
	findHostSiteIdAndNameById,
	findLatestTurnCacheStateByThread,
	findLiveClientSessionIdById,
	findLiveThreadById,
	findLiveThreadIdById,
	findMessageById,
	findThreadOwnerId,
	findThreadParentIdById,
	findThreadWorkspaceBinding,
	findTurnState,
	findUserDisplayNameById,
	getClientToolCallStatus,
	getPendingClientToolCalls,
	hasExpiredClientToolCall,
	hasInFlightClientToolCallsForConnection,
	insertMessageRow,
	insertRow,
	isMessageCancelled,
	listClientSessionIdsByConnectionId,
	listLiveSatelliteClientToolsForUser,
	listLiveThreadWorkspaceBindings,
	listLiveWorkspaceSessionAdvertisements,
	listQueuedClientToolCallsForConnection,
	listRemoteClientToolsForThreads,
	listRemoteWorkspaceSessionsForThreads,
	listThreadsWithPendingClientToolCalls,
	parseWorkspaceRef,
	reapStaleWorkspaceSessions,
	reportsTurns,
	type SatelliteMeta,
	softDelete,
	updateClaimedBy,
	updateRow,
	withdrawWorkspaceSession,
	withTx,
	workspaceRefMatches,
} from "@bound/core";
import { sniffImageMediaType } from "@bound/llm";
import type {
	EventMap,
	Logger,
	Message,
	NumberedMessage,
	SerializedSpan,
	StatusForwardPayload,
	TypedEventEmitter,
	YardExecutionEvent,
} from "@bound/shared";
import {
	appendToolDuration,
	capToolResultContent,
	DEFAULT_MAX_INFLIGHT_CLIENT_TOOLS_PER_SESSION,
	extractTraceContext,
	formatFileAttachment,
	getBuildInfo,
	getTraceExporter,
	isLegacyShellInfoCall,
	isSatelliteToolName,
	isShellToolName,
	legacyShellInfoText,
	normalizeShellKind,
	reExportSpans,
	registeredShellToolFor,
	resolveClientToolTarget,
	SESSION_CAPABILITIES_FRAME,
	SESSION_CAPABILITY_FROZEN_SESSION_PROMPT,
	SESSION_CAPABILITY_TURN_FRAMES,
	SESSION_WELCOME_FRAME,
	SYSTEM_TASK_OWNER,
} from "@bound/shared";
import {
	isSupportedVideoMediaType,
	isVideoMediaType,
	MAX_IMAGE_ATTACHMENT_BYTES,
	MAX_VIDEO_ATTACHMENT_BYTES,
	normalizeMediaType,
	sniffVideoMediaType,
} from "@bound/shared/attachment-media";
import { canUserReadFile } from "@bound/shared/file-ownership";
import {
	plainShellOutput,
	SESSION_CAPABILITY_TOOL_OUTPUT,
	SHELL_OUTPUT_INTERVAL_MS,
	SHELL_OUTPUT_WS_BUFFER_LIMIT,
	SHELL_TAIL_CHARS,
} from "@bound/shared/shell-output";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { ServerWebSocket } from "bun";
import { z } from "zod";
import { reapStaleClientSessions } from "./client-session-reaper";
import { formatClientSessionId } from "./lib/client-session-id";
import type { EmitToolCancel, HandleMessageTracker } from "./lib/handler-types";
import { storeFile } from "./routes/files";
import { TerminalSessionError, type TerminalSessionManager } from "./terminal-sessions";
import {
	recordClientToolResultReceive,
	recordSessionHostHandoff,
	startClientToolResultReceive,
	startSessionHostHandoff,
} from "./trace-topology";
import { YardExecutionCache } from "./yard-execution-cache";

type SyncedClientTool = {
	type: "function";
	function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** Parse a synced client_sessions.client_tools value; malformed entries are dropped. */
export function parseClientTools(raw: string): SyncedClientTool[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.filter(
		(d): d is SyncedClientTool =>
			typeof d === "object" &&
			d !== null &&
			(d as { type?: unknown }).type === "function" &&
			typeof (d as { function?: { name?: unknown } }).function?.name === "string",
	);
}

const MAX_CONTENT_LENGTH = 512 * 1024;
// Per-attachment decoded byte cap for inline image/document prompts.
// Generous enough for editor screenshots; bounds a single malicious
// or accidental megablob before it hits the files table. Video attachments
// get their own, larger cap (MAX_VIDEO_ATTACHMENT_BYTES).
const MAX_ATTACHMENT_BYTES = MAX_IMAGE_ATTACHMENT_BYTES;
const MAX_FILE_IDS = 20;
/**
 * How long a workspace thread attached on demand from a relayed call (#421)
 * stays attached without a synced binding row before reconcile releases it.
 */
const WORKSPACE_ON_DEMAND_GRACE_MS = 5 * 60_000;

/**
 * Turn `message:send` file_ids into prompt blocks, preserving file_ids order.
 * A stored file whose bytes sniff as jpeg/png/gif/webp becomes a `file_ref`
 * image block (the description names the file and its path, so the Stage 5b
 * `[Image: …]` substitution still tells a non-vision model what was attached).
 * A file whose bytes sniff as a supported video container (MP4, WebM,
 * QuickTime, Ogg/Theora) becomes a `file_ref` document block with the video
 * media type — the web media gallery renders it as a player, and its
 * `text_representation` is the attachment line the model sees (#486). Every
 * other file (text, SVG, other binaries) stays a formatted text attachment
 * line. Unresolvable ids are skipped.
 */
export function resolveFileAttachmentBlocks(
	db: Database,
	fileIds: readonly string[],
): Array<Record<string, unknown>> {
	const blocks: Array<Record<string, unknown>> = [];
	for (const fileId of fileIds) {
		const file = findFileByIdActive(db, fileId);
		if (!file) continue;
		const name = file.path.split("/").pop() ?? file.path;
		const attachmentLine = formatFileAttachment(name, file.path, file.size_bytes);
		// Binary rows store base64. 16 base64 chars decode to the 12 bytes the
		// image magic-number sniff needs; the video sniff looks further in (WebM
		// doctype, Ogg Theora header), so it gets the first 192 decoded bytes.
		// Text rows are never media.
		const head =
			file.is_binary === 1 && typeof file.content === "string"
				? Buffer.from(file.content.slice(0, 256), "base64")
				: null;
		const mediaType = head ? sniffImageMediaType(head.subarray(0, 12)) : null;
		const videoType =
			head && !mediaType && file.size_bytes <= MAX_VIDEO_ATTACHMENT_BYTES
				? sniffVideoMediaType(head)
				: null;
		if (mediaType) {
			blocks.push({
				type: "image",
				source: { type: "file_ref", media_type: mediaType, file_id: file.id },
				description: `${name} (attached file saved to ${file.path})`,
			});
		} else if (videoType) {
			blocks.push({
				type: "document",
				source: { type: "file_ref", media_type: videoType, file_id: file.id },
				text_representation: attachmentLine,
				title: name,
				filename: name,
			});
		} else {
			blocks.push({ type: "text", text: attachmentLine });
		}
	}
	return blocks;
}

/**
 * File ids to attach to a message in a thread of `threadUserId`. A user-owned
 * file that user may not read (the operator's own upload, sent into their
 * thread) is copied for them, or their agent could not open it (#865). One whose
 * content is not stored here has nothing to copy and stays a plain reference.
 */
async function shareAttachments(
	db: Database,
	siteId: string,
	fileIds: readonly string[],
	threadUserId: string,
	hostOrigin: string,
): Promise<string[]> {
	const reader = new Set([threadUserId]);
	const shared: string[] = [];
	for (const fileId of fileIds) {
		const file = findFileByIdActive(db, fileId);
		if (!file || file.content === null || canUserReadFile(file, reader)) {
			shared.push(fileId);
			continue;
		}
		const binary = file.is_binary === 1;
		shared.push(
			await storeFile(db, siteId, {
				name: file.path.split("/").pop() ?? "attachment",
				mimeType: binary ? "application/octet-stream" : "text/plain",
				data: new Uint8Array(Buffer.from(file.content, binary ? "base64" : "utf8")).buffer,
				createdBy: threadUserId,
				hostOrigin,
			}),
		);
	}
	return shared;
}

/**
 * Persist prompt blocks: a JSON ContentBlock[] only when a non-text block is
 * present — the exact condition parseContentBlocks parses back on readback. A
 * text-only array flattens to a plain string (identical delivery), so the
 * readback always round-trips.
 */
function serializePromptBlocks(blocks: Array<Record<string, unknown>>): string {
	const hasNonText = blocks.some((b) => b.type === "image" || b.type === "document");
	return hasNonText
		? JSON.stringify(blocks)
		: blocks
				.map((b) => (b.type === "text" ? ((b.text as string) ?? "") : ""))
				.filter((t) => t.length > 0)
				.join("\n\n");
}

// Zod schemas for all client→server message types
const sessionConfigureSchema = z.object({
	type: z.literal("session:configure"),
	tools: z.array(
		z.object({
			type: z.literal("function"),
			function: z.object({
				name: z.string(),
				description: z.string(),
				parameters: z.record(z.string(), z.unknown()),
			}),
		}),
	),
	systemPromptAddition: z.string().optional(),
	/** Session-frozen prompt bytes (boundless git-context + context-files). */
	frozenSessionPrompt: z.string().optional(),
	/**
	 * Satellite identity (#547): the `name` half of the session's `name@host`
	 * ref (basename of its cwd) plus the cwd, OS, and shell tool rendered in the
	 * live satellite roster. The daemon supplies `host`.
	 */
	satellite: z
		.object({
			name: z
				.string()
				.regex(/^[A-Za-z0-9._-]{1,64}$/)
				.optional(),
			cwd: z.string().max(4096).optional(),
			os: z.string().max(64).optional(),
			shell: z.string().max(64).optional(),
			features: z.array(z.string().max(64)).max(32).optional(),
		})
		.optional(),
});

// ContentBlock variants accepted from clients on the prompt + tool:result
// paths (excludes tool_use and thinking — those are agent-emitted, never
// client-sent). Shared by message:send (image/document prompt attachments)
// and tool:result (binary tool outputs).
const contentBlockSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("text"), text: z.string() }),
	z.object({
		type: z.literal("image"),
		source: z.object({
			type: z.enum(["base64", "file_ref"]),
			media_type: z.string().optional(),
			data: z.string().optional(),
			file_id: z.string().optional(),
		}),
		description: z.string().optional(),
	}),
	z.object({
		type: z.literal("document"),
		source: z.object({
			type: z.enum(["base64", "file_ref"]),
			media_type: z.string().optional(),
			data: z.string().optional(),
			file_id: z.string().optional(),
		}),
		text_representation: z.string(),
		title: z.string().optional(),
	}),
]);

const messageSendSchema = z.object({
	type: z.literal("message:send"),
	thread_id: z.string(),
	content: z.union([z.string(), z.array(contentBlockSchema)]),
	file_ids: z.array(z.string()).optional(),
	model_id: z.string().optional(),
	trace_context: z.string().optional(),
	// Sender's UTC offset in minutes (east-of-UTC positive: EDT=-240, JST=+540),
	// captured client-side at send. Stored in messages.metadata.tz_offset and read
	// by Stage-5 annotation to render the user-message timestamp prefix in local
	// wall-clock. Optional: absent for autonomous/task-driven user messages.
	tz_offset: z.number().int().min(-840).max(840).optional(),
	// The sending client and its number for this message, so a cancel can tell which
	// messages came before it (#993). Absent from older clients.
	client_id: z.string().min(1).max(100).optional(),
	client_seq: z.number().int().positive().optional(),
});

/** What names a client's message, also in a frame that is otherwise invalid (#986). */
const numberedSendSchema = messageSendSchema
	.pick({ type: true, thread_id: true, client_id: true, client_seq: true })
	.required();

const threadSubscribeSchema = z.object({
	type: z.literal("thread:subscribe"),
	thread_id: z.string(),
	/**
	 * Read-only observer subscription (#759): live frames for the thread, but
	 * the connection never becomes its tool session, even with tools configured.
	 */
	observe: z.boolean().optional(),
	/** The last message this client sent here: say so again if a cancel dropped it (#993). */
	awaiting: z.object({ client_id: z.string(), client_seq: z.number().int() }).optional(),
});

const threadUnsubscribeSchema = z.object({
	type: z.literal("thread:unsubscribe"),
	thread_id: z.string(),
});

const toolResultSchema = z.object({
	type: z.literal("tool:result"),
	call_id: z.string(),
	/** The `entry_id` of the `tool:call` this answers; absent from older clients (#1012). */
	entry_id: z.string().optional(),
	thread_id: z.string(),
	content: z.union([z.string(), z.array(contentBlockSchema)]),
	is_error: z.boolean().optional(),
	trace_data: z.string().optional(), // serialized span array JSON (optional)
});

// Silent context staging — an MCP App's `ui/update-model-context` persists a
// `developer`-role message WITHOUT firing a turn. Per invariant #9 the staged
// row merges into the next user turn (wrapped in <system-context>), and an
// orphan stage with no following user turn is naturally dropped — which is
// exactly "stage for the next interaction" semantics. This is the spec-correct
// counterpart to `message:send` (which is `ui/message`: persist a user turn AND
// fire inference now).
const contextStageSchema = z.object({
	type: z.literal("context:stage"),
	thread_id: z.string(),
	content: z.union([z.string(), z.array(contentBlockSchema)]),
});

// Application-level heartbeat. Distinct from WS protocol ping/pong (which Bun
// may answer below the JS event loop, so a wedged client's socket can still
// look alive): this rides the same JS timer path the client uses for
// everything else, so it stops the instant the client's event loop wedges.
// That silence is what the liveness sweep keys on. Server replies { type:
// "pong" } so the client can likewise notice a dead server.
const pingSchema = z.object({
	type: z.literal("ping"),
});

// Headless workspace registration (#342, `boundless --workspace`). The
// connection serves client tools for every thread bound to this workspace name
// (see `reconcileWorkspaceSessions`) rather than for threads it subscribes to.
const workspaceRegisterSchema = z.object({
	type: z.literal("workspace:register"),
	name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
});

// Interactive terminal tabs (#613). Sessions are daemon-owned and outlive the
// socket; a reconnecting client reattaches by `session_id`.
const terminalCols = z.number().int().min(1).max(1000);
const terminalRows = z.number().int().min(1).max(500);
const terminalSessionId = z.string().min(1).max(128);
const terminalClientMessageSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("terminal:create"),
		cols: terminalCols,
		rows: terminalRows,
		title: z.string().max(64).optional(),
		request_id: z.string().max(128).optional(),
	}),
	z.object({ type: z.literal("terminal:list") }),
	z.object({
		type: z.literal("terminal:attach"),
		session_id: terminalSessionId,
		cols: terminalCols.optional(),
		rows: terminalRows.optional(),
	}),
	z.object({ type: z.literal("terminal:detach"), session_id: terminalSessionId }),
	z.object({
		type: z.literal("terminal:input"),
		session_id: terminalSessionId,
		data: z.string().max(64 * 1024),
	}),
	z.object({
		type: z.literal("terminal:resize"),
		session_id: terminalSessionId,
		cols: terminalCols,
		rows: terminalRows,
	}),
	z.object({ type: z.literal("terminal:close"), session_id: terminalSessionId }),
]);

// Discriminated union for all message types
const toolOutputSchema = z.object({
	type: z.literal("tool:output"),
	thread_id: z.string().max(256),
	call_id: z.string().max(256),
	entry_id: z.string().max(256).optional(),
	stream: z.enum(["stdout", "stderr"]),
	chunk: z.string().max(SHELL_TAIL_CHARS),
});

const wsClientMessageSchema = z.discriminatedUnion("type", [
	sessionConfigureSchema,
	messageSendSchema,
	threadSubscribeSchema,
	threadUnsubscribeSchema,
	toolResultSchema,
	toolOutputSchema,
	contextStageSchema,
	pingSchema,
	workspaceRegisterSchema,
	...terminalClientMessageSchema.options,
]);

interface ClientConnection {
	ws: ServerWebSocket<unknown>;
	connectionId: string;
	/** Per-socket ingress rate limit, checked before consulting the dispatch store. */
	nextToolOutputAt?: number;
	/** Only dispatched shell calls on this socket: row ID to [thread, call]. */
	shellPreviewEntries?: Map<string, string>;
	subscriptions: Set<string>;
	/** Satellite name from `session:configure` (#547); a workspace name takes precedence. */
	satelliteName?: string;
	/** Satellite cwd / OS / shell descriptor from `session:configure` (#547). */
	satelliteMeta: SatelliteMeta;
	clientTools: Map<
		string,
		{
			type: "function";
			function: {
				name: string;
				description: string;
				parameters: Record<string, unknown>;
			};
		}
	>;
	systemPromptAddition: string | undefined;
	threadSystemPromptAdditions: Map<string, string>;
	/** Session-frozen prompt bytes from the latest session:configure, if any. */
	frozenSessionPrompt: string | undefined;
	threadFrozenSessionPrompts: Map<string, string>;
	/**
	 * Epoch ms of the last inbound WS message on this connection (any type,
	 * including the application-level heartbeat). The liveness sweep compares
	 * this against a staleness threshold.
	 */
	lastSeenAt: number;
	/**
	 * Whether this connection has ever sent an application-level heartbeat.
	 * The liveness sweep only reaps connections that heartbeat: a client that
	 * never has is an older build (or a non-heartbeating surface like the web
	 * UI) whose silence carries no liveness signal, so it falls back to the
	 * existing TTL/idle behavior and is never force-closed mid-tool-call.
	 */
	heartbeatSeen: boolean;
	/** Workspace name from `workspace:register` (#342); undefined for interactive sessions. */
	workspaceName?: string;
	/** Threads this workspace connection holds through a binding (not a subscribe). */
	workspaceThreads: Set<string>;
	/**
	 * Threads attached on demand from a relayed call's `workspace` ref (#421)
	 * before their binding row synced, keyed to the attach time. Reconcile keeps
	 * them attached for `WORKSPACE_ON_DEMAND_GRACE_MS` while the binding
	 * catches up.
	 */
	pendingWorkspaceThreads: Map<string, number>;
	/** Terminal sessions this connection streams, keyed to their detach (#613). */
	terminalAttachments: Map<string, () => void>;
	/** Threads subscribed as a read-only observer: never the tool session (#759). */
	observedThreads: Set<string>;
	/**
	 * Threads whose tool-session takeover waits for the current session's
	 * in-flight client tool call to settle (#759).
	 */
	deferredThreads: Set<string>;
}

export interface WebSocketConfig {
	open(ws: ServerWebSocket<unknown>): void;
	message(ws: ServerWebSocket<unknown>, message: string | Buffer): void;
	close(ws: ServerWebSocket<unknown>): void;
}

export interface ConnectionRegistry {
	/** Find client tools registered by connections subscribed to a thread */
	getClientToolsForThread(threadId: string): Map<
		string,
		{
			type: "function";
			function: {
				name: string;
				description: string;
				parameters: Record<string, unknown>;
			};
		}
	>;
	/**
	 * Get the connectionId of the connection that has a specific tool for a
	 * thread. `workspace` (a relayed call's `name` / `name@host` ref, #421)
	 * attaches a matching local workspace connection on demand when the
	 * thread's binding row has not synced here yet. `target` (#547) restricts
	 * the match to the connection holding that satellite ref.
	 */
	getConnectionForTool(
		threadId: string,
		toolName: string,
		workspace?: string,
		target?: string,
	): string | undefined;
	/** Get systemPromptAddition for a thread from the first subscribed connection that has one */
	getSystemPromptAdditionForThread(threadId: string): string | undefined;
	/** Get the session-frozen prompt for a thread from the first subscribed connection that has one */
	getFrozenSessionPromptForThread(threadId: string): string | undefined;
	/**
	 * The prompt `getFrozenSessionPromptForThread` returns, with the connection that
	 * declared it (#1085 R-ET78): its satellite and directory label the prompt.
	 */
	getFrozenSessionPromptSourceForThread?(
		threadId: string,
	): { prompt: string; connectionId: string } | undefined;
}

export interface WebSocketHandlerConfig {
	eventBus: TypedEventEmitter;
	db?: Database;
	siteId?: string;
	defaultUserId?: string;
	hostOrigin?: string;
	/** Structured logger for non-blocking telemetry failures. */
	logger?: Pick<Logger, "warn">;
	/**
	 * When provided, `tool:result` reception closes the matching `tool.dispatch`
	 * span and `tool:cancel` paths close it with ERROR. When absent, the
	 * watchdog closes dispatch spans with `watchdog_timeout` instead.
	 */
	handleMessageTracker?: HandleMessageTracker;
	/**
	 * Per-connection cap on in-flight client tool calls from auxiliary (child)
	 * threads (#315). Calls over the cap wait in a FIFO queue on this session
	 * host; the parent thread's own calls bypass it. Defaults to
	 * {@link DEFAULT_MAX_INFLIGHT_CLIENT_TOOLS_PER_SESSION}.
	 */
	maxInflightClientToolsPerSession?: number;
	/** Daemon-owned terminal tabs (#613); absent → `terminal:*` frames answer `unavailable`. */
	terminalSessions?: TerminalSessionManager | null;
}

export function createWebSocketHandler(config: WebSocketHandlerConfig): WebSocketConfig & {
	cleanup: () => void;
	reapStaleSessions: () => number;
	reconcileWorkspaceSessions: () => void;
	sweepUnresponsiveConnections: (staleMs: number, nowMs?: number) => number;
	registry: ConnectionRegistry;
	emitToolCancel: EmitToolCancel;
	hasThreadSubscribers: (threadId?: string) => boolean;
} {
	const { eventBus, db, siteId, defaultUserId, logger, handleMessageTracker } = config;
	const terminalSessions = config.terminalSessions ?? null;
	const hostOrigin = config.hostOrigin ?? "localhost:3000";
	const maxInflight =
		config.maxInflightClientToolsPerSession ?? DEFAULT_MAX_INFLIGHT_CLIENT_TOOLS_PER_SESSION;

	const clients = new Map<ServerWebSocket<unknown>, ClientConnection>();
	/** Entries whose `tool:call` frame this handler actually sent over WS. */
	const dispatchedEntryIds = new Set<string>();
	/**
	 * Entries held in a connection's admission queue (#315), keyed to the trace
	 * carrier captured at creation so the eventual `tool:call` stays on the
	 * originating trace. Presence of a key means "queued, never sent".
	 */
	const queuedTraceCarriers = new Map<string, Record<string, string> | null | undefined>();
	/**
	 * In-flight aux invokes (#352, #694), keyed parent thread -> child thread.
	 * A client that subscribes mid-run never saw the live `aux:started`: a
	 * foreground invoke's tool_call row does not persist until the errand
	 * returns, and a background invoke's placeholder carries no agent name or
	 * child-thread card state. Subscribe replays these frames for both modes.
	 */
	const activeAux = new Map<string, Map<string, EventMap["aux:started"]>>();
	/**
	 * Latest non-idle `thread:status` frame per thread (#694). Status is pushed
	 * only on change, so a client attaching or reconnecting mid-turn would show
	 * an idle thread; subscribe seeds this frame, or an idle frame when the
	 * thread has no live turn, which clears a spinner a reconnecting client
	 * kept from before a turn ended while it was disconnected.
	 */
	const liveThreadStatus = new Map<string, Record<string, unknown>>();
	/** Numbered messages being stored: received, but not queued yet (#986). */
	const storingMessages = new Set<string>();

	function broadcastToThread(threadId: string, payload: unknown): void {
		const message = JSON.stringify(payload);
		for (const [ws, conn] of clients) {
			if (conn.subscriptions.has(threadId) && ws.readyState === 1) ws.send(message);
		}
	}

	function broadcastAll(payload: unknown): void {
		const message = JSON.stringify(payload);
		for (const [ws] of clients) {
			if (ws.readyState === 1) ws.send(message);
		}
	}

	/**
	 * Re-deliver pending client tool calls that match the connection's tools.
	 * Skips entries already claimed by this connection to prevent redundant
	 * re-sends. Child-thread calls that were never sent respect the per-session
	 * cap (#315): over the cap they bind to this connection and stay queued.
	 * `handled` collects the entries this pass took, so a later scan in the
	 * same pass never sends one twice.
	 */
	function redeliverPendingToolCalls(
		conn: ClientConnection,
		threadId: string,
		handled: Set<string> = new Set(),
	): void {
		if (!db || !siteId) return;
		// An observer or a deferred takeover (#759) runs no calls for the thread.
		if (!servesThreadTools(conn, threadId)) return;

		for (const entry of getPendingClientToolCalls(db, threadId)) {
			redeliverEntry(conn, entry, handled);
		}
		drainQueueForConnection(conn);
	}

	/**
	 * Re-deliver pending calls on threads `conn` is not subscribed to whose
	 * `target` names `conn`'s satellite ref (#804). A targeted call reaches its
	 * satellite whatever thread that session serves (#673), so a reconnect must
	 * find it by ref as well as by thread.
	 */
	function redeliverTargetedToolCalls(
		conn: ClientConnection,
		handled: Set<string> = new Set(),
	): void {
		if (!db || !siteId || conn.clientTools.size === 0) return;
		// Waiting on a busy session with the same ref (#759); the takeover's
		// promotion runs this scan again.
		if (conn.deferredThreads.size > 0) return;
		// A connection that only observes its threads runs no calls.
		if (
			conn.subscriptions.size > 0 &&
			![...conn.subscriptions].some((t) => servesThreadTools(conn, t))
		) {
			return;
		}
		const ref = satelliteRefOf(conn);
		for (const threadId of listThreadsWithPendingClientToolCalls(db)) {
			// A subscribed thread belongs to the thread scan, and an observed or
			// deferred one (or parent) runs nothing here.
			if (conn.subscriptions.has(threadId)) continue;
			if (
				subscriptionCandidates(threadId).some(
					(t) => conn.subscriptions.has(t) && !servesThreadTools(conn, t),
				)
			) {
				continue;
			}
			for (const entry of getPendingClientToolCalls(db, threadId)) {
				const payload = parseCallPayload(entry);
				if (!payload || callTargetRef(payload.tool_name, payload.arguments) !== ref) continue;
				// A live session holding the same ref already owns this call.
				const holder = findConnectionById(entry.claimed_by);
				if (
					holder &&
					holder !== conn &&
					holder.ws.readyState === 1 &&
					connectionServesCall(holder, payload.tool_name, payload.arguments)
				) {
					continue;
				}
				redeliverEntry(conn, entry, handled);
			}
		}
		drainQueueForConnection(conn);
	}

	function parseCallPayload(
		entry: ReturnType<typeof getPendingClientToolCalls>[number],
	): { call_id: string; tool_name: string; arguments?: Record<string, unknown> } | undefined {
		if (!entry.event_payload) return undefined;
		try {
			const payload = JSON.parse(entry.event_payload) as {
				call_id?: string;
				tool_name?: string;
				arguments?: Record<string, unknown>;
			};
			if (!payload.call_id || !payload.tool_name) return undefined;
			return {
				call_id: payload.call_id,
				tool_name: payload.tool_name,
				arguments: payload.arguments,
			};
		} catch {
			return undefined;
		}
	}

	/** Send (or, over the #315 cap, queue) one pending call to `conn`, at most once per pass. */
	function redeliverEntry(
		conn: ClientConnection,
		entry: ReturnType<typeof getPendingClientToolCalls>[number],
		handled: Set<string>,
	): void {
		if (!db || handled.has(entry.message_id)) return;
		// Skip entries already claimed by this connection
		if (entry.claimed_by === conn.connectionId) return;
		const payload = parseCallPayload(entry);
		// The tool must be one of the client's registered tools and (for a
		// `target`-qualified call, #547) this connection's satellite ref.
		if (!payload || !connectionServesCall(conn, payload.tool_name, payload.arguments)) return;
		handled.add(entry.message_id);
		if (
			entry.status === "pending" &&
			isChildThread(entry.thread_id) &&
			countProcessingClientToolCallsForConnection(db, conn.connectionId) >= maxInflight
		) {
			assignQueuedClientToolCallConnection(db, entry.message_id, conn.connectionId);
			if (!queuedTraceCarriers.has(entry.message_id)) {
				queuedTraceCarriers.set(entry.message_id, undefined);
			}
			return;
		}
		const traceContext = queuedTraceCarriers.get(entry.message_id);
		queuedTraceCarriers.delete(entry.message_id);
		dispatchCallToConnection(conn, {
			entryId: entry.message_id,
			threadId: entry.thread_id,
			callId: payload.call_id,
			toolName: payload.tool_name,
			arguments: payload.arguments ?? {},
			traceContext,
		});
	}

	const handleMessageCreated = (data: {
		message: unknown;
		thread_id: string;
		turn_messages?: NumberedMessage[];
	}): void => {
		let outboundMessage = data.message;
		if (db && typeof data.message === "object" && data.message !== null) {
			const message = data.message as Message;
			if (message.role === "assistant") {
				const cache = findLatestTurnCacheStateByThread(db, data.thread_id);
				if (cache && ((cache.tokens_cache_read ?? 0) > 0 || (cache.tokens_cache_write ?? 0) > 0)) {
					let metadata: Record<string, unknown> = {};
					try {
						const parsed = JSON.parse(message.metadata ?? "null");
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed;
					} catch {
						// Preserve delivery even when unrelated metadata is malformed.
					}
					outboundMessage = {
						...message,
						metadata: JSON.stringify({
							...metadata,
							cache_usage: {
								read: cache.tokens_cache_read ?? 0,
								write: cache.tokens_cache_write ?? 0,
							},
						}),
					};
				}
			}
		}
		// An alert names the turn that wrote it, as stream chunks do (#1002).
		if (data.turn_messages && typeof outboundMessage === "object" && outboundMessage !== null)
			outboundMessage = { ...outboundMessage, turn_messages: data.turn_messages };
		broadcastToThread(data.thread_id, { type: "message:created", data: outboundMessage });
	};

	const handleFileChanged = (data: {
		path: string;
		operation: "created" | "modified" | "deleted";
	}): void => {
		broadcastAll({ type: "file:updated", data: { path: data.path, operation: data.operation } });
	};

	const handleChangelogWritten = (entry: {
		hlc: string;
		tableName: string;
		siteId: string;
	}): void => {
		if (entry.tableName === "mcp_auth_challenges") {
			broadcastAll({ type: "mcp_challenges:updated", data: {} });
		}
		// A binding write or thread (un)delete may change which threads a
		// workspace connection serves. Coalesce a burst into one pass.
		if (entry.tableName === "cluster_config" || entry.tableName === "threads") {
			scheduleWorkspaceReconcile();
		}
	};

	const handleAlertCreated = (data: { message: unknown; thread_id: string }): void => {
		broadcastToThread(data.thread_id, { type: "alert", data: data.message });
	};

	const handleContextDebug = (data: {
		thread_id: string;
		turn_id: string;
		debug: unknown;
	}): void => {
		broadcastToThread(data.thread_id, {
			type: "context:debug",
			data: { turn_id: data.turn_id, debug: data.debug, thread_id: data.thread_id },
		});
	};

	/**
	 * Push the in-flight background-tool count (#76) to a thread's subscribers.
	 *
	 * The count arrives already recomputed from `messages` by the emitter, so a
	 * client that missed a frame resyncs to truth on the next event instead of
	 * drifting the way increment/decrement bookkeeping would.
	 */
	const handleBackgroundCount = (data: { thread_id: string; count: number }): void => {
		broadcastToThread(data.thread_id, {
			type: "background:count",
			thread_id: data.thread_id,
			count: data.count,
		});
	};

	/** Forward live MCP `notifications/progress` updates (#521) to thread subscribers. */
	const handleMcpProgress = (data: EventMap["mcp:progress"]): void => {
		broadcastToThread(data.thread_id, { type: "mcp:progress", ...data });
	};

	const handleToolOutput = (data: EventMap["tool:output"]): void => {
		const frame = JSON.stringify({ type: "tool:output", ...data });
		for (const [ws, conn] of clients) {
			if (!conn.subscriptions.has(data.thread_id) || ws.readyState !== 1) continue;
			try {
				if (ws.getBufferedAmount() < SHELL_OUTPUT_WS_BUFFER_LIMIT) ws.send(frame);
			} catch {
				// No retry queue; the final result still uses the ordinary message path.
			}
		}
	};

	function acceptClientToolOutput(
		conn: ClientConnection,
		{ type: _, entry_id: named, ...data }: z.infer<typeof toolOutputSchema>,
	): void {
		if (!db) return;
		const now = performance.now();
		if (now < (conn.nextToolOutputAt ?? 0)) return;
		conn.nextToolOutputAt = now + SHELL_OUTPUT_INTERVAL_MS / 2;
		const key = JSON.stringify([data.thread_id, data.call_id]);
		// An older client names no row: take its newest call with this ID.
		const entryId = [...(conn.shellPreviewEntries ?? [])]
			.filter(([id, call]) => call === key && (named === undefined || id === named))
			.at(-1)?.[0];
		if (!entryId || !dispatchedEntryIds.has(entryId)) return;
		// Cancellation can retire the row before its event reaches this handler.
		const entry = findClientToolCallEntry(db, entryId);
		if (
			entry?.status !== "processing" ||
			entry.claimed_by !== conn.connectionId ||
			entry.relay_owned
		)
			return;
		const chunk = plainShellOutput(data.chunk);
		if (chunk) eventBus.emit("tool:output", { ...data, chunk });
	}

	const handleToolStarted = (data: EventMap["tool:started"]): void => {
		broadcastToThread(data.thread_id, { type: "tool:started", ...data });
	};

	/** Forward a thread title change (#540) to the thread's subscribers, flat-framed. */
	const handleThreadUpdated = (data: EventMap["thread:updated"]): void => {
		broadcastToThread(data.thread_id, {
			type: "thread:updated",
			thread_id: data.thread_id,
			title: data.title,
		});
	};

	/** Tell every client a pending MCP elicitation (#525) appeared or settled. */
	const handleMcpElicitation = (data: EventMap["mcp:elicitation"]): void => {
		broadcastAll({ type: "mcp_elicitations:updated", data });
	};

	/**
	 * Whether a live client can answer an MCP elicitation (#525): an open
	 * connection subscribed to `threadId`, or any open connection when the
	 * request carries no thread.
	 */
	const hasThreadSubscribers = (threadId?: string): boolean => {
		for (const [ws, conn] of clients) {
			if (ws.readyState !== 1) continue;
			if (threadId === undefined || conn.subscriptions.has(threadId)) return true;
		}
		return false;
	};

	/**
	 * Push classified refusals and refusal-fallback outcomes (#391) to the
	 * thread's subscribers so the Web UI can surface a substitution notice the
	 * moment it happens instead of on the next provenance poll.
	 */
	const handleLlmRefusal = (data: EventMap["llm:refusal"]): void => {
		broadcastToThread(data.thread_id, { type: "llm:refusal", data });
	};
	const handleLlmFallback = (data: EventMap["llm:fallback"]): void => {
		broadcastToThread(data.thread_id, { type: "llm:fallback", data });
	};
	// #387: a usage-limit park and its clearing, so clients show the waiting state.
	const handleRateLimitParked = (data: EventMap["llm:rate_limit_parked"]): void => {
		broadcastToThread(data.thread_id, { type: "llm:rate_limit_parked", data });
	};
	const handleMessagesCancelled = (data: EventMap["messages:cancelled"]): void => {
		broadcastToThread(data.thread_id, { type: "messages:cancelled", ...data });
	};
	const handleTurnStarted = (data: EventMap["turn:started"]): void => {
		broadcastToThread(data.thread_id, { type: "turn:started", ...data });
	};
	const handleTurnEnded = (data: EventMap["turn:ended"]): void => {
		broadcastToThread(data.thread_id, { type: "turn:ended", ...data });
	};

	/** Fields that let the sender match an error to its message (#986). */
	function refusedMessage(frame: unknown): Record<string, unknown> {
		const sent = numberedSendSchema.safeParse(frame);
		if (!sent.success) return {};
		const { thread_id, client_id, client_seq } = sent.data;
		return { thread_id, messages: [{ client_id, client_seq }] };
	}

	/** Tell a client that (re)subscribed what became of the message it waits for (#993, #986). */
	function replayAwaited(
		conn: ClientConnection,
		db: Database,
		threadId: string,
		awaiting: NumberedMessage,
	): void {
		const reply = (type: string, fields: object = {}) =>
			sendFrame(conn, { type, thread_id: threadId, messages: [awaiting], ...fields });
		if (isMessageCancelled(db, threadId, awaiting)) {
			reply("messages:cancelled");
			return;
		}
		if (!reportsTurns(db)) return;
		const state = findTurnState(db, threadId, awaiting);
		if (state === "running") reply("turn:started");
		else if (typeof state === "object") reply("turn:ended", state);
		else if (
			state === "unknown" &&
			!storingMessages.has(JSON.stringify([awaiting.client_id, awaiting.client_seq]))
		) {
			reply("turn:ended", {
				outcome: "failed",
				error:
					"The daemon has no record of this message. It may have been lost with the connection.",
			});
		}
	}

	const handleRateLimitParkCleared = (data: EventMap["llm:rate_limit_park_cleared"]): void => {
		broadcastToThread(data.thread_id, { type: "llm:rate_limit_park_cleared", data });
	};

	function handleSessionConfigure(
		conn: ClientConnection,
		msg: z.infer<typeof sessionConfigureSchema>,
	): void {
		conn.clientTools.clear();
		for (const tool of msg.tools) {
			conn.clientTools.set(tool.function.name, tool);
		}
		conn.satelliteName = msg.satellite?.name;
		conn.satelliteMeta = {
			...(msg.satellite?.cwd !== undefined ? { cwd: msg.satellite.cwd } : {}),
			...(msg.satellite?.os !== undefined ? { os: msg.satellite.os } : {}),
			...(msg.satellite?.shell !== undefined ? { shell: msg.satellite.shell } : {}),
			...(msg.satellite?.features?.length ? { features: msg.satellite.features } : {}),
		};

		conn.systemPromptAddition = msg.systemPromptAddition;

		if (msg.systemPromptAddition !== undefined) {
			for (const threadId of conn.subscriptions) {
				conn.threadSystemPromptAdditions.set(threadId, msg.systemPromptAddition);
			}
		} else {
			conn.threadSystemPromptAdditions.clear();
		}

		// Same replace-or-clear semantics for the session-frozen prompt: a
		// reconfigure that omits it clears it, so the loop sees the change and
		// drops warm reuse built over the old bytes.
		conn.frozenSessionPrompt = msg.frozenSessionPrompt;
		conn.threadFrozenSessionPrompts.clear();
		if (msg.frozenSessionPrompt !== undefined) {
			for (const threadId of conn.subscriptions) {
				conn.threadFrozenSessionPrompts.set(threadId, msg.frozenSessionPrompt);
			}
		}

		// Update tool-bearing client-session affinity rows for all subscribed
		// threads. A plain web UI subscribes to receive message/status events but
		// registers no client tools, so it must not pin inference to its host; a
		// boundless attach subscribes first, then configures tools, and becomes the
		// affinity target here.
		for (const threadId of conn.subscriptions) {
			if (conn.clientTools.size > 0) {
				claimToolSession(conn, threadId);
			} else {
				conn.deferredThreads.delete(threadId);
				clearClientSession(conn, threadId);
			}
		}

		const handled = new Set<string>();
		for (const threadId of conn.subscriptions) {
			redeliverPendingToolCalls(conn, threadId, handled);
		}
		redeliverTargetedToolCalls(conn, handled);
		promoteDeferredTakeovers();

		if (conn.workspaceName !== undefined) {
			advertiseWorkspace(conn);
			reconcileWorkspaceSessions();
		}
	}

	function handleThreadSubscribe(
		conn: ClientConnection,
		msg: z.infer<typeof threadSubscribeSchema>,
	): void {
		conn.subscriptions.add(msg.thread_id);
		if (msg.observe === true) conn.observedThreads.add(msg.thread_id);
		else conn.observedThreads.delete(msg.thread_id);

		// Record client-session affinity only for tool-bearing clients. A web UI
		// subscription is just a viewport; pinning inference to that host would
		// mask the actual boundless session on another spoke.
		if (conn.clientTools.size > 0) {
			claimToolSession(conn, msg.thread_id);
		}

		if (conn.systemPromptAddition !== undefined) {
			conn.threadSystemPromptAdditions.set(msg.thread_id, conn.systemPromptAddition);
		}
		if (conn.frozenSessionPrompt !== undefined) {
			conn.threadFrozenSessionPrompts.set(msg.thread_id, conn.frozenSessionPrompt);
		}

		// Re-deliver in case session:configure happened before thread:subscribe
		redeliverPendingToolCalls(conn, msg.thread_id);
		// An observer resubscribe can release the tool session to a waiting one.
		if (msg.observe === true) promoteDeferredTakeovers();

		// Replaying this server's in-memory trace lets a reload continue an active
		// graph. Terminal traces are evicted and reconstruct from tool messages.
		if (conn.ws.readyState === 1) {
			conn.ws.send(
				JSON.stringify(
					liveThreadStatus.get(msg.thread_id) ?? {
						type: "thread:status",
						thread_id: msg.thread_id,
						active: false,
						state: null,
						tokens: 0,
						model: null,
					},
				),
			);
			for (const event of activeYardExecutions.forThread(msg.thread_id)) {
				conn.ws.send(JSON.stringify({ type: "yard:execution", ...event }));
			}
			const auxRuns = [...(activeAux.get(msg.thread_id)?.values() ?? [])];
			for (const data of auxRuns) {
				conn.ws.send(JSON.stringify({ type: "aux:started", data }));
			}
			// The full active set, empty included (#1063): a client that missed
			// `aux:completed` (or reconnected to a restarted daemon) drops any
			// running card this snapshot does not name.
			conn.ws.send(JSON.stringify({ type: "aux:active", thread_id: msg.thread_id, runs: auxRuns }));
		}

		// Seed the background-tool count for the newly subscribed thread. Always send
		// zero too: after a disconnected interval, zero is what clears a stale cached
		// nonzero count on the reconnecting client.
		if (db) {
			const count = countBackgroundToolCallsByThread(db, msg.thread_id);
			if (conn.ws.readyState === 1) {
				conn.ws.send(JSON.stringify({ type: "background:count", thread_id: msg.thread_id, count }));
			}
			if (msg.awaiting) replayAwaited(conn, db, msg.thread_id, msg.awaiting);
		}
	}

	function handleThreadUnsubscribe(
		conn: ClientConnection,
		msg: z.infer<typeof threadUnsubscribeSchema>,
	): void {
		conn.subscriptions.delete(msg.thread_id);
		conn.observedThreads.delete(msg.thread_id);
		conn.deferredThreads.delete(msg.thread_id);

		// Drop client-session affinity for this (connection, thread) pair.
		clearClientSession(conn, msg.thread_id);

		conn.threadSystemPromptAdditions.delete(msg.thread_id);
		conn.threadFrozenSessionPrompts.delete(msg.thread_id);
		promoteDeferredTakeovers();
	}

	/**
	 * Whether `conn` serves client tools for `threadId` (#759): subscribed, not
	 * as an observer, and not waiting for a busy session to finish first.
	 */
	function servesThreadTools(conn: ClientConnection, threadId: string): boolean {
		return (
			conn.subscriptions.has(threadId) &&
			!conn.observedThreads.has(threadId) &&
			!conn.deferredThreads.has(threadId)
		);
	}

	/** The first serving connection's frozen prompt for `threadId`, with that connection (#1085 R-ET78). */
	function frozenSessionPromptSource(
		threadId: string,
	): { prompt: string; connectionId: string } | undefined {
		for (const [, conn] of clients) {
			if (!servesThreadTools(conn, threadId)) continue;
			const frozen = conn.threadFrozenSessionPrompts.get(threadId);
			if (frozen !== undefined) return { prompt: frozen, connectionId: conn.connectionId };
		}
		return undefined;
	}

	/**
	 * True while another tool-bearing session with `conn`'s satellite ref holds
	 * `threadId` and has a client tool call in flight (#759). Taking the thread
	 * now would re-deliver that call to `conn` while the holder is still running
	 * it, so the holder's result lands as `unknown_call_id`.
	 */
	function toolSessionBusy(conn: ClientConnection, threadId: string): boolean {
		if (!db) return false;
		const ref = satelliteRefOf(conn);
		for (const other of clients.values()) {
			if (other === conn || other.clientTools.size === 0) continue;
			if (!servesThreadTools(other, threadId) || satelliteRefOf(other) !== ref) continue;
			if (hasInFlightClientToolCallsForConnection(db, other.connectionId)) return true;
		}
		return false;
	}

	/**
	 * Make tool-bearing `conn` the tool session for `threadId` (#189, #759). An
	 * observer subscription never claims it. While the current session has a
	 * call in flight the claim waits, and `promoteDeferredTakeovers` completes it
	 * once that session's calls settle or it leaves.
	 */
	function claimToolSession(conn: ClientConnection, threadId: string): void {
		if (conn.observedThreads.has(threadId)) {
			conn.deferredThreads.delete(threadId);
			clearClientSession(conn, threadId);
			return;
		}
		if (toolSessionBusy(conn, threadId)) {
			conn.deferredThreads.add(threadId);
			clearClientSession(conn, threadId);
			return;
		}
		conn.deferredThreads.delete(threadId);
		evictOtherToolBearingSessions(conn, threadId);
		recordClientSession(conn, threadId);
	}

	/** Complete every deferred takeover whose holder went idle or left (#759). */
	function promoteDeferredTakeovers(): void {
		for (const conn of [...clients.values()]) {
			for (const threadId of [...conn.deferredThreads]) {
				if (!conn.subscriptions.has(threadId) || conn.clientTools.size === 0) {
					conn.deferredThreads.delete(threadId);
					continue;
				}
				if (toolSessionBusy(conn, threadId)) continue;
				claimToolSession(conn, threadId);
				redeliverPendingToolCalls(conn, threadId);
				redeliverTargetedToolCalls(conn);
			}
		}
	}

	/**
	 * Enforce one tool-bearing session per satellite ref per thread (#189,
	 * narrowed by #547).
	 *
	 * Several satellites (`name@host`) serve one thread side by side; a client
	 * tool call names its satellite in `target` and reaches only that session.
	 * Two connections claiming the SAME ref on one thread would make that
	 * routing indeterminate, so the most recent one wins: every *other*
	 * tool-bearing connection on `threadId` with `keep`'s ref loses its
	 * subscription to the thread, its affinity row, and its per-thread prompt
	 * additions, and receives `session:evicted`. Connections with a different
	 * ref are untouched.
	 *
	 * A session with a client tool call in flight is not evicted:
	 * `claimToolSession` defers the takeover until its calls settle (#759), so
	 * no running call is re-delivered out from under it. An observer
	 * subscription is never evicted and never evicts.
	 */
	function evictOtherToolBearingSessions(keep: ClientConnection, threadId: string): void {
		const ref = satelliteRefOf(keep);
		for (const other of clients.values()) {
			if (other === keep) continue;
			if (!other.subscriptions.has(threadId) || other.observedThreads.has(threadId)) continue;
			if (other.clientTools.size === 0) continue;
			if (satelliteRefOf(other) !== ref) continue;

			const reason = "superseded_by_new_tool_session";
			logger?.warn("client tool session evicted", {
				threadId,
				satelliteRef: ref,
				evictingConnectionId: keep.connectionId,
				evictedConnectionId: other.connectionId,
				reason,
			});
			other.subscriptions.delete(threadId);
			other.deferredThreads.delete(threadId);
			other.threadSystemPromptAdditions.delete(threadId);
			other.threadFrozenSessionPrompts.delete(threadId);
			clearClientSession(other, threadId);
			reapConnectionCalls(other, "session_evicted", {
				sessionThreadId: threadId,
				notifyOwner: true,
			});
			sendFrame(other, { type: "session:evicted", thread_id: threadId, reason });
			drainQueueForConnection(other);
		}
	}

	let workspaceReconcileQueued = false;
	function scheduleWorkspaceReconcile(): void {
		if (workspaceReconcileQueued) return;
		workspaceReconcileQueued = true;
		queueMicrotask(() => {
			workspaceReconcileQueued = false;
			reconcileWorkspaceSessions();
		});
	}

	/**
	 * True when a tool-bearing connection other than `self` holds `self`'s
	 * satellite ref on `threadId` (#547: other refs coexist).
	 */
	function hasOtherToolBearingSubscriber(self: ClientConnection, threadId: string): boolean {
		const ref = satelliteRefOf(self);
		for (const other of clients.values()) {
			if (other === self) continue;
			if (
				other.clientTools.size > 0 &&
				other.subscriptions.has(threadId) &&
				!other.observedThreads.has(threadId) &&
				satelliteRefOf(other) === ref
			) {
				return true;
			}
		}
		return false;
	}

	/** This daemon's `host_name`, the `host` half of every local satellite ref. */
	function localHostName(): string {
		if (db && siteId) {
			try {
				const name = findHostSiteIdAndNameById(db, siteId)?.host_name;
				if (name) return name;
			} catch {
				// Fall through to the site id.
			}
		}
		return siteId ?? "localhost";
	}

	/**
	 * The connection's `name@host` satellite ref (#547): its workspace name for
	 * a headless worker, else the name its `session:configure` declared, else
	 * `boundless` for a client that predates satellite identity.
	 */
	function satelliteRefOf(conn: ClientConnection): string {
		return `${conn.workspaceName ?? conn.satelliteName ?? "boundless"}@${localHostName()}`;
	}

	/** The shell kind a connection runs `boundless_shell` with, for the satellite roster. */
	function satelliteMetaOf(conn: ClientConnection): SatelliteMeta {
		// A pre-#806 client registers a per-platform shell tool and may send that
		// tool name as `satellite.shell`; both normalize to the shell kind.
		const shell =
			normalizeShellKind(conn.satelliteMeta.shell) ??
			[...conn.clientTools.keys()].map(normalizeShellKind).find((k) => k !== undefined);
		const { shell: _raw, ...rest } = conn.satelliteMeta;
		return { ...rest, ...(shell ? { shell } : {}) };
	}

	/**
	 * Whether `conn` may run this call (#547). A `boundless_*` call naming a
	 * valid satellite `target` runs only on the connection holding that ref;
	 * any other client tool (or a pre-#547 call with no target) runs on any
	 * connection registering the tool.
	 */
	function connectionServesCall(
		conn: ClientConnection,
		toolName: string,
		args: Record<string, unknown> | undefined,
	): boolean {
		// A pre-#806 client registers a retired shell name; it still serves
		// `boundless_shell` (and `boundless_shell_info`, answered from its meta).
		if (registeredShellToolFor(toolName, conn.clientTools) === undefined) return false;
		const ref = callTargetRef(toolName, args);
		return ref === undefined || satelliteRefOf(conn) === ref;
	}

	function callTargetRef(
		toolName: string,
		args: Record<string, unknown> | undefined,
	): string | undefined {
		if (!isSatelliteToolName(toolName)) return undefined;
		const resolved = resolveClientToolTarget(toolName, args);
		return resolved.ok ? resolved.ref : undefined;
	}

	/**
	 * The local connection holding a targeted call's satellite, whatever thread
	 * it is subscribed to (#673): `target` names a satellite, not a thread
	 * binding. `preferredConnectionId` (the connection the call was bound to)
	 * wins when it holds the ref; otherwise the first open connection does.
	 * Undefined for an untargeted call.
	 */
	function crossThreadSatelliteConnection(
		toolName: string,
		args: Record<string, unknown> | undefined,
		preferredConnectionId?: string | null,
	): ClientConnection | undefined {
		if (callTargetRef(toolName, args) === undefined) return undefined;
		const preferred = findConnectionById(preferredConnectionId);
		if (preferred && connectionServesCall(preferred, toolName, args)) return preferred;
		let fallback: ClientConnection | undefined;
		for (const conn of clients.values()) {
			if (!connectionServesCall(conn, toolName, args)) continue;
			if (conn.ws.readyState === 1) return conn;
			fallback ??= conn;
		}
		return fallback;
	}

	/**
	 * The local connection holding satellite `ref` that registers `toolName`,
	 * whatever thread it is subscribed to; an open socket wins over a closing one.
	 */
	function satelliteConnectionForRef(toolName: string, ref: string): ClientConnection | undefined {
		let fallback: ClientConnection | undefined;
		for (const conn of clients.values()) {
			if (registeredShellToolFor(toolName, conn.clientTools) === undefined) continue;
			if (satelliteRefOf(conn) !== ref) continue;
			if (conn.ws.readyState === 1) return conn;
			fallback ??= conn;
		}
		return fallback;
	}

	function sendFrame(conn: ClientConnection, payload: unknown): void {
		if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(payload));
	}

	/**
	 * Publish this workspace connection's tools + host as a synced advertisement
	 * (#342), or withdraw it while the connection registers no tools. Any loop
	 * host reads it to give a workspace-bound thread its `boundless_*` tools and
	 * relay target on the first turn, before this host has attached the thread
	 * and synced back a per-thread `client_sessions` row.
	 */
	function advertiseWorkspace(conn: ClientConnection): void {
		if (!db || !siteId || conn.workspaceName === undefined) return;
		try {
			const clientTools = serializeClientTools(conn);
			if (clientTools === null) {
				withdrawWorkspaceSession(db, siteId, conn.connectionId);
				return;
			}
			advertiseWorkspaceSession(db, {
				siteId,
				connectionId: conn.connectionId,
				name: conn.workspaceName,
				hostName: findHostSiteIdAndNameById(db, siteId)?.host_name ?? "",
				clientTools,
				meta: satelliteMetaOf(conn),
				...(defaultUserId ? { userId: defaultUserId } : {}),
			});
		} catch (error) {
			logger?.warn("workspace session advertisement failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Attach every registered workspace connection (#342) to the threads bound
	 * to its name, and detach it from threads whose binding went away (unbound,
	 * rebound elsewhere, or the thread was deleted/archived).
	 *
	 * Attaching is a server-side subscribe: it writes the same tool-bearing
	 * `client_sessions` row a boundless TUI attach writes, so local dispatch,
	 * cross-host discovery (`listRemoteClientToolsForThreads`), relay routing
	 * (`resolveClientSessionHost`, invariant #21), the #315 admission cap, and the
	 * close-time reap all apply unchanged. An interactive tool-bearing session on
	 * the thread takes precedence in either attach order: a terminal attaching
	 * after the workspace evicts it through `evictOtherToolBearingSessions` (a
	 * `session:evicted` frame, not an unbind, so the worker keeps the worktree),
	 * reconcile never attaches over a tool-bearing subscriber, and the workspace
	 * resumes the thread once that session leaves.
	 */
	function reconcileWorkspaceSessions(): void {
		if (!db || !siteId) return;
		const workspaces = [...clients.values()].filter(
			(c) => c.workspaceName !== undefined && c.clientTools.size > 0,
		);
		if (workspaces.length === 0) return;
		let bindings: ReturnType<typeof listLiveThreadWorkspaceBindings>;
		let hostName = "";
		try {
			bindings = listLiveThreadWorkspaceBindings(db);
			hostName = findHostSiteIdAndNameById(db, siteId)?.host_name ?? "";
		} catch (error) {
			logger?.warn("workspace binding reconcile failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const now = Date.now();
		for (const conn of workspaces) {
			const name = conn.workspaceName as string;
			const desired = new Set(
				bindings.filter((b) => workspaceRefMatches(b.ref, name, hostName)).map((b) => b.threadId),
			);
			for (const threadId of desired) {
				conn.pendingWorkspaceThreads.delete(threadId);
				if (conn.subscriptions.has(threadId)) continue;
				if (hasOtherToolBearingSubscriber(conn, threadId)) continue;
				attachWorkspaceThread(conn, threadId);
			}
			for (const threadId of [...conn.workspaceThreads]) {
				if (desired.has(threadId)) continue;
				// An on-demand attach (#421) outran its binding row; hold it while
				// the binding syncs instead of unbinding the worker mid-task.
				const attachedAt = conn.pendingWorkspaceThreads.get(threadId);
				if (attachedAt !== undefined && now - attachedAt < WORKSPACE_ON_DEMAND_GRACE_MS) continue;
				conn.pendingWorkspaceThreads.delete(threadId);
				conn.workspaceThreads.delete(threadId);
				if (conn.subscriptions.delete(threadId)) clearClientSession(conn, threadId);
				conn.threadSystemPromptAdditions.delete(threadId);
				conn.threadFrozenSessionPrompts.delete(threadId);
				sendFrame(conn, { type: "workspace:thread_unbound", thread_id: threadId });
			}
		}
	}

	/** Server-side subscribe of a workspace connection to a bound thread (#342). */
	function attachWorkspaceThread(conn: ClientConnection, threadId: string): void {
		conn.subscriptions.add(threadId);
		conn.workspaceThreads.add(threadId);
		recordClientSession(conn, threadId);
		if (conn.systemPromptAddition !== undefined) {
			conn.threadSystemPromptAdditions.set(threadId, conn.systemPromptAddition);
		}
		if (conn.frozenSessionPrompt !== undefined) {
			conn.threadFrozenSessionPrompts.set(threadId, conn.frozenSessionPrompt);
		}
		sendFrame(conn, { type: "workspace:thread_bound", thread_id: threadId });
		redeliverPendingToolCalls(conn, threadId);
	}

	/**
	 * Attach `threadId` to a live local workspace connection serving `rawRef`
	 * and registering `toolName`, for a relayed call that arrived before the
	 * thread's binding row synced here (#421). Returns the connection id, or
	 * undefined when no local workspace matches or an interactive tool-bearing
	 * session already holds the thread.
	 */
	function attachWorkspaceOnDemand(
		threadId: string,
		toolName: string,
		rawRef: string,
		target?: string,
	): string | undefined {
		if (!db || !siteId) return undefined;
		const ref = parseWorkspaceRef(rawRef);
		if (!ref) return undefined;
		let hostName = "";
		try {
			hostName = findHostSiteIdAndNameById(db, siteId)?.host_name ?? "";
		} catch {
			return undefined;
		}
		for (const conn of clients.values()) {
			if (conn.workspaceName === undefined) continue;
			if (registeredShellToolFor(toolName, conn.clientTools) === undefined) continue;
			if (!workspaceRefMatches(ref, conn.workspaceName, hostName)) continue;
			if (target !== undefined && satelliteRefOf(conn) !== target) continue;
			if (hasOtherToolBearingSubscriber(conn, threadId)) return undefined;
			if (!conn.subscriptions.has(threadId)) {
				conn.pendingWorkspaceThreads.set(threadId, Date.now());
				attachWorkspaceThread(conn, threadId);
			}
			return conn.connectionId;
		}
		return undefined;
	}

	/** Tool definitions synced with the session row, or null when none are registered. */
	function serializeClientTools(conn: ClientConnection): string | null {
		return conn.clientTools.size > 0 ? JSON.stringify([...conn.clientTools.values()]) : null;
	}

	/**
	 * Upsert a client_sessions row for (connection, thread) on this host.
	 * Idempotent across re-subscribes: a re-subscribe on the same connection
	 * re-undeletes/bumps the existing row rather than failing on the PK.
	 */
	function recordClientSession(conn: ClientConnection, threadId: string): void {
		if (!db || !siteId) return;
		const id = formatClientSessionId(conn.connectionId, threadId);
		const now = new Date().toISOString();
		const clientTools = serializeClientTools(conn);
		const satelliteRef = clientTools === null ? null : satelliteRefOf(conn);
		const meta = satelliteMetaOf(conn);
		const satelliteMeta =
			clientTools === null || Object.keys(meta).length === 0 ? null : JSON.stringify(meta);
		const existing = findClientSessionIdById(db, id);
		if (existing) {
			updateRow(
				db,
				"client_sessions",
				id,
				{
					site_id: siteId,
					client_tools: clientTools,
					satellite_ref: satelliteRef,
					satellite_meta: satelliteMeta,
					deleted: 0,
				},
				siteId,
			);
			return;
		}
		insertRow(
			db,
			"client_sessions",
			{
				id,
				connection_id: conn.connectionId,
				thread_id: threadId,
				site_id: siteId,
				client_tools: clientTools,
				satellite_ref: satelliteRef,
				satellite_meta: satelliteMeta,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
	}

	/** Soft-delete the client_sessions row for one (connection, thread) pair. */
	function clearClientSession(conn: ClientConnection, threadId: string): void {
		if (!db || !siteId) return;
		const id = formatClientSessionId(conn.connectionId, threadId);
		const existing = findLiveClientSessionIdById(db, id);
		if (existing) {
			softDelete(db, "client_sessions", id, siteId);
		}
	}

	/** Soft-delete all client_sessions rows held by a connection (on disconnect). */
	function clearAllClientSessions(conn: ClientConnection): void {
		if (!db || !siteId) return;
		const rows = listClientSessionIdsByConnectionId(db, conn.connectionId);
		for (const { id } of rows) {
			softDelete(db, "client_sessions", id, siteId);
		}
	}

	async function handleMessageSend(
		conn: ClientConnection,
		msg: z.infer<typeof messageSendSchema>,
	): Promise<void> {
		const storing = JSON.stringify([msg.client_id, msg.client_seq]);
		storingMessages.add(storing);
		try {
			await storeMessage(conn, msg);
		} finally {
			storingMessages.delete(storing);
		}
	}

	async function storeMessage(
		conn: ClientConnection,
		msg: z.infer<typeof messageSendSchema>,
	): Promise<void> {
		const refuse = (error: { code: string; message: string }): void => {
			conn.ws.send(JSON.stringify({ type: "error", ...error, ...refusedMessage(msg) }));
		};
		if (!db || !siteId || !defaultUserId) {
			refuse({
				code: "handler_not_configured",
				message: "Message handler not configured with required dependencies",
			});
			return;
		}

		try {
			// Resolve file_ids once, up front: an attachment-only send (empty text
			// with at least one resolvable file) is a valid message. Over-limit
			// attachment lists are rejected rather than silently trimmed, so the
			// sender never loses files without being told.
			const fileIds: string[] = (Array.isArray(msg.file_ids) ? msg.file_ids : []).filter(
				(id): id is string => typeof id === "string",
			);
			if (fileIds.length > MAX_FILE_IDS) {
				refuse({
					code: "too_many_attachments",
					message: `Maximum ${MAX_FILE_IDS} attachments per message (got ${fileIds.length})`,
				});
				return;
			}
			const attachmentBlocks = resolveFileAttachmentBlocks(db, fileIds);

			if (typeof msg.content !== "string") {
				if (msg.content.length === 0 && attachmentBlocks.length === 0) {
					refuse({ code: "invalid_content", message: "Content must not be empty" });
					return;
				}
			} else {
				if (!msg.content.trim() && attachmentBlocks.length === 0) {
					refuse({ code: "invalid_content", message: "Content must not be empty" });
					return;
				}

				// Validate content length
				if (msg.content.length > MAX_CONTENT_LENGTH) {
					refuse({
						code: "content_too_large",
						message: `Maximum content length is ${MAX_CONTENT_LENGTH / 1024}KB`,
					});
					return;
				}
			}

			// Verify thread exists
			const thread = findLiveThreadById(db, msg.thread_id);
			if (!thread) {
				refuse({ code: "thread_not_found", message: "Thread not found" });
				return;
			}

			// System threads act for the operator, who can already read every file.
			const mediaOwner = thread.user_id === SYSTEM_TASK_OWNER ? defaultUserId : thread.user_id;
			// Called once nothing can reject the message, so no copy is left behind.
			const blocksForReader = async () =>
				mediaOwner === defaultUserId
					? attachmentBlocks
					: resolveFileAttachmentBlocks(
							db,
							await shareAttachments(db, siteId, fileIds, mediaOwner, hostOrigin),
						);

			let persistedContent: string;
			if (typeof msg.content === "string") {
				// Text prompt: file_ids follow the text in order. Image files ride
				// as file_ref image blocks (forcing a ContentBlock[] row); other
				// files stay formatted text attachment lines.
				const blocks: Array<Record<string, unknown>> = [];
				if (msg.content.trim()) blocks.push({ type: "text", text: msg.content });
				blocks.push(...(await blocksForReader()));
				persistedContent = serializePromptBlocks(blocks);
			} else {
				// Block prompt (image/document attachments). Rewrite any inline
				// base64 image/document source to a file_ref by writing the bytes
				// to the files table via storeFile — keeps messages.content light
				// and lets the blob sync + dedupe through the files table. The
				// readback seam (parseContentBlocks in agent-loop-utils) resolves
				// file_ref back to bytes at driver time via createFileRefResolver.
				const blocks: Array<Record<string, unknown>> = [];
				for (const block of msg.content) {
					if (
						(block.type === "image" || block.type === "document") &&
						block.source.type === "base64" &&
						block.source.data
					) {
						const bytes = Buffer.from(block.source.data, "base64");
						const mimeType =
							normalizeMediaType(block.source.media_type) || "application/octet-stream";
						const isVideo = isVideoMediaType(mimeType);
						if (isVideo && !isSupportedVideoMediaType(mimeType)) {
							refuse({
								code: "unsupported_media_type",
								message: `Unsupported video type ${mimeType} (supported: MP4, WebM, QuickTime, Ogg)`,
							});
							return;
						}
						const maxBytes = isVideo ? MAX_VIDEO_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES;
						if (bytes.byteLength > maxBytes) {
							refuse({
								code: "content_too_large",
								message: `Maximum ${isVideo ? "video " : ""}attachment size is ${maxBytes / (1024 * 1024)}MB`,
							});
							return;
						}
						const subtype = mimeType.split("/")[1]?.replace(/[^a-zA-Z0-9]/g, "") || "bin";
						const fileId = await storeFile(db, siteId, {
							name: `prompt-attachment.${subtype}`,
							mimeType,
							data: bytes.buffer.slice(
								bytes.byteOffset,
								bytes.byteOffset + bytes.byteLength,
							) as ArrayBuffer,
							createdBy: mediaOwner,
							hostOrigin,
						});
						if (isVideo && block.type === "image") {
							// The LLM image block only admits the four image media types;
							// a video sent as an image block persists as a document block
							// (the gallery renders either by media type).
							const label = block.description || `video attachment (${mimeType})`;
							blocks.push({
								type: "document",
								source: { type: "file_ref", media_type: mimeType, file_id: fileId },
								text_representation: `[Video attachment: ${label}]`,
								title: label,
							});
							continue;
						}
						blocks.push({
							...block,
							source: { type: "file_ref", media_type: mimeType, file_id: fileId },
						});
					} else {
						blocks.push(block as Record<string, unknown>);
					}
				}
				// file_ids follow the prompt blocks in order: image files as
				// file_ref image blocks, other files as text attachment lines.
				blocks.push(...(await blocksForReader()));
				persistedContent = serializePromptBlocks(blocks);
			}

			// Persist the message
			const messageId = randomUUID();
			const now = new Date().toISOString();

			// Stamp the sender's metadata bag once at insert — never mutated, so
			// Stage-5 annotation stays byte-stable. Three fields ride here today:
			//   - tz_offset: the client's UTC offset (minutes) when supplied, so
			//     the timestamp prefix renders in the sender's local wall-clock.
			//   - user_id / user_name: the sending user's identity, so the
			//     <user-message> envelope can attribute the message (useful in
			//     multi-user threads). The display name is frozen at send time.
			//     The main→aux seed reuses this field for the main agent's
			//     configured name (#339), frozen the same way.
			//   - sender_role: the #201 sender-envelope role axis. A web-UI message
			//     is always an operator message, so it stamps role="user" — the
			//     explicit form of the envelope's implicit default. Main→aux and
			//     notify/introspect (role="main") stamp this field at their own
			//     intake sites as #201 lands; the renderer reads one field for all.
			const senderName = defaultUserId
				? findUserDisplayNameById(db, defaultUserId)?.display_name
				: undefined;
			const metadataBag: Record<string, unknown> = {};
			if (typeof msg.tz_offset === "number") metadataBag.tz_offset = msg.tz_offset;
			if (defaultUserId) metadataBag.user_id = defaultUserId;
			if (senderName) metadataBag.user_name = senderName;
			const messageMetadata =
				Object.keys(metadataBag).length > 0 ? JSON.stringify(metadataBag) : null;

			insertMessageRow(
				db,
				{
					id: messageId,
					thread_id: msg.thread_id,
					role: "user",
					content: persistedContent,
					model_id: null,
					tool_name: null,
					created_at: now,
					modified_at: now,
					host_origin: hostOrigin,
					deleted: 0,
					exit_code: null,
					metadata: messageMetadata,
				},
				siteId,
			);

			// Update thread model_hint if model_id is provided
			if (msg.model_id) {
				updateRow(
					db,
					"threads",
					msg.thread_id,
					{
						model_hint: msg.model_id,
						modified_at: now,
					},
					siteId,
				);
			}

			// Retrieve the persisted message
			const message = findMessageById(db, messageId) as Message;

			// Emit message:created event to trigger agent loop
			eventBus.emit("message:created", {
				message,
				thread_id: msg.thread_id,
				trace_context: msg.trace_context,
				order:
					msg.client_id !== undefined && msg.client_seq !== undefined
						? { client_id: msg.client_id, client_seq: msg.client_seq }
						: "unnumbered",
			});
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			refuse({ code: "message_send_failed", message: errorMsg });
		}
	}

	// Silently stage a `developer`-role context message WITHOUT firing a turn.
	// This is the spec-correct `ui/update-model-context` path: the row sits in
	// the thread and is merged into the NEXT user turn by context assembly
	// (invariant #9, wrapped in <system-context>). No `message:created` emit, so
	// no inference is triggered now — the staged context is seen on the next
	// interaction, and an orphan stage with no following user turn is naturally
	// dropped, which is exactly the intended "stage for next time" semantics.
	function handleContextStage(
		conn: ClientConnection,
		msg: z.infer<typeof contextStageSchema>,
	): void {
		if (!db || !siteId) {
			conn.ws.send(
				JSON.stringify({
					type: "error",
					code: "handler_not_configured",
					message: "Context stage handler not configured with required dependencies",
				}),
			);
			return;
		}

		try {
			// Developer context is text-only — flatten any block form to its text
			// blocks (update-model-context carries no attachments).
			const text =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.map((b) => (b.type === "text" ? b.text : ""))
							.filter((t) => t.length > 0)
							.join("\n\n");

			if (!text.trim()) {
				conn.ws.send(
					JSON.stringify({
						type: "error",
						code: "invalid_content",
						message: "Content must not be empty",
					}),
				);
				return;
			}

			const thread = findLiveThreadIdById(db, msg.thread_id);
			if (!thread) {
				conn.ws.send(
					JSON.stringify({
						type: "error",
						code: "thread_not_found",
						message: "Thread not found",
					}),
				);
				return;
			}

			const messageId = randomUUID();
			const now = new Date().toISOString();
			insertMessageRow(
				db,
				{
					id: messageId,
					thread_id: msg.thread_id,
					role: "developer",
					content: text,
					model_id: null,
					tool_name: null,
					created_at: now,
					modified_at: now,
					host_origin: hostOrigin,
					deleted: 0,
					exit_code: null,
					metadata: null,
				},
				siteId,
			);
			// Deliberately NO eventBus.emit("message:created") — staging must not
			// drive a turn.
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			conn.ws.send(
				JSON.stringify({
					type: "error",
					code: "context_stage_failed",
					message: errorMsg,
				}),
			);
		}
	}

	function reExportClientTraceData(traceData: string): void {
		try {
			const spans = JSON.parse(traceData) as SerializedSpan[];
			const exporter = getTraceExporter();
			reExportSpans(spans, exporter, logger);
		} catch {
			// Invalid trace_data — silently ignore, observability never blocks tool flow
		}
	}

	function handleToolResult(conn: ClientConnection, msg: z.infer<typeof toolResultSchema>): void {
		if (!db || !siteId || !defaultUserId) {
			conn.ws.send(
				JSON.stringify({
					type: "error",
					code: "handler_not_configured",
					message: "Tool result handler not configured with required dependencies",
				}),
			);
			return;
		}

		let receiveSpan: ReturnType<typeof startClientToolResultReceive> | undefined;
		let receiveFailed = msg.is_error === true;
		const receiveStartedAt = performance.now();
		try {
			const now = new Date().toISOString();

			// A queued call has not been sent. Only the socket owning a sent dispatch
			// may settle it; subscription membership does not grant ownership.
			// A client that names the row can settle only that one. Without a name the
			// result goes to the oldest open call with its ID (#1012).
			const named = msg.entry_id === undefined ? null : findClientToolCallEntry(db, msg.entry_id);
			const candidates =
				msg.entry_id === undefined
					? getPendingClientToolCalls(db, msg.thread_id)
					: named?.thread_id === msg.thread_id
						? [named]
						: [];
			let matchingEntry = null;
			let alreadySettled = false;

			for (const entry of candidates) {
				if (entry.claimed_by !== conn.connectionId || !entry.event_payload) continue;
				try {
					const payload = JSON.parse(entry.event_payload) as {
						call_id?: string;
						trace_context?: Record<string, string> | null;
					};
					if (entry.status === "acknowledged" || entry.status === "expired") {
						alreadySettled = payload.call_id === msg.call_id;
					} else if (entry.status === "processing" && payload.call_id === msg.call_id) {
						matchingEntry = entry;
						const dispatchContext = payload.trace_context
							? extractTraceContext(payload.trace_context)
							: undefined;
						receiveSpan = startClientToolResultReceive(
							trace.getTracer("bound.web"),
							dispatchContext,
							{ isError: msg.is_error === true, hasTraceData: Boolean(msg.trace_data) },
						);
						break;
					}
				} catch {
					// Ignore parse errors and continue searching
				}
			}

			if (!matchingEntry) {
				// A repeated or late answer that names its own settled call is a no-op.
				if (alreadySettled) return;
				// An expired dispatch can silence only its own connection, and never
				// takes precedence over a live dispatch when the call ID is reused.
				if (
					msg.entry_id === undefined &&
					hasExpiredClientToolCall(db, msg.thread_id, msg.call_id, conn.connectionId)
				)
					return;
				conn.ws.send(
					JSON.stringify({
						type: "error",
						code: "unknown_call_id",
						message: "No pending tool call with this call_id",
						call_id: msg.call_id,
					}),
				);
				return;
			}

			// NO arrival-time TTL here (regression: bf3894b1 wedge, 2026-07-18).
			// Expiry is owned by the two reapers — the TTL sweep (which deliberately
			// spares threads with a live session, so a slow local exec or a human at
			// a permission gate isn't reaped out from under a connected client) and
			// the session-loss reaper. A result for an entry still processing is
			// one nothing expired: discarding it here left the row wedged in
			// 'processing' forever, and the client-side
			// boundless_shell default timeout (300s) equals the old 5-minute cutoff,
			// so any command running to its full timeout — git commit with slow
			// pre-commit hooks being the canonical case — ALWAYS came back a few
			// kill-grace seconds past the cutoff and was silently dropped, stalling
			// the thread one turn per bump. Late results for genuinely canceled
			// calls are handled by the expired-status check above.

			const messageId = randomUUID();

			// Handle content: normalize string to ContentBlock[], or persist array as-is
			let persistedContent: string;
			if (typeof msg.content === "string") {
				const contentBlocks = [{ type: "text" as const, text: msg.content }];
				persistedContent = msg.is_error
					? JSON.stringify([{ type: "text", text: `Error: ${msg.content}` }])
					: JSON.stringify(contentBlocks);
			} else {
				// Persist ContentBlock array verbatim — but rewrite any
				// inline-base64 image block to a file_ref first (same as the
				// native agent-loop dispatch return), so a screenshot-sized
				// payload from a client tool (boundless_read) never hits the cap.
				const lightened =
					db && siteId
						? persistImageBlocksAsFileRefs(
								msg.content as Parameters<typeof persistImageBlocksAsFileRefs>[0],
								db,
								siteId,
								findThreadOwnerId(db, msg.thread_id),
							)
						: msg.content;
				persistedContent = JSON.stringify(lightened);
			}

			// Universal tool-result cap. Backstop for client-side tools that don't
			// enforce their own byte caps (or for misbehaving clients writing
			// arbitrary content). Per-tool caps in well-behaved client tools
			// (e.g., boundless_shell's 50KB/half) run first; this catches the gap.
			// The truncation marker embedded in the content is itself observable
			// in the persisted messages row, so no separate log is emitted here.
			//
			// The duration suffix (#77) is appended BEFORE the cap so middle-cut
			// preserves it in the tail. Elapsed is computed from the dispatch
			// entry's created_at — for client-deferred tools this is the
			// end-to-end roundtrip the agent observed (dispatch issued → result
			// landed), which is what the agent should reason about.
			const dispatchStartMs = new Date(matchingEntry.created_at).getTime();
			const elapsedMs = Date.now() - dispatchStartMs;
			persistedContent = appendToolDuration(persistedContent, elapsedMs);
			persistedContent = capToolResultContent(persistedContent);

			// Persist, ack, and re-wake as one unit, and only while the entry is
			// still in flight (#278). A nested aux loop that gave up on this call
			// expired the entry and wrote the call's single result itself; a
			// result landing after that is discarded like any canceled call.
			// A crash between the insert and the ack can no longer leave
			// a persisted result behind an entry a reaper would answer again.
			const entryId = matchingEntry.message_id;
			const persisted = withTx(db, (): boolean => {
				const current = findClientToolCallEntry(db, entryId);
				if (current?.status !== "processing" || current.claimed_by !== conn.connectionId)
					return false;
				insertMessageRow(
					db,
					{
						id: messageId,
						thread_id: msg.thread_id,
						role: "tool_result",
						content: persistedContent,
						model_id: null,
						tool_name: msg.call_id,
						created_at: now,
						modified_at: now,
						host_origin: hostOrigin,
						deleted: 0,
						exit_code: msg.is_error ? 1 : 0,
						// #547: badge the satellite that ran the call (`name@host`).
						// The link names the call this answers (#1016).
						metadata: JSON.stringify({
							target_host: satelliteRefOf(conn),
							...clientResultLink(current),
						}),
					},
					siteId,
				);
				acknowledgeClientToolCall(db, entryId);
				// Relayed and scheduler-owned calls return to their live awaiter.
				// A dispatch wake would start a second loop without its context.
				if (!matchingEntry.relay_owned && !matchingEntry.inline_owned) {
					enqueueToolResult(db, msg.thread_id, msg.call_id, entryId);
				}
				return true;
			});
			if (!persisted) return;

			// The call left flight: free its admission slot and admit the next
			// queued call on the connection that ran it (#315).
			dispatchedEntryIds.delete(entryId);
			conn.shellPreviewEntries?.delete(entryId);
			queuedTraceCarriers.delete(entryId);
			drainQueueForConnection(conn);
			// A takeover waiting on this call can complete now (#759).
			promoteDeferredTakeovers();

			// Re-export client trace_data spans if present
			if (msg.trace_data) {
				reExportClientTraceData(msg.trace_data);
			}

			// Close the matching `tool.dispatch` span. Status mirrors the
			// tool result. The re-exported `client-tool.execute` span shows
			// up under this dispatch via the carrier we injected at dispatch
			// time, so closing here ends the round-trip wall-clock cleanly.
			handleMessageTracker?.closeDispatch(
				entryId,
				msg.is_error ? "error" : "ok",
				msg.is_error ? "tool_error" : undefined,
			);

			// Emit an event to trigger handleThread (re-emit the message so subscribed clients see it)
			const message = findMessageById(db, messageId) as Message;
			eventBus.emit("message:created", {
				message,
				thread_id: msg.thread_id,
			});
			receiveSpan?.setStatus({ code: msg.is_error ? SpanStatusCode.ERROR : SpanStatusCode.OK });
		} catch (error) {
			receiveFailed = true;
			if (!receiveSpan) {
				receiveSpan = startClientToolResultReceive(trace.getTracer("bound.web"), undefined, {
					isError: true,
					hasTraceData: Boolean(msg.trace_data),
				});
			}
			receiveSpan?.recordException(error instanceof Error ? error : new Error(String(error)));
			receiveSpan?.setStatus({ code: SpanStatusCode.ERROR });
			const errorMsg = error instanceof Error ? error.message : "Unknown error";
			conn.ws.send(
				JSON.stringify({
					type: "error",
					code: "tool_result_failed",
					message: errorMsg,
				}),
			);
		} finally {
			const receiveDurationMs = performance.now() - receiveStartedAt;
			if (!receiveSpan && receiveDurationMs >= 100) {
				receiveSpan = startClientToolResultReceive(trace.getTracer("bound.web"), undefined, {
					isError: false,
					hasTraceData: Boolean(msg.trace_data),
					durationMs: receiveDurationMs,
				});
			}
			recordClientToolResultReceive(receiveDurationMs, receiveFailed ? "error" : "ok", receiveSpan);
			receiveSpan?.end();
		}
	}

	/**
	 * Thread ids a connection's subscriptions may match when dispatching a client
	 * tool for `threadId`.
	 *
	 * Nothing ever subscribes to an aux thread (#201) — an aux runs as a nested
	 * loop under the thread that dispatched it, and only that parent has a live WS
	 * session. So a client tool called from an aux thread has to reach the PARENT's
	 * session or it has no route at all. Ordinary threads resolve to just
	 * themselves, so this is a no-op for every non-child thread.
	 *
	 * One hop only: an aux cannot invoke another aux, so the chain is never deeper.
	 */
	const subscriptionCandidates = (threadId: string): string[] => {
		if (!db) return [threadId];
		try {
			const row = findThreadParentIdById(db, threadId);
			return row?.parent_thread_id ? [threadId, row.parent_thread_id] : [threadId];
		} catch {
			return [threadId];
		}
	};

	/** True when `threadId` is an auxiliary (child) thread of another thread. */
	function isChildThread(threadId: string): boolean {
		if (!db) return false;
		try {
			return Boolean(findThreadParentIdById(db, threadId)?.parent_thread_id);
		} catch {
			return false;
		}
	}

	function findConnectionById(
		connectionId: string | null | undefined,
	): ClientConnection | undefined {
		if (!connectionId) return undefined;
		for (const [, conn] of clients) {
			if (conn.connectionId === connectionId) return conn;
		}
		return undefined;
	}

	/**
	 * Send one client tool call's `tool:call` frame to `conn`, mark the entry
	 * `processing` (stamping `modified_at` at send time), and announce the
	 * dispatch so waiters start their execution clock (#315). Returns false when
	 * nothing was sent: the entry already left flight (expired or cancelled while
	 * queued) or the socket is no longer open.
	 */
	function dispatchCallToConnection(
		conn: ClientConnection,
		call: {
			entryId: string;
			threadId: string;
			callId: string;
			toolName: string;
			arguments: Record<string, unknown>;
			traceContext?: Record<string, string> | null;
		},
	): boolean {
		if (db) {
			// A call expired or cancelled while it sat in the queue never goes out.
			const status = getClientToolCallStatus(db, call.entryId);
			if (status === "expired" || status === "acknowledged") return false;
		}
		if (conn.ws.readyState !== 1) {
			// Bind the call to this connection so its close reaper answers it.
			if (db) assignQueuedClientToolCallConnection(db, call.entryId, conn.connectionId);
			return false;
		}
		// The carrier was captured while agent-loop.tool-execute was active. This async
		// listener extracts it explicitly instead of inheriting an unrelated callback context.
		const carrierContext = call.traceContext ? extractTraceContext(call.traceContext) : undefined;
		// A pre-#806 client has no `boundless_shell_info`: answer it from the
		// satellite's descriptor, through the same result path a client reply takes.
		if (isLegacyShellInfoCall(call.toolName, conn.clientTools)) {
			dispatchedEntryIds.add(call.entryId);
			queuedTraceCarriers.delete(call.entryId);
			if (db) updateClaimedBy(db, call.entryId, conn.connectionId);
			eventBus.emit("client_tool_call:dispatched", {
				threadId: call.threadId,
				callId: call.callId,
				entryId: call.entryId,
				connectionId: conn.connectionId,
			});
			const text = `[satellite ${satelliteRefOf(conn)}] tool=${call.toolName}\n${legacyShellInfoText(
				{
					...conn.satelliteMeta,
					shell: satelliteMetaOf(conn).shell,
				},
			)}`;
			queueMicrotask(() =>
				handleToolResult(conn, {
					type: "tool:result",
					call_id: call.callId,
					entry_id: call.entryId,
					thread_id: call.threadId,
					content: text,
				}),
			);
			return true;
		}
		// A pre-#806 client gets a `boundless_shell` call under the retired name
		// it registers, with the same arguments; the result persists under the
		// call's own id, so the transcript keeps `boundless_shell`.
		const wireToolName = registeredShellToolFor(call.toolName, conn.clientTools) ?? call.toolName;
		// The messages of the turn that made the call name its run (#1002). A row that cannot be
		// read names none: the call still goes out.
		let turnMessages: NumberedMessage[] | undefined;
		try {
			turnMessages = db ? findClientToolCallEntry(db, call.entryId)?.turn_messages : undefined;
		} catch {
			turnMessages = undefined;
		}
		const toolCallMessage = JSON.stringify({
			type: "tool:call",
			call_id: call.callId,
			entry_id: call.entryId,
			thread_id: call.threadId,
			tool_name: wireToolName,
			arguments: call.arguments,
			...(turnMessages && { messages: turnMessages }),
			...(call.traceContext ? { trace_context: JSON.stringify(call.traceContext) } : {}),
		});
		const handoffStartedAt = performance.now();
		let handoff = startSessionHostHandoff(trace.getTracer("bound.web"), carrierContext);
		let handoffFailed = false;
		try {
			conn.ws.send(toolCallMessage);
			handoff?.setStatus({ code: SpanStatusCode.OK });
		} catch (error) {
			handoffFailed = true;
			if (!handoff)
				handoff = startSessionHostHandoff(trace.getTracer("bound.web"), undefined, {
					isError: true,
				});
			handoff?.recordException(error instanceof Error ? error : new Error(String(error)));
			handoff?.setStatus({ code: SpanStatusCode.ERROR });
			throw error;
		} finally {
			const handoffDurationMs = performance.now() - handoffStartedAt;
			if (!handoff && handoffDurationMs >= 100)
				handoff = startSessionHostHandoff(trace.getTracer("bound.web"), undefined, {
					durationMs: handoffDurationMs,
				});
			recordSessionHostHandoff(handoffDurationMs, handoffFailed ? "error" : "ok");
			handoff?.end();
		}
		dispatchedEntryIds.add(call.entryId);
		queuedTraceCarriers.delete(call.entryId);
		if (db) {
			try {
				updateClaimedBy(db, call.entryId, conn.connectionId);
			} catch (error) {
				// The call already went out but its entry stays `pending`, so a relay cancel
				// would report it definitely not executed (#1089). Logged, not retried here.
				logger?.warn("client tool call sent but not marked processing", {
					entryId: call.entryId,
					connectionId: conn.connectionId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (db && isShellToolName(call.toolName)) {
			conn.shellPreviewEntries ??= new Map();
			const active = conn.shellPreviewEntries;
			const key = JSON.stringify([call.threadId, call.callId]);
			if (active.size < maxInflight || active.has(call.entryId)) active.set(call.entryId, key);
		}
		eventBus.emit("client_tool_call:dispatched", {
			threadId: call.threadId,
			callId: call.callId,
			entryId: call.entryId,
			connectionId: conn.connectionId,
		});
		return true;
	}

	/**
	 * Admit queued calls on `conn` in FIFO order while it has free in-flight
	 * slots (#315). Runs after every completion, expiry, cancel, and reconnect.
	 */
	function drainQueueForConnection(conn: ClientConnection): void {
		if (!db || conn.ws.readyState !== 1) return;
		while (countProcessingClientToolCallsForConnection(db, conn.connectionId) < maxInflight) {
			let next:
				| {
						entryId: string;
						threadId: string;
						callId: string;
						toolName: string;
						arguments: Record<string, unknown>;
				  }
				| undefined;
			for (const entry of listQueuedClientToolCallsForConnection(db, conn.connectionId)) {
				if (!entry.event_payload) continue;
				try {
					const payload = JSON.parse(entry.event_payload) as {
						call_id?: string;
						tool_name?: string;
						arguments?: Record<string, unknown>;
					};
					if (!payload.call_id || !payload.tool_name) continue;
					if (!connectionServesCall(conn, payload.tool_name, payload.arguments)) continue;
					// A targeted call reaches its satellite whatever thread that
					// session is bound to (#673); connectionServesCall checked the ref.
					const targeted = callTargetRef(payload.tool_name, payload.arguments) !== undefined;
					if (
						!targeted &&
						!subscriptionCandidates(entry.thread_id).some((t) => servesThreadTools(conn, t))
					) {
						continue;
					}
					next = {
						entryId: entry.message_id,
						threadId: entry.thread_id,
						callId: payload.call_id,
						toolName: payload.tool_name,
						arguments: payload.arguments ?? {},
					};
					break;
				} catch {
					// Malformed payload: never admissible, skip it.
				}
			}
			if (!next) break;
			const traceContext = queuedTraceCarriers.get(next.entryId);
			if (!dispatchCallToConnection(conn, { ...next, traceContext })) break;
		}
	}

	const handleClientToolCallCreated = (data: {
		threadId: string;
		callId: string;
		entryId: string;
		toolName: string;
		arguments: Record<string, unknown>;
		traceContext?: Record<string, string> | null;
	}): void => {
		// Deliver to the connection subscribed to this thread (or, for an aux
		// thread, its parent) that has the matching tool and, for a
		// `target`-qualified call, holds the named satellite ref (#547). A call
		// whose satellite is not connected here stays pending; it never falls
		// back to another satellite.
		const candidates = subscriptionCandidates(data.threadId);
		let target: ClientConnection | undefined;
		for (const [, conn] of clients) {
			if (
				candidates.some((t) => servesThreadTools(conn, t)) &&
				connectionServesCall(conn, data.toolName, data.arguments)
			) {
				target = conn;
				break;
			}
		}
		// #673: a `target` names a satellite, not a thread binding. A call for a
		// satellite whose session serves another thread goes to the connection
		// the call was bound to, else to the live connection holding that ref.
		if (!target && db && callTargetRef(data.toolName, data.arguments) !== undefined) {
			target = crossThreadSatelliteConnection(
				data.toolName,
				data.arguments,
				findClientToolCallEntry(db, data.entryId)?.claimed_by,
			);
		}
		if (!target) return;
		// The parent thread's own calls bypass admission (#315): the operator's
		// loop never stalls behind its auxes' work.
		if (!db || !isChildThread(data.threadId)) {
			dispatchCallToConnection(target, data);
			return;
		}
		// Aux calls join this connection's FIFO queue, then the drain admits
		// them in order while slots are free.
		assignQueuedClientToolCallConnection(db, data.entryId, target.connectionId);
		queuedTraceCarriers.set(data.entryId, data.traceContext);
		drainQueueForConnection(target);
		if (!dispatchedEntryIds.has(data.entryId) && queuedTraceCarriers.has(data.entryId)) {
			eventBus.emit("client_tool_call:queued", {
				threadId: data.threadId,
				callId: data.callId,
				entryId: data.entryId,
				connectionId: target.connectionId,
			});
		}
	};

	const handleThreadStatus = (data: {
		threadId: string;
		active: boolean;
		state: string | null;
		tokens: number;
		model: string | null;
	}): void => {
		const frame = {
			type: "thread:status",
			thread_id: data.threadId,
			active: data.active,
			state: data.state,
			tokens: data.tokens,
			model: data.model,
		};
		if (data.active) liveThreadStatus.set(data.threadId, frame);
		else liveThreadStatus.delete(data.threadId);
		const statusMessage = JSON.stringify(frame);
		for (const [, conn] of clients) {
			if (conn.subscriptions.has(data.threadId) && conn.ws.readyState === 1) {
				conn.ws.send(statusMessage);
			}
		}
	};

	const handleStatusForward = (data: StatusForwardPayload): void => {
		// Only push thread:status if the payload is for a thread (not a task)
		if (data.thread_id) {
			handleThreadStatus({
				threadId: data.thread_id,
				active: data.status !== "idle",
				state: data.status,
				tokens: data.tokens,
				model: data.detail,
			});
		}
	};

	const activeYardExecutions = new YardExecutionCache();

	const handleYardExecution = (data: YardExecutionEvent): void => {
		activeYardExecutions.add(data);
		for (const [, conn] of clients) {
			if (conn.subscriptions.has(data.thread_id) && conn.ws.readyState === 1) {
				conn.ws.send(JSON.stringify({ type: "yard:execution", ...data }));
			}
		}
	};

	const handleStreamChunk = (data: EventMap["stream:chunk"]): void => {
		// Streaming emits one event per LLM chunk. Encode it once, then share the
		// immutable wire payload among every viewport subscribed to this thread.
		// `messages` names the run that streamed it (#1002).
		const message = JSON.stringify({
			type: "stream:chunk",
			thread_id: data.thread_id,
			chunk: data.chunk,
			...(data.messages && { messages: data.messages }),
		});
		for (const [, conn] of clients) {
			if (conn.subscriptions.has(data.thread_id) && conn.ws.readyState === 1) {
				conn.ws.send(message);
			}
		}
	};

	/**
	 * Helper to emit tool:cancel for pending client tool calls.
	 * Takes pre-fetched dispatch entries, threadId, and reason.
	 * Expiry and session loss also synthesize error results.
	 */
	function emitToolCancel(
		entries: Array<{
			event_payload: string | null;
			claimed_by: string | null;
			message_id: string;
			inline_owned?: boolean;
			relay_owned?: boolean;
			call_message?: string;
		}>,
		threadId: string,
		reason:
			| "thread_canceled"
			| "dispatch_expired"
			| "session_reset"
			| "session_evicted"
			| "timeout"
			| "aborted",
		liveReapedOwner?: ClientConnection,
	): void {
		const sessionLost = reason === "session_reset" || reason === "session_evicted";
		for (const entry of entries) {
			if (!entry.event_payload) continue;
			try {
				const payload = JSON.parse(entry.event_payload) as { call_id?: string; tool_name?: string };
				if (!payload.call_id) continue;

				const wasDispatched = dispatchedEntryIds.has(entry.message_id);
				// Session loss has no fallback: only the exact live owner that was
				// sent this call can stop it. A normal close has no live recipient.
				// A call with no connection (a restart unbound it) runs nowhere this
				// host knows of. A frame sent to another subscriber could only abort
				// a newer call that reused the ID (#896).
				const targetConnection = sessionLost
					? wasDispatched && entry.claimed_by === liveReapedOwner?.connectionId
						? liveReapedOwner
						: undefined
					: entry.claimed_by
						? findConnectionById(entry.claimed_by)
						: undefined;

				// A call still held in the admission queue (#315) never reached the
				// client, so there is nothing for it to stop: no tool:cancel frame.
				const neverSent = !wasDispatched && queuedTraceCarriers.has(entry.message_id);
				if (!neverSent && targetConnection?.ws.readyState === 1) {
					try {
						sendFrame(targetConnection, {
							type: "tool:cancel",
							call_id: payload.call_id,
							entry_id: entry.message_id,
							thread_id: threadId,
							reason,
						});
					} catch (error) {
						// The socket may fail during send; still persist the paired result.
						logger?.warn("client tool cancel send failed", {
							threadId,
							connectionId: targetConnection.connectionId,
							reason,
							error: String(error),
						});
					}
				}
				dispatchedEntryIds.delete(entry.message_id);
				targetConnection?.shellPreviewEntries?.delete(entry.message_id);
				queuedTraceCarriers.delete(entry.message_id);

				// Close the dispatch span with ERROR status. The reason is
				// the same string we send over the wire so traces and logs
				// agree on the cancellation cause.
				handleMessageTracker?.closeDispatch(entry.message_id, "error", reason);

				if ((reason === "dispatch_expired" || sessionLost) && db && siteId) {
					const now = new Date().toISOString();
					const errorContent =
						reason === "dispatch_expired"
							? "Error: Tool call expired (dispatch_expired)"
							: reason === "session_evicted"
								? "Error: Client tool call cancelled: client tool session evicted (session_evicted)"
								: "Error: Client tool call cancelled: client disconnected (session_reset)";

					const errorMessageId = randomUUID();
					insertMessageRow(
						db,
						{
							id: errorMessageId,
							thread_id: threadId,
							role: "tool_result",
							content: errorContent,
							model_id: null,
							tool_name: payload.call_id,
							created_at: now,
							modified_at: now,
							host_origin: hostOrigin,
							deleted: 0,
							// A synthetic cancellation is a failed call. Readers derive
							// `isError` from a nonzero exit code, and the relay awaiter
							// forwards that flag to a remote producer (#787).
							exit_code: 1,
							metadata: JSON.stringify(clientResultLink(entry)),
						},
						siteId,
					);

					// A live awaiter reads this row directly, including on session loss.
					if (!entry.relay_owned && !entry.inline_owned) {
						enqueueToolResult(db, threadId, payload.call_id, entry.message_id);
					}

					// Drive resume the same way the happy path does. enqueueToolResult
					// alone only leaves a dispatch row; the thread does not
					// re-drive until something emits message:created — which is why a
					// reaped call previously sat wedged until the next inbound message
					// (a manual bump). Emitting it here routes through the server's
					// message:created handler, which enforces the parallel-tool barrier
					// (hasPendingClientToolCalls) before calling handleThread, so a turn
					// with several in-flight client tools only resumes once the last one
					// is resolved. Mirrors handleToolResult's post-result emit.
					const errorMessage = findMessageById(db, errorMessageId) as Message;
					eventBus.emit("message:created", {
						message: errorMessage,
						thread_id: threadId,
					});
				}

				// The freed in-flight or queued slot admits the next queued call.
				if (!sessionLost && targetConnection) {
					drainQueueForConnection(targetConnection);
				}
			} catch {
				// Ignore parse errors and continue
			}
		}
		// A takeover waiting on these calls can complete now (#759).
		if (!sessionLost) promoteDeferredTakeovers();
	}

	// Connection registry implementation
	const registry: ConnectionRegistry = {
		getClientToolsForThread(threadId: string) {
			const merged = new Map<
				string,
				{
					type: "function";
					function: {
						name: string;
						description: string;
						parameters: Record<string, unknown>;
					};
				}
			>();
			// Aux children are never directly subscribed by boundless. Resolve their
			// definitions through the parent subscription, matching delivery below.
			const candidates = subscriptionCandidates(threadId);
			// Several satellites can serve the thread (#547). Their fixed schemas
			// merge by name; visiting connections in satellite-ref order and
			// emitting tools by name keeps the cached tool prefix byte-identical
			// whatever order satellites connected, disconnected, or reconnected in.
			const mergeLocal = (): void => {
				const serving = [...clients.values()]
					.filter((conn) => candidates.some((candidate) => servesThreadTools(conn, candidate)))
					.sort((a, b) => satelliteRefOf(a).localeCompare(satelliteRefOf(b)));
				for (const conn of serving) {
					for (const [name, def] of conn.clientTools) {
						if (!merged.has(name)) merged.set(name, def);
					}
				}
			};
			const sorted = (): typeof merged =>
				new Map([...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
			mergeLocal();
			if (merged.size > 0 || !db || !siteId) return sorted();
			// A workspace binding that reached this host by sync fires no
			// `changelog:written`; attach a local workspace session now (#342).
			reconcileWorkspaceSessions();
			mergeLocal();
			if (merged.size > 0) return sorted();
			// No local connection holds this thread's tools: fall back to sessions
			// synced from other hosts. Calls for these tools resolve no local
			// connection and relay to the session host (invariant #21).
			const mergeRaw = (raw: string): void => {
				for (const def of parseClientTools(raw)) {
					if (!merged.has(def.function.name)) merged.set(def.function.name, def);
				}
			};
			for (const raw of listRemoteClientToolsForThreads(db, candidates, siteId)) mergeRaw(raw);
			if (merged.size > 0) return sorted();
			// A workspace-bound thread whose serving host has not yet attached it
			// (and synced back a session row) resolves the tools from that host's
			// workspace advertisement, so its first turn already has them (#342).
			for (const ad of listRemoteWorkspaceSessionsForThreads(db, candidates, siteId)) {
				mergeRaw(ad.clientTools);
			}
			if (merged.size > 0) return sorted();
			// #805: a thread with no satellite of its own (web, Discord, a task
			// without a workspace) reaches the live satellites and headless
			// workspaces its user runs anywhere in the cluster; another user's
			// never appear. Only `boundless_*` tools: they route by `target`,
			// while other client tools belong to their own thread.
			// A workspace-bound thread keeps to its binding (#342): an unserved
			// binding offers nothing rather than another satellite's tools.
			if (candidates.some((id) => findThreadWorkspaceBinding(db, id) !== null)) return sorted();
			// #1110: the user is the one the thread acts for — its owner, or a
			// connector thread's batch sender — the same answer the roster and
			// `target` routing use.
			const userIds = resolveSatelliteUserIds(db, candidates);
			if (userIds.size === 0) return sorted();
			const raws = [
				...[...userIds].flatMap((userId) =>
					listLiveSatelliteClientToolsForUser(db, userId, siteId),
				),
				...listLiveWorkspaceSessionAdvertisements(db, siteId)
					.filter((ad) => ad.userId !== undefined && userIds.has(ad.userId))
					.map((ad) => ad.clientTools),
			];
			for (const raw of raws) {
				for (const def of parseClientTools(raw)) {
					const name = def.function.name;
					if (isSatelliteToolName(name) && !merged.has(name)) merged.set(name, def);
				}
			}
			return sorted();
		},

		getConnectionForTool(
			threadId: string,
			toolName: string,
			workspace?: string,
			target?: string,
		): string | undefined {
			// Same parent fallback as handleClientToolCallCreated: an aux thread has no
			// subscriptions of its own, so its client tools resolve against the
			// dispatching thread's live session. `target` (#547) narrows the match
			// to the connection holding that satellite ref.
			const candidates = subscriptionCandidates(threadId);
			const find = (): string | undefined => {
				for (const [, conn] of clients) {
					if (!candidates.some((t) => servesThreadTools(conn, t))) continue;
					if (registeredShellToolFor(toolName, conn.clientTools) === undefined) continue;
					if (target !== undefined && satelliteRefOf(conn) !== target) continue;
					return conn.connectionId;
				}
				return undefined;
			};
			const found = find();
			if (found !== undefined) return found;
			// A relayed call for a workspace-bound thread can land before the
			// 10s reconcile tick attaches the synced binding (#342).
			reconcileWorkspaceSessions();
			const reconciled = find();
			if (reconciled !== undefined) return reconciled;
			if (workspace !== undefined) {
				// The relayed call names the workspace its session thread is bound
				// to, but the binding row has not synced here yet (#421): attach the
				// session thread (the parent, for an aux call) on demand.
				const sessionThreadId = candidates[candidates.length - 1] ?? threadId;
				const attached = attachWorkspaceOnDemand(sessionThreadId, toolName, workspace, target);
				if (attached !== undefined) return attached;
			}
			// #673: a targeted call reaches its satellite even when that session
			// is bound to another thread (or to none). Match on the ref itself:
			// rebuilding call args from `target` alone cannot express a
			// `boundless_copy` leg, whose ref comes from `source`/`target` (#637).
			if (target === undefined) return undefined;
			return satelliteConnectionForRef(toolName, target)?.connectionId;
		},

		getSystemPromptAdditionForThread(threadId: string): string | undefined {
			for (const [, conn] of clients) {
				if (servesThreadTools(conn, threadId)) {
					const addition = conn.threadSystemPromptAdditions.get(threadId);
					if (addition !== undefined) {
						return addition;
					}
				}
			}
			return undefined;
		},

		getFrozenSessionPromptForThread(threadId: string): string | undefined {
			return frozenSessionPromptSource(threadId)?.prompt;
		},

		getFrozenSessionPromptSourceForThread(
			threadId: string,
		): { prompt: string; connectionId: string } | undefined {
			return frozenSessionPromptSource(threadId);
		},
	};

	eventBus.on("message:created", handleMessageCreated);
	// message:broadcast is used for assistant-response re-emit so it reaches
	// WebSocket clients without re-triggering the agent loop handler.
	eventBus.on("message:broadcast", handleMessageCreated);
	eventBus.on("file:changed", handleFileChanged);
	eventBus.on("changelog:written", handleChangelogWritten);
	eventBus.on("alert:created", handleAlertCreated);
	eventBus.on("context:debug", handleContextDebug);
	eventBus.on("client_tool_call:created", handleClientToolCallCreated);
	// A nested aux loop that stopped waiting on a client tool (#278) already
	// expired the entry and wrote its result; only the client still needs to
	// stop the command. Neither reason synthesizes another result row.
	const handleClientToolCallCancel = (event: {
		threadId: string;
		entryId: string;
		reason: "timeout" | "aborted";
	}): void => {
		if (!db) return;
		const entry = findClientToolCallEntry(db, event.entryId);
		if (entry) emitToolCancel([entry], event.threadId, event.reason);
	};
	eventBus.on("client_tool_call:cancel", handleClientToolCallCancel);
	eventBus.on("status:forward", handleStatusForward);
	eventBus.on("stream:chunk", handleStreamChunk);
	eventBus.on("aux:started", (data) => {
		const active = activeAux.get(data.parent_thread_id) ?? new Map();
		active.set(data.thread_id, data);
		activeAux.set(data.parent_thread_id, active);
		broadcastToThread(data.parent_thread_id, { type: "aux:started", data });
	});
	eventBus.on("aux:completed", (data) => {
		const active = activeAux.get(data.parent_thread_id);
		if (active) {
			active.delete(data.thread_id);
			if (active.size === 0) activeAux.delete(data.parent_thread_id);
		}
		broadcastToThread(data.parent_thread_id, { type: "aux:completed", data });
	});
	eventBus.on("yard:execution", handleYardExecution);
	eventBus.on("background:count", handleBackgroundCount);
	eventBus.on("mcp:progress", handleMcpProgress);
	eventBus.on("tool:started", handleToolStarted);
	eventBus.on("tool:output", handleToolOutput);
	eventBus.on("thread:updated", handleThreadUpdated);
	eventBus.on("mcp:elicitation", handleMcpElicitation);
	eventBus.on("llm:refusal", handleLlmRefusal);
	eventBus.on("llm:fallback", handleLlmFallback);
	eventBus.on("llm:rate_limit_parked", handleRateLimitParked);
	eventBus.on("llm:rate_limit_park_cleared", handleRateLimitParkCleared);
	eventBus.on("messages:cancelled", handleMessagesCancelled);
	eventBus.on("turn:started", handleTurnStarted);
	eventBus.on("turn:ended", handleTurnEnded);

	// Terminal tabs (#613): every connection hears session-list changes so a
	// second browser tab sees a shell opened or closed elsewhere.
	const stopTerminalListBroadcast =
		terminalSessions?.onChange((sessions) => {
			broadcastAll({ type: "terminal:sessions", sessions });
		}) ?? (() => {});

	function sendTerminal(conn: ClientConnection, payload: Record<string, unknown>): void {
		if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(payload));
	}

	function terminalError(
		conn: ClientConnection,
		code: string,
		message: string,
		extra: { session_id?: string; request_id?: string } = {},
	): void {
		sendTerminal(conn, { type: "terminal:error", code, message, ...extra });
	}

	function handleTerminalMessage(
		conn: ClientConnection,
		message: z.infer<typeof terminalClientMessageSchema>,
	): void {
		const manager = terminalSessions;
		if (!manager) {
			terminalError(conn, "unavailable", "terminal sessions are not available on this host", {
				...("session_id" in message && { session_id: message.session_id }),
				...("request_id" in message && message.request_id && { request_id: message.request_id }),
			});
			return;
		}
		switch (message.type) {
			case "terminal:create": {
				const requestId = message.request_id;
				manager
					.create({ cols: message.cols, rows: message.rows, title: message.title })
					.then((session) => {
						sendTerminal(conn, {
							type: "terminal:created",
							session,
							...(requestId && { request_id: requestId }),
						});
					})
					.catch((error: unknown) => {
						const code = error instanceof TerminalSessionError ? error.code : "spawn_failed";
						terminalError(conn, code, error instanceof Error ? error.message : String(error), {
							...(requestId && { request_id: requestId }),
						});
					});
				return;
			}
			case "terminal:list": {
				sendTerminal(conn, { type: "terminal:sessions", sessions: manager.list() });
				return;
			}
			case "terminal:attach": {
				const id = message.session_id;
				conn.terminalAttachments.get(id)?.();
				conn.terminalAttachments.delete(id);
				if (message.cols !== undefined && message.rows !== undefined) {
					manager.resize(id, message.cols, message.rows);
				}
				const attachment = manager.attach(id, {
					onOutput: (data) => sendTerminal(conn, { type: "terminal:output", session_id: id, data }),
					onNotice: (message) =>
						sendTerminal(conn, { type: "terminal:notice", session_id: id, message }),
					onExit: (session) =>
						sendTerminal(conn, { type: "terminal:exit", session_id: id, session }),
				});
				if (!attachment) {
					terminalError(conn, "not_found", "no such terminal session", { session_id: id });
					return;
				}
				conn.terminalAttachments.set(id, attachment.detach);
				sendTerminal(conn, {
					type: "terminal:attached",
					session: attachment.info,
					replay: attachment.replay,
				});
				if (attachment.notice !== undefined) {
					sendTerminal(conn, {
						type: "terminal:notice",
						session_id: id,
						message: attachment.notice,
					});
				}
				return;
			}
			case "terminal:detach": {
				conn.terminalAttachments.get(message.session_id)?.();
				conn.terminalAttachments.delete(message.session_id);
				return;
			}
			case "terminal:input": {
				if (!manager.write(message.session_id, message.data)) {
					terminalError(conn, "not_running", "terminal session is not running", {
						session_id: message.session_id,
					});
				}
				return;
			}
			case "terminal:resize": {
				if (!manager.resize(message.session_id, message.cols, message.rows)) {
					terminalError(conn, "not_found", "no such terminal session", {
						session_id: message.session_id,
					});
				}
				return;
			}
			case "terminal:close": {
				const id = message.session_id;
				// Keep the listener attached until the backend's final workspace flush.
				void manager.close(id).then((closed) => {
					conn.terminalAttachments.get(id)?.();
					conn.terminalAttachments.delete(id);
					if (closed) sendTerminal(conn, { type: "terminal:closed", session_id: id });
					else terminalError(conn, "not_found", "no such terminal session", { session_id: id });
				});
				return;
			}
		}
	}

	/** Reap either a lost subscription or a whole closing connection. */
	function reapConnectionCalls(
		conn: ClientConnection,
		reason: "session_reset" | "session_evicted",
		{ sessionThreadId, notifyOwner }: { sessionThreadId?: string; notifyOwner?: boolean } = {},
	): void {
		if (!db || !siteId) return;
		const expired = expireClientToolCallsForConnection(db, conn.connectionId, sessionThreadId);
		const byThread = new Map<string, typeof expired>();
		for (const entry of expired) {
			const list = byThread.get(entry.thread_id) ?? [];
			list.push(entry);
			byThread.set(entry.thread_id, list);
		}
		for (const [threadId, entries] of byThread) {
			emitToolCancel(entries, threadId, reason, notifyOwner ? conn : undefined);
		}
	}

	/**
	 * Reap a connection's in-flight client tool calls and drop its session
	 * affinity, then forget it. Shared by the WS `close` handler (socket
	 * actually closed) and the liveness sweep (socket still open but the client
	 * has gone silent — send cancellations before closing if it is still open).
	 * for the same ws finds no `conn` and no-ops, so the re-entrant `close` Bun
	 * fires after the sweep calls `ws.close()` is harmless.
	 */
	function closeConnection(ws: ServerWebSocket<unknown>, heartbeatTimeout = false): void {
		const conn = clients.get(ws);
		if (conn) {
			// Terminal sessions outlive the socket; only this connection's listeners go.
			for (const detach of conn.terminalAttachments.values()) detach();
			conn.terminalAttachments.clear();
		}
		if (conn && db && siteId) {
			// A closing connection can never return results for the client tool
			// calls it was handling. Resolve them to a terminal 'expired' state
			// (both 'pending' and delivered-but-unanswered 'processing'), synthesize
			// paired error tool_results, and clear the resume barrier so the thread
			// isn't wedged at one-message-per-turn on the next bump.
			//
			// Previously this scanned `status = 'pending'` only, so a call that had
			// been delivered (→ 'processing') was missed entirely; and even for the
			// rows it found, `emitToolCancel` writes the paired result but never
			// flips the dispatch row's state, so `hasPendingClientToolCalls` stayed
			// true forever and `server.ts` returned after one tool every turn. An
			// editor restart re-claims the orphan to the new connection (see
			// redeliverPendingToolCalls), defeating the TTL expiry scan's live-session
			// exclusion (1c0027f6) — so connection-close is the only seam that can
			// reliably reap a delivered-but-unanswered call. The two are complementary:
			// the TTL scan spares calls a live session may still complete; close reaps
			// calls whose session just went away.
			reapConnectionCalls(conn, "session_reset", { notifyOwner: heartbeatTimeout });

			// Drop client-session affinity rows held by this connection so
			// notify/introspect wakeups stop being routed to a host whose
			// session just went away (issue #91).
			clearAllClientSessions(conn);
			if (conn.workspaceName !== undefined) {
				withdrawWorkspaceSession(db, siteId, conn.connectionId);
			}
		}
		clients.delete(ws);
		// A takeover waiting on the departed session completes now (#759).
		promoteDeferredTakeovers();
	}

	return {
		open(ws: ServerWebSocket<unknown>): void {
			const conn: ClientConnection = {
				ws,
				connectionId: crypto.randomUUID(),
				subscriptions: new Set(),
				clientTools: new Map(),
				systemPromptAddition: undefined,
				threadSystemPromptAdditions: new Map(),
				frozenSessionPrompt: undefined,
				threadFrozenSessionPrompts: new Map(),
				lastSeenAt: Date.now(),
				heartbeatSeen: false,
				workspaceThreads: new Set(),
				pendingWorkspaceThreads: new Map(),
				satelliteMeta: {},
				terminalAttachments: new Map(),
				observedThreads: new Set(),
				deferredThreads: new Set(),
			};
			clients.set(ws, conn);
			// Advertise optional session:configure fields this daemon understands.
			// An older client ignores the unknown frame type; a newer client sends
			// the split frozen/varying prompt only after seeing it.
			ws.send(
				JSON.stringify({
					type: SESSION_CAPABILITIES_FRAME,
					capabilities: [
						SESSION_CAPABILITY_FROZEN_SESSION_PROMPT,
						SESSION_CAPABILITY_TOOL_OUTPUT,
						...(db && reportsTurns(db) ? [SESSION_CAPABILITY_TURN_FRAMES] : []),
					],
				}),
			);
			// Daemon build identity (#344): a client that reconnects to a different
			// build after an upgrade re-execs itself between turns.
			const build = getBuildInfo();
			ws.send(
				JSON.stringify({
					type: SESSION_WELCOME_FRAME,
					version: build.version,
					commit_hash: build.commitHash,
				}),
			);
		},

		message(ws: ServerWebSocket<unknown>, rawMessage: string | Buffer): void {
			if (typeof rawMessage !== "string") {
				return;
			}

			const conn = clients.get(ws);
			if (!conn) return;

			// Any inbound frame is proof of life; the sweep compares this stamp.
			conn.lastSeenAt = Date.now();

			try {
				const frame: unknown = JSON.parse(rawMessage);
				const parsed = wsClientMessageSchema.safeParse(frame);
				if (!parsed.success) {
					// Invalid message schema, send error response
					ws.send(
						JSON.stringify({
							type: "error",
							code: "invalid_message",
							message: parsed.error.message,
							...refusedMessage(frame),
						}),
					);
					return;
				}

				const message = parsed.data;

				switch (message.type) {
					case "session:configure": {
						handleSessionConfigure(conn, message);
						break;
					}
					case "thread:subscribe": {
						handleThreadSubscribe(conn, message);
						break;
					}
					case "thread:unsubscribe": {
						handleThreadUnsubscribe(conn, message);
						break;
					}
					case "context:stage": {
						handleContextStage(conn, message);
						break;
					}
					case "message:send": {
						handleMessageSend(conn, message);
						break;
					}
					case "tool:result": {
						handleToolResult(conn, message);
						break;
					}
					case "tool:output": {
						acceptClientToolOutput(conn, message);
						break;
					}
					case "workspace:register": {
						conn.workspaceName = message.name;
						advertiseWorkspace(conn);
						reconcileWorkspaceSessions();
						break;
					}
					case "terminal:create":
					case "terminal:list":
					case "terminal:attach":
					case "terminal:detach":
					case "terminal:input":
					case "terminal:resize":
					case "terminal:close": {
						handleTerminalMessage(conn, message);
						break;
					}
					case "ping": {
						// Heartbeat. lastSeenAt was already bumped above; flag that this
						// connection heartbeats so the liveness sweep is allowed to act on
						// its silence (see heartbeatSeen). Echo a pong for the client's own
						// dead-server detection.
						conn.heartbeatSeen = true;
						ws.send(JSON.stringify({ type: "pong" }));
						break;
					}
				}
			} catch {
				// Invalid JSON, send error response
				ws.send(
					JSON.stringify({
						type: "error",
						code: "invalid_json",
						message: "Invalid JSON",
					}),
				);
			}
		},

		close(ws: ServerWebSocket<unknown>): void {
			closeConnection(ws);
		},

		cleanup(): void {
			eventBus.off("message:created", handleMessageCreated);
			eventBus.off("message:broadcast", handleMessageCreated);
			eventBus.off("file:changed", handleFileChanged);
			eventBus.off("changelog:written", handleChangelogWritten);
			eventBus.off("alert:created", handleAlertCreated);
			eventBus.off("context:debug", handleContextDebug);
			eventBus.off("client_tool_call:created", handleClientToolCallCreated);
			eventBus.off("client_tool_call:cancel", handleClientToolCallCancel);
			eventBus.off("status:forward", handleStatusForward);
			eventBus.off("stream:chunk", handleStreamChunk);
			eventBus.off("yard:execution", handleYardExecution);
			eventBus.off("background:count", handleBackgroundCount);
			eventBus.off("mcp:progress", handleMcpProgress);
			eventBus.off("tool:started", handleToolStarted);
			eventBus.off("tool:output", handleToolOutput);
			eventBus.off("thread:updated", handleThreadUpdated);
			eventBus.off("mcp:elicitation", handleMcpElicitation);
			eventBus.off("llm:refusal", handleLlmRefusal);
			eventBus.off("llm:fallback", handleLlmFallback);
			eventBus.off("llm:rate_limit_parked", handleRateLimitParked);
			eventBus.off("llm:rate_limit_park_cleared", handleRateLimitParkCleared);
			eventBus.off("messages:cancelled", handleMessagesCancelled);
			eventBus.off("turn:started", handleTurnStarted);
			eventBus.off("turn:ended", handleTurnEnded);
			stopTerminalListBroadcast();
			for (const conn of clients.values()) {
				for (const detach of conn.terminalAttachments.values()) detach();
				conn.terminalAttachments.clear();
			}
			clients.clear();
			dispatchedEntryIds.clear();
			queuedTraceCarriers.clear();
		},

		/**
		 * Soft-delete client_sessions rows for connections that are no longer
		 * live. Called on startup (to reap sessions orphaned by an unclean
		 * restart) and periodically (to catch dropped TCP connections that
		 * never fired `close`). Returns the count of reaped rows.
		 */
		reconcileWorkspaceSessions,

		reapStaleSessions(): number {
			if (!db || !siteId) return 0;
			const liveConnectionIds = new Set<string>();
			for (const conn of clients.values()) {
				liveConnectionIds.add(conn.connectionId);
			}
			const reaped = reapStaleClientSessions(db, siteId, liveConnectionIds).length;
			return reaped + reapStaleWorkspaceSessions(db, siteId, liveConnectionIds);
		},

		/**
		 * Force-close connections that have gone silent while holding an in-flight
		 * client tool call, so a wedged/dead-but-TCP-connected editor no longer
		 * parks its thread until the operator kills the TUI. A connection is
		 * closed only when all three hold:
		 *
		 *   1. It has sent at least one application-level heartbeat (`heartbeatSeen`).
		 *      Bun may answer WS protocol pings below the JS event loop, so the
		 *      socket looking alive proves nothing; a client that never heartbeats
		 *      (older build, or a non-heartbeating surface like the web UI) gives no
		 *      liveness signal and is left to the TTL/idle path — never force-closed.
		 *   2. It has not been heard from within `staleMs`. The client heartbeats on
		 *      a timer independent of tool execution, so a healthy editor mid-long-
		 *      `boundless_shell` keeps its stamp fresh and is spared; only a stalled
		 *      event loop lets the stamp age out.
		 *   3. It is holding an in-flight client tool call — the only case with a
		 *      wedged thread to free. This bounds the blast radius: a silent-but-idle
		 *      editor is left alone.
		 *
		 * Closing routes through `closeConnection` (same reap as WS `close`), which
		 * now emits `message:created` for the synthesized error result, so the
		 * thread resumes on its own. Returns the count force-closed.
		 */
		sweepUnresponsiveConnections(staleMs: number, nowMs: number = Date.now()): number {
			if (!db) return 0;
			let closed = 0;
			// Snapshot: closeConnection mutates `clients`, so don't iterate it live.
			for (const [ws, conn] of [...clients]) {
				if (!conn.heartbeatSeen) continue;
				if (nowMs - conn.lastSeenAt <= staleMs) continue;
				if (!hasInFlightClientToolCallsForConnection(db, conn.connectionId)) continue;
				logger?.warn("client tool connection closed", {
					connectionId: conn.connectionId,
					satelliteRef: satelliteRefOf(conn),
					reason: "heartbeat_timeout",
					lastSeenAt: new Date(conn.lastSeenAt).toISOString(),
				});
				closeConnection(ws, true);
				try {
					ws.close();
				} catch {
					// Socket may already be tearing down; the reap above is what matters.
				}
				closed++;
			}
			return closed;
		},

		registry,
		emitToolCancel,
		hasThreadSubscribers,
	};
}
