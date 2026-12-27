type ToolCancelReason = "thread_canceled" | "dispatch_expired" | "session_reset";

export type EmitToolCancel = (
	entries: Array<{ event_payload: string | null; claimed_by: string | null; message_id: string }>,
	threadId: string,
	reason: ToolCancelReason,
) => void;

/**
 * Stop the run live on a thread on this host, and say whether there was one (#987).
 * `backgroundTool` is true when the `agent:cancel` after it stops a background tool.
 */
export type CancelLiveRun = (threadId: string) => { run: boolean; backgroundTool: boolean };

/** Tell the parent of a cancelled background aux, unless it has the result already (#993). */
export type ReportCancelledErrand = (threadId: string) => void;

export type RequestConsistency = (
	tables: string[],
) => Promise<Map<string, { count: number; pks: string[] }>>;

/**
 * Minimal view of the agent's span tracker, so this package does not import
 * `@bound/agent`; the implementation lives in
 * `packages/agent/src/handle-message-tracker.ts`.
 */
export interface HandleMessageTracker {
	closeDispatch(callId: string, status?: "ok" | "error", reason?: string): void;
}

/**
 * Outcome of the operator sync reconnect (#377). `ok` results mirror
 * `WsSyncClient.forceReconnect`: `cycling` (open socket closing, dials at once),
 * `dialing` (no socket existed; backoff cancelled), `in_progress` (a dial or a
 * forced cycle is already under way, so nothing new started). Failures name why
 * no reconnect was attempted.
 */
export type SyncReconnectOutcome =
	| { ok: true; result: "cycling" | "dialing" | "in_progress" }
	| { ok: false; reason: "hub_role" | "no_client" | "stopped"; message: string };

export type ForceSyncReconnect = () => SyncReconnectOutcome;

/** Result of the operator `models.dev` refresh (#372). */
export interface ModelsDevRefreshResult {
	status: "updated" | "not-modified" | "error" | "disabled" | "stopped";
	fetchedAt: string | null;
	notReady: string[];
	/**
	 * Outcome of the catalog resolve → gate → apply → advertise pass the
	 * refresh awaited. A failure means `notReady` may describe stale readiness.
	 */
	catalogPass: { ok: true } | { ok: false; error: string };
}

export type RefreshModelsDev = () => Promise<ModelsDevRefreshResult>;
