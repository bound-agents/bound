import type { Database } from "bun:sqlite";
import { recordTurnRelayMetrics } from "@bound/core";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { errorPayloadSchema, parseJsonSafe, resultPayloadSchema } from "@bound/shared";
import {
	catchError,
	defer,
	filter,
	map,
	merge,
	type Observable,
	of,
	race,
	TimeoutError,
	take,
	tap,
	throwError,
	timeout,
} from "rxjs";
import { buildCommandOutput } from "./agent-loop-utils";
import { type DurableResponseEntry, readDurableResponseEntry } from "./relay-await-helpers";
import { type EligibleHost, routeRelayRequest } from "./relay-router";
import { fromEventBus } from "./rx-utils";
import type { TopologyRole } from "./topology";

export interface RelayWaitDeps {
	db: Database;
	eventBus: TypedEventEmitter;
	siteId: string;
	logger: Logger;
	/** Cluster role, for the durable-relay spoke hub-hop capability gate. */
	topologyRole?: TopologyRole;
}

export interface RelayWaitParams {
	outboxEntryId: string;
	toolName: string;
	toolInput: Record<string, unknown>;
	eligibleHosts: EligibleHost[];
	currentHostIndex: number;
	currentTurnId: string | null;
	threadId: string;
}

export interface RelayWaitOptions {
	timeoutMs?: number;
}

/** Per-host wait for a relayed tool call's response when the caller names none. */
export const RELAY_TOOL_WAIT_TIMEOUT_MS = 30_000;

/**
 * Result of a relay wait. `content` is the formatted response text the agent
 * loop will render into the tool_result message; `retriable` propagates the
 * structured retry hint from `ErrorPayload.retriable` so higher layers can
 * decide whether to re-dispatch. Result responses set `retriable=false`;
 * timeouts set `retriable=true` (transient by definition).
 *
 * `definitely_not_executed` is set when the failure source can attest that
 * the target tool DEFINITELY did not run (e.g. hub fast-fail because the
 * target spoke was offline). Lets the agent loop retry safely even for
 * non-idempotent tools. Undefined for ambiguous errors and full timeouts.
 */
export interface RelayWaitResult {
	content: string;
	retriable: boolean;
	definitely_not_executed?: boolean;
	/** The remote command's exit code, when the response was a `result`. */
	exit_code?: number;
}

function formatResponseText(response: { kind: string; payload: string }): RelayWaitResult {
	if (response.kind === "error") {
		const result = parseJsonSafe(errorPayloadSchema, response.payload, response.kind);
		if (!result.ok) {
			return { content: `Remote error: ${response.payload}`, retriable: false };
		}
		return {
			content: `Remote error: ${result.value.error || response.payload}`,
			retriable: result.value.retriable,
			definitely_not_executed: result.value.definitely_not_executed,
		};
	}
	if (response.kind === "result") {
		const result = parseJsonSafe(resultPayloadSchema, response.payload, response.kind);
		if (!result.ok) {
			return { content: `Remote result: ${response.payload}`, retriable: false };
		}
		return {
			content: buildCommandOutput(result.value.stdout, result.value.stderr, result.value.exit_code),
			retriable: false,
			exit_code: result.value.exit_code,
		};
	}
	return { content: `Unknown response kind: ${response.kind}`, retriable: false };
}

/**
 * Response read for one awaiting request. Thin adapter over the shared
 * {@link readDurableResponseEntry} primitive: the exactly-once claim → deliver →
 * ack lifecycle (deferred settle and token fence)
 * lives there and is shared with the two CLI remotePlatformRequest awaiters so
 * no call site hand-rolls its own poll loop. CRITICAL ORDER (claim → deliver →
 * ack): `settle()` is deferred by the Rx pipeline until AFTER the awaiter has
 * received the value (post `take(1)` emission); a crash between delivery and
 * ack boot-resets the durable row to pending and the later duplicate ages out
 * via its 300s TTL → dead_letter → prune — at-least-once with bounded residue,
 * never silent loss.
 */
function readDurableResponse(deps: RelayWaitDeps, refId: string): DurableResponseEntry | null {
	return readDurableResponseEntry(deps.db, refId, deps.siteId);
}

export function createRelayWait$(
	deps: RelayWaitDeps,
	params: RelayWaitParams,
	aborted$: Observable<unknown>,
	options?: RelayWaitOptions,
): Observable<RelayWaitResult> {
	const timeoutMs = options?.timeoutMs ?? RELAY_TOOL_WAIT_TIMEOUT_MS;
	const relayStartTime = Date.now();
	const totalHosts = params.eligibleHosts.length;
	const hosts = params.eligibleHosts.slice(params.currentHostIndex);

	/**
	 * Dispatch the failover tool_call to a later host. Returns null when the
	 * request cannot be routed, in which case the caller skips to the next host.
	 */
	const dispatchFailover = (currentHost: EligibleHost): string | null => {
		const toolPayload = JSON.stringify({
			kind: "tool_call",
			toolName: params.toolName,
			args: params.toolInput,
		});
		try {
			const routed = routeRelayRequest(deps.db, {
				targetSiteId: currentHost.site_id,
				sourceSiteId: deps.siteId,
				kind: "tool_call",
				payload: toolPayload,
				timeoutMs,
				// Legacy carried no key here; the minted row id is a deterministic,
				// redelivery-stable key (R-DW5/6).
				topologyRole: deps.topologyRole,
			});
			if (routed.path === "error") throw new Error(routed.reason);
			return routed.id;
		} catch (error) {
			deps.logger.warn("Failed to write relay outbox entry for failover host", {
				host: currentHost.host_name,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	};

	/**
	 * Wait on one host's response. A TimeoutError stays on the error channel and
	 * is the only signal that advances failover; a response or an abort completes.
	 */
	const attemptHost = (
		currentHost: EligibleHost,
		currentOutboxId: string,
	): Observable<RelayWaitResult> => {
		deps.logger.info("Relay wait", {
			tool: params.toolName,
			host: currentHost.host_name,
		});

		// A durable response row is claimed + delivered + acked exactly once via
		// the token fence.
		const response$ = merge(
			defer(() => of(readDurableResponse(deps, currentOutboxId))),
			fromEventBus(deps.eventBus, "relay:inbox").pipe(
				filter((event) => event.ref_id === currentOutboxId),
				map(() => readDurableResponse(deps, currentOutboxId)),
			),
		).pipe(
			filter((entry): entry is NonNullable<typeof entry> => entry !== null && entry !== undefined),
			take(1),
			timeout(timeoutMs),
			tap(() => {
				const latencyMs = Date.now() - relayStartTime;
				if (params.currentTurnId !== null) {
					try {
						recordTurnRelayMetrics(
							deps.db,
							params.currentTurnId,
							currentHost.host_name,
							latencyMs,
							deps.siteId,
						);
					} catch (error) {
						deps.logger.warn("Failed to record turn relay metrics", {
							threadId: params.threadId,
							turnId: params.currentTurnId,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}),
			// CRITICAL ORDER (claim → deliver → ack): the durable row was CLAIMED in
			// readDurableResponse but its ack (or legacy markProcessed) is deferred to
			// entry.settle(), fired in finalize() below — which runs only AFTER take(1)
			// has emitted the value downstream and completed. A crash between delivery
			// and settle boot-resets the durable row to pending; the redelivered copy
			// finds no subscriber (take(1) done) and ages out via TTL → dead_letter →
			// prune. At-least-once with bounded residue, never silent loss.
			map((entry) => ({ result: formatResponseText(entry), settle: entry.settle })),
			tap({
				next: ({ settle }) => {
					settle();
				},
			}),
			map(({ result }) => result),
		);

		const abort$ = aborted$.pipe(
			take(1),
			tap(() => {
				// Cancel is a directed active request — route it through the same
				// helper as the initial dispatch. The receiving durable-work lane
				// dispatches the cancel row like any request.
				try {
					routeRelayRequest(deps.db, {
						targetSiteId: currentHost.site_id,
						sourceSiteId: deps.siteId,
						kind: "cancel",
						payload: JSON.stringify({}),
						timeoutMs,
						refId: currentOutboxId,
						topologyRole: deps.topologyRole,
					});
				} catch (error) {
					deps.logger.warn("Failed to write relay cancel entry", {
						refId: currentOutboxId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
			map(() => ({
				content: "Cancelled: relay request was cancelled by user",
				retriable: false,
			})),
		);

		return race(response$, abort$);
	};

	// Fold the hosts right-to-left into one lazy chain: each host falls through
	// to `next$` only on TimeoutError. A response (or abort) completes the chain,
	// so later hosts are never dispatched to (#494). The seed re-raises the
	// timeout, which the single outer catchError turns into the exhausted result.
	const exhausted$ = throwError(() => new TimeoutError());
	const failover$ = hosts.reduceRight<Observable<RelayWaitResult>>(
		(next$, currentHost, relativeIndex) =>
			defer(() => {
				const outboxId = relativeIndex === 0 ? params.outboxEntryId : dispatchFailover(currentHost);
				if (outboxId === null) return next$;
				return attemptHost(currentHost, outboxId).pipe(
					catchError((err) => {
						if (err instanceof TimeoutError) return next$;
						return throwError(() => err);
					}),
				);
			}),
		exhausted$,
	);

	return failover$.pipe(
		catchError((err) => {
			if (!(err instanceof TimeoutError)) return throwError(() => err);
			return of<RelayWaitResult>({
				content: `Timeout: all ${totalHosts} eligible host(s) did not respond within ${timeoutMs}ms`,
				retriable: true,
			});
		}),
	);
}
