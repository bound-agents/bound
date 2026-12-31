import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	acknowledgeToolResultForCall,
	enqueueClientToolCall,
	expireClientToolCallIfInFlight,
	findToolResultByThreadAndCallId,
} from "@bound/core";
import {
	BMS_STATION_REF,
	type ClientToolPayload,
	clientResultPayloadSchema,
	errorPayloadSchema,
	injectTraceContext,
	parseJsonSafe,
	SATELLITE_TRANSFER_PATH_PREFIX,
	type SatelliteTransferPayload,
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
import {
	type ClientToolRoute,
	routeClientToolCall,
	runSatelliteToSatelliteCopy,
} from "./satellite-routing";
import { requestSatelliteTransfer } from "./satellite-transfer";

const POLL_MS = 100;

/**
 * Local client call rows whose awaiter is running in this process: every call
 * dispatched through `dispatchAwaitableClientTool` on a local connection,
 * whether a background tool run, a yard call or a leg of a satellite copy
 * started it. The awaiter times the call itself (its `timeoutMs`), so the TTL
 * reaper must not expire the row while it waits, even after the thread's loop
 * has ended its turn and its session looks dead. A restart empties the set and
 * boot recovery expires the rows, so none outlives its awaiter.
 */
const inlineAwaitedEntryIds = new Set<string>();

/** Client call row ids an in-process awaiter is still timing. */
export function listInlineAwaitedClientCallEntryIds(): string[] {
	return [...inlineAwaitedEntryIds];
}

export interface AwaitableClientToolDeps {
	db: Database;
	eventBus: TypedEventEmitter;
	siteId: string;
	threadId: string;
	toolName: string;
	args: Record<string, unknown>;
	/** Id of the model's tool call this serves, so redacting that call finds the queued copy (#958). */
	originCallId?: string;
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

async function dispatchCrossDaemonCopy(
	deps: AwaitableClientToolDeps,
	route: Extract<ClientToolRoute, { kind: "satellite-copy" }>,
	{ sourceSiteId, targetSiteId }: NonNullable<typeof route.transfer>,
): Promise<AwaitableClientToolResult> {
	const { source_path: sourcePath, target_path: targetPath } = deps.args;
	if (
		typeof sourcePath !== "string" ||
		!sourcePath ||
		typeof targetPath !== "string" ||
		!targetPath
	) {
		return { content: "Error: boundless_copy requires source_path and target_path", isError: true };
	}
	const id = randomUUID();
	const staging = `${SATELLITE_TRANSFER_PATH_PREFIX}${id}`;
	const deadline = Date.now() + Math.min(deps.timeoutMs, 4 * 60_000);
	const send = (site: string, request: SatelliteTransferPayload) =>
		requestSatelliteTransfer(deps, site, request, deadline);
	const hop = async (args: Record<string, unknown>, host: string) => {
		deps.signal?.throwIfAborted();
		const timeoutMs = deadline - Date.now();
		if (timeoutMs <= 0) throw new Error("Copy deadline expired before satellite dispatch");
		return dispatchAwaitableClientTool(
			{ ...deps, args: { ...args, transfer_deadline_ms: deadline }, timeoutMs },
			host,
		);
	};
	let sourceRequested = false;
	let targetRequested = false;
	let phase = "reserving source staging";
	try {
		deps.signal?.throwIfAborted();
		sourceRequested = true;
		await send(sourceSiteId, { op: "reserve", id, deadline_ms: deadline });
		phase = `reading ${route.source}:${sourcePath}`;
		const first = await hop(
			{
				source: route.source,
				source_path: sourcePath,
				target: BMS_STATION_REF,
				target_path: staging,
			},
			sourceSiteId,
		);
		if (!first) throw new Error("Source satellite did not answer");
		if (first.isError) return first;
		phase = "relaying staged bytes";
		const { data } = await send(sourceSiteId, { op: "read", id, deadline_ms: deadline });
		if (data === undefined) throw new Error("Source staging response did not contain bytes");
		targetRequested = true;
		await send(targetSiteId, { op: "write", id, deadline_ms: deadline, data });
		phase = `writing ${route.target}:${targetPath}`;
		const second = await hop(
			{
				source: BMS_STATION_REF,
				source_path: staging,
				target: route.target,
				target_path: targetPath,
			},
			targetSiteId,
		);
		if (!second) throw new Error("Target satellite did not answer; destination state is unknown");
		return second.isError
			? second
			: {
					content: `${first.content}\n${second.content}\nCopied ${route.source}:${sourcePath} to ${route.target}:${targetPath} via the cluster relay.`,
					isError: false,
				};
	} catch (error) {
		return {
			content: `Error: boundless_copy: ${phase}: ${error instanceof Error ? error.message : String(error)}`,
			isError: true,
		};
	} finally {
		// Do not reuse the cancellation signal. Expiry also reclaims a stage when
		// a disconnected holder cannot receive this best-effort drop.
		const clean = (site: string) =>
			requestSatelliteTransfer(
				{ db: deps.db, siteId: deps.siteId, topologyRole: deps.topologyRole },
				site,
				{ op: "drop", id },
				Date.now() + 2_000,
			);
		await Promise.allSettled([
			...(sourceRequested ? [clean(sourceSiteId)] : []),
			...(targetRequested ? [clean(targetSiteId)] : []),
		]);
	}
}

/**
 * Execute a client-kind tool as an awaitable operation.
 *
 * Local session: enqueue into the ordinary WS dispatch, await the result row
 * persisted by websocket.ts. The call is `inline_owned`: this caller owns
 * continuation (Yard, a background tool run), so its result queues no wake and
 * its run never holds back the thread's own results (#947).
 *
 * Remote session: relay `client_tool` to the session host and await
 * `client_result`; the consumer uses the same WS dispatch. The consumer is
 * responsible for acknowledging its local result wake after relaying it.
 */
export async function dispatchAwaitableClientTool(
	deps: AwaitableClientToolDeps,
	/** Internal copy hop: do not send a staged leg to a different holding daemon. */
	expectedSiteId?: string,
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
	if (expectedSiteId !== undefined) {
		const actual =
			route.kind === "local"
				? deps.siteId
				: route.kind === "remote"
					? route.host.site_id
					: undefined;
		if (actual !== expectedSiteId)
			return {
				content: "Error: boundless_copy: satellite changed its holding daemon",
				isError: true,
			};
	}
	if (route.kind === "satellite-copy") {
		if (route.transfer) return dispatchCrossDaemonCopy(deps, route, route.transfer);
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
			{ inlineOwned: true, originCallId: deps.originCallId },
		);
		inlineAwaitedEntryIds.add(entryId);
		try {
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
		} finally {
			inlineAwaitedEntryIds.delete(entryId);
		}
	}

	const sessionSiteId =
		route.kind === "remote"
			? route.host.site_id
			: route.kind === "local"
				? deps.siteId
				: resolveClientSessionHost(deps.db, sessionThreadId, deps.siteId)?.site_id;
	if (!sessionSiteId) return null;
	const workspace = findThreadWorkspaceRefString(deps.db, sessionThreadId);
	const payload: ClientToolPayload = {
		thread_id: deps.threadId,
		call_id: callId,
		tool_name: deps.toolName,
		args: deps.args,
		timeout_ms: deps.timeoutMs,
		...(workspace ? { workspace } : {}),
		...(route.kind === "remote" || route.kind === "local" ? { target: route.ref } : {}),
	};
	const dispatchContext = context.active();
	const traceContext = context.with(dispatchContext, () => injectTraceContext());
	const routed = context.with(dispatchContext, () =>
		routeRelayRequest(deps.db, {
			targetSiteId: sessionSiteId,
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
