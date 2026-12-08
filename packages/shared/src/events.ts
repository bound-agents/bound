import type { AdvisoryChangedEvent } from "./advisory-events.js";
import type { ElicitationAction, PendingMcpElicitation } from "./mcp-elicitation.js";
import type { WsStreamChunk } from "./relay-schemas.js";
import type {
	ContextDebugInfo,
	Message,
	RelayKind,
	StatusForwardPayload,
	YardExecutionEvent,
} from "./types.js";

export interface EventMap {
	"message:created": { message: Message; thread_id: string; trace_context?: string };
	/** Emitted after a local agent loop run to push the new assistant message to
	 *  WebSocket clients without re-triggering the agent loop handler. */
	"message:broadcast": { message: Message; thread_id: string };
	"task:triggered": { task_id: string; trigger: string };
	"task:completed": { task_id: string; result: string | null };
	/**
	 * A task row's status as last applied on this host. The sync transport emits
	 * it when it applies a replicated `tasks` row, so a host that did not run the
	 * task still learns when it stopped running (#351).
	 */
	"task:status": { task_id: string; status: string; thread_id: string | null };
	"file:changed": { path: string; operation: "created" | "modified" | "deleted" };
	"alert:created": { message: Message; thread_id: string };
	"agent:cancel": { thread_id: string };
	"status:forward": StatusForwardPayload;
	"context:debug": { thread_id: string; turn_id: string; debug: ContextDebugInfo };
	"notify:enqueued": { thread_id: string };
	"model:fallback": {
		requested_model: string;
		fallback_model: string;
		thread_id: string;
		task_id?: string;
		reason: string;
	};
	/**
	 * A classified model refusal (R-RT21, 2026-11-21-model-routing.md
	 * §7.4). Emitted for EVERY classified refusal, independent of HTTP error-rate
	 * monitoring, so refusal volume is observable on its own axis.
	 */
	"llm:refusal": {
		thread_id: string;
		task_id?: string;
		model: string;
		route_id: string | null;
		vendor: string;
		category: string | null;
		substitutable: boolean;
	};
	/**
	 * The outcome of a refusal-fallback walk (R-RT21). Emitted once per
	 * substitution attempt chain: whether a substitute served the turn, which
	 * model, and whether an endpoint-bound credit was redeemed. Paired with
	 * `llm:refusal`, independent of HTTP error metrics.
	 */
	"llm:fallback": {
		thread_id: string;
		task_id?: string;
		refused_model: string;
		/** The substitute logical model that served the turn, or null when none did. */
		substitute_model: string | null;
		/** Whether an endpoint-bound fallback credit was redeemed inline. */
		credit_redeemed: boolean;
		/** Resolved policy mode that governed the walk. */
		policy_mode: "auto" | "never" | "custom";
	};
	/**
	 * #387: a turn hit a usage limit on the only route serving its model and was
	 * parked until the provider-reported reset. A one-shot deferred resume task
	 * (`resume_task_id`) re-runs the thread at `resume_at`; a new user message,
	 * model switch, or thread cancel supersedes it.
	 */
	"llm:rate_limit_parked": {
		thread_id: string;
		task_id?: string;
		model: string;
		route_id: string | null;
		/** ISO instant the provider reported the limit resets. */
		resets_at: string;
		/** ISO instant the resume task fires (`resets_at` plus jitter). */
		resume_at: string;
		resume_task_id: string;
	};
	/** #387: a parked turn resumed, or a newer run / cancel superseded its resume. */
	"llm:rate_limit_park_cleared": {
		thread_id: string;
		reason: "resumed" | "superseded" | "cancelled";
		cancelled_task_ids: string[];
	};
	"changelog:written": { hlc: string; tableName: string; siteId: string };
	/** Emitted after a NEW durable_work row is committed (never on INSERT-OR-IGNORE
	 *  no-ops), so the transport can push a peer-targeted spool transfer immediately
	 *  (R-DW10/R-DW11). */
	"durable_work:written": { id: string; target_site_id: string };
	"relay:inbox": { ref_id?: string; stream_id?: string; kind: RelayKind };
	"client_tool_call:created": {
		threadId: string;
		callId: string;
		entryId: string;
		toolName: string;
		arguments: Record<string, unknown>;
		/**
		 * W3C trace context carrier captured at emit time on the agent-loop side.
		 * Captured at emit because event-bus listeners run outside the emitter's
		 * OTel context, so the WS handler cannot recover the active span itself.
		 * Forwarded verbatim into the `tool:call` WS frame as `trace_context`.
		 */
		traceContext?: Record<string, string> | null;
	};
	/**
	 * A nested aux loop gave up waiting on a client tool call it already
	 * expired (#278). The WS layer sends `tool:cancel` to the executing client;
	 * the aux loop has written the call's single result itself.
	 */
	"client_tool_call:cancel": {
		threadId: string;
		entryId: string;
		callId: string;
		reason: "timeout" | "aborted";
	};
	/**
	 * The session host held a client tool call in its per-connection FIFO
	 * queue because the connection was at its in-flight cap (#315). Emitted
	 * synchronously inside the `client_tool_call:created` dispatch.
	 */
	"client_tool_call:queued": {
		threadId: string;
		callId: string;
		entryId: string;
		connectionId: string;
	};
	/**
	 * The session host sent `tool:call` for this entry to the client (#315).
	 * Waiters start their execution clock here, not at enqueue.
	 */
	"client_tool_call:dispatched": {
		threadId: string;
		callId: string;
		entryId: string;
		connectionId: string;
	};
	"stream:chunk": { thread_id: string; chunk: WsStreamChunk };
	/** An aux invocation created its child thread and is now executing. */
	"aux:started": {
		thread_id: string;
		parent_thread_id: string;
		agent_name: string;
		/** The invoking `aux` tool_use id; anchors the live card to its persisted call. */
		call_id?: string;
		/** True for `background: true` invocations; the parent loop keeps running. */
		background?: boolean;
	};
	"aux:completed": { thread_id: string; parent_thread_id: string; call_id?: string };
	"yard:execution": YardExecutionEvent;
	"connector:event": {
		trigger_key: string;
		task_id: string;
		handle_id: string;
		batch_size: number;
	};
	"connector:handle_synced": { handle_id: string; server_name: string };
	/**
	 * An advisory was created, changed status, or was soft-deleted (#343).
	 * Emitted after commit by the local advisory helpers and by the sync
	 * transport when it applies a synced advisory row.
	 */
	"advisory:changed": AdvisoryChangedEvent;
	/**
	 * Number of background (deferred, #76) tool calls currently in flight on a
	 * thread. Recomputed from `messages` on every change rather than incremented,
	 * so a client that missed a frame resyncs to truth on the next event.
	 */
	"background:count": { thread_id: string; count: number };
	/**
	 * An in-flight MCP tool call received a `notifications/progress` update
	 * (#521). Ephemeral: forwarded to the thread's live subscribers, never
	 * persisted.
	 */
	"mcp:progress": {
		thread_id: string;
		server: string;
		tool: string;
		progress: number;
		total?: number;
		message?: string;
	};
	/**
	 * An MCP server's `elicitation/create` request was queued for the operator,
	 * or a queued one settled (#525). Ephemeral: the broker holds pending
	 * elicitations in memory only.
	 */
	"mcp:elicitation":
		| { kind: "created"; elicitation: PendingMcpElicitation }
		| { kind: "resolved"; id: string; action: ElicitationAction };
}
