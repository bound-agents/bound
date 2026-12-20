import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	acknowledgeToolResultForCall,
	enqueueClientToolCall,
	expireClientToolCallIfInFlight,
	findToolResultByThreadAndCallId,
} from "@bound/core";
import {
	type ClientToolPayload,
	clientResultPayloadSchema,
	errorPayloadSchema,
	injectTraceContext,
	parseJsonSafe,
	type TypedEventEmitter,
	YARD_CLIENT_CALL_ID_PREFIX,
} from "@bound/shared";
import { context } from "@opentelemetry/api";
import {
	catchError,
	filter,
	firstValueFrom,
	type Observable,
	of,
	TimeoutError,
	throwError,
} from "rxjs";
import { findThreadWorkspaceRefString, resolveClientSessionHost } from "./delegation";
import { readDurableResponseEntry } from "./relay-await-helpers";
import { routeRelayRequest, type TopologyRole } from "./relay-router";
import { fromAbortSignal, fromEventBus, pollUntil$ } from "./rx-utils";
import { routeClientToolCall, runSatelliteToSatelliteCopy } from "./satellite-routing";

const POLL_MS = 100;

export interface AwaitableClientToolDeps {
	db: Database;
	eventBus: TypedEventEmitter;
	siteId: string;
	threadId: string;
	toolName: string;
	args: Record<string, unknown>;
	/** Local WS connection, when this process holds the thread's session. */
	connectionId?: string;
	/**
	 * Thread whose client session serves this call, when it differs from
	 * `threadId`. An aux thread has no session of its own; its calls relay to
	 * the parent's session host (#295).
	 */
	sessionThreadId?: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Cluster role, for the durable-relay spoke hub-hop capability gate. */
	topologyRole?: TopologyRole;
}

export interface AwaitableClientToolResult {
	content: string;
	isError: boolean;
}

/**
 * websocket.ts persists client string output as ContentBlock[] JSON. For a
 * text-only result that wire envelope is transport detail, not the guest value:
 * flatten it back to text before resuming Yard. Preserve image/document arrays
 * serialized so Yard's JSON bridge returns structured blocks rather than
 * discarding binary references.
 */
function normalizeClientContent(content: string): string {
	try {
		const parsed = JSON.parse(content) as unknown;
		if (
			Array.isArray(parsed) &&
			parsed.every(
				(block) =>
					block !== null &&
					typeof block === "object" &&
					(block as { type?: unknown }).type === "text" &&
					typeof (block as { text?: unknown }).text === "string",
			)
		) {
			return parsed.map((block) => (block as { text: string }).text).join("\n");
		}
	} catch {
		// Plain text: return unchanged.
	}
	return content;
}

function waitForLocalResult(
	deps: AwaitableClientToolDeps,
	callId: string,
): Promise<AwaitableClientToolResult | null> {
	const read = (): AwaitableClientToolResult | null => {
		const row = findToolResultByThreadAndCallId(deps.db, deps.threadId, callId);
		if (!row) return null;
		return { content: normalizeClientContent(row.content), isError: (row.exit_code ?? 0) !== 0 };
	};
	const existing = read();
	if (existing) return Promise.resolve(existing);

	return awaitPolled(
		deps,
		read,
		fromEventBus(deps.eventBus, "message:created").pipe(
			filter((event) => event.thread_id === deps.threadId),
		),
	);
}

function waitForRemoteResult(
	deps: AwaitableClientToolDeps,
	outboxId: string,
): Promise<AwaitableClientToolResult | null> {
	const read = (): AwaitableClientToolResult | null | undefined => {
		// Consume the winning scalar response row for this request.
		// readDurableResponseEntry claims it under a fresh token and defers the ack
		// to settle(), so we settle() only after taking delivery, matching
		// awaitPlatformRequestResponse's claim → deliver → ack ordering.
		const entry = readDurableResponseEntry(deps.db, outboxId, deps.siteId);
		if (!entry) return undefined;
		if (entry.kind === "client_result") {
			const parsed = parseJsonSafe(clientResultPayloadSchema, entry.payload, entry.kind);
			// A deterministically-unparseable payload is POISON, not a transient
			// fault: leaving it claimed would let a boot-reset return it to pending
			// and re-deliver the same garbage forever until TTL. Match the reference
			// (awaitPlatformRequestResponse settle()s then throws on a parse failure):
			// settle() to consume the row — it was delivered to its only consumer —
			// then surface a parse error immediately rather than hanging until timeout.
			if (!parsed.ok) {
				entry.settle();
				return { content: "Error: malformed client_result payload", isError: true };
			}
			entry.settle();
			return {
				content: normalizeClientContent(parsed.value.content),
				isError: parsed.value.is_error,
			};
		}
		if (entry.kind === "error") {
			const parsed = parseJsonSafe(errorPayloadSchema, entry.payload, entry.kind);
			entry.settle();
			return {
				content: `Error: ${parsed.ok ? parsed.value.error : entry.payload}`,
				isError: true,
			};
		}
		entry.settle();
		return { content: `Error: unexpected relay response kind "${entry.kind}"`, isError: true };
	};

	return awaitPolled(
		deps,
		read,
		fromEventBus(deps.eventBus, "relay:inbox").pipe(filter((event) => event.ref_id === outboxId)),
	);
}

/**
 * Poll `read` every POLL_MS (plus `wake$` triggers) until it yields a result.
 * Resolves null on the deadline or on abort.
 */
function awaitPolled(
	deps: AwaitableClientToolDeps,
	read: () => AwaitableClientToolResult | null | undefined,
	wake$: Observable<unknown>,
): Promise<AwaitableClientToolResult | null> {
	return firstValueFrom(
		pollUntil$(read, {
			pollIntervalMs: POLL_MS,
			timeoutMs: deps.timeoutMs,
			wake$,
			aborted$: fromAbortSignal(deps.signal),
		}).pipe(
			catchError((err) => {
				if (err instanceof TimeoutError) return of(null);
				return throwError(() => err);
			}),
		),
		{ defaultValue: null },
	);
}

/**
 * Execute a client-kind tool as an awaitable operation.
 *
 * Local session: enqueue into the ordinary WS dispatch, await the result row
 * persisted by websocket.ts, then acknowledge its tool-result re-wake because
 * the caller owns continuation inline (Yard/foreground aux).
 *
 * Remote session: relay `client_tool` to the session host and await
 * `client_result`; the consumer uses the same WS dispatch. The consumer is
 * responsible for acknowledging its local result wake after relaying it.
 */
export async function dispatchAwaitableClientTool(
	deps: AwaitableClientToolDeps,
): Promise<AwaitableClientToolResult | null> {
	const callId = `${YARD_CLIENT_CALL_ID_PREFIX}${randomUUID()}`;
	const sessionThreadId = deps.sessionThreadId ?? deps.threadId;
	// #547: a `boundless_*` call runs only on its `target` satellite.
	const route = routeClientToolCall(deps.db, {
		threadIds:
			sessionThreadId === deps.threadId ? [deps.threadId] : [deps.threadId, sessionThreadId],
		localSiteId: deps.siteId,
		toolName: deps.toolName,
		args: deps.args,
	});
	if (route.kind === "error") return { content: route.error, isError: true };
	if (route.kind === "satellite-copy") {
		return runSatelliteToSatelliteCopy(deps.args, (args) =>
			dispatchAwaitableClientTool({ ...deps, args }),
		);
	}
	// #673: a satellite held here but bound to another thread is reached
	// through its own connection.
	const connectionId =
		route.kind === "local" && route.connectionId ? route.connectionId : deps.connectionId;
	if (connectionId && route.kind !== "remote") {
		const entryId = enqueueClientToolCall(
			deps.db,
			deps.threadId,
			{ call_id: callId, tool_name: deps.toolName, arguments: deps.args },
			connectionId,
		);
		deps.eventBus.emit("client_tool_call:created", {
			threadId: deps.threadId,
			callId,
			entryId,
			toolName: deps.toolName,
			arguments: deps.args,
			traceContext: null,
		});
		const result = await waitForLocalResult(deps, callId);
		if (result === null && expireClientToolCallIfInFlight(deps.db, entryId)) {
			// Abort or deadline while the call was queued or running: free its
			// admission slot and stop the client (#315). This side won the
			// expiry, so the WS layer discards any late result.
			deps.eventBus.emit("client_tool_call:cancel", {
				threadId: deps.threadId,
				entryId,
				callId,
				reason: deps.signal?.aborted ? "aborted" : "timeout",
			});
		}
		acknowledgeToolResultForCall(deps.db, deps.threadId, callId);
		return result;
	}

	const sessionHost =
		route.kind === "remote"
			? route.host
			: resolveClientSessionHost(deps.db, sessionThreadId, deps.siteId);
	if (!sessionHost) return null;
	const workspace = findThreadWorkspaceRefString(deps.db, sessionThreadId);
	const payload: ClientToolPayload = {
		thread_id: deps.threadId,
		call_id: callId,
		tool_name: deps.toolName,
		args: deps.args,
		timeout_ms: deps.timeoutMs,
		...(workspace ? { workspace } : {}),
		...(route.kind === "remote" ? { target: route.ref } : {}),
	};
	const dispatchContext = context.active();
	const traceContext = context.with(dispatchContext, () => injectTraceContext());
	const routed = context.with(dispatchContext, () =>
		routeRelayRequest(deps.db, {
			targetSiteId: sessionHost.site_id,
			sourceSiteId: deps.siteId,
			kind: "client_tool",
			payload: JSON.stringify(payload),
			timeoutMs: deps.timeoutMs,
			// Legacy carried no key here; the minted row id is a deterministic,
			// redelivery-stable key (R-DW5/6).
			traceContext: traceContext ? JSON.stringify(traceContext) : undefined,
			topologyRole: deps.topologyRole,
		}),
	);
	if (routed.path === "error") {
		throw new Error(`Failed to relay client tool to session host: ${routed.reason}`);
	}
	return waitForRemoteResult(deps, routed.id);
}
