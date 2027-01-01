import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	acknowledgeDurableWork,
	claimDurableWorkByIds,
	readDurableResponsesByStreamId,
} from "@bound/core";
import {
	type InferenceRequestPayload,
	isModelOutputChunk,
	LLMError,
	LLMRefusalError,
	type RouteRequest,
	type StreamChunk,
	type StreamChunkPayload,
} from "@bound/llm";
import {
	classifyRouteError,
	getLlmRetryAfterMs,
	InferenceModalityMismatchError,
	type RouteErrorClassification,
} from "@bound/loop";
import type { ErrorPayload, Logger, TypedEventEmitter } from "@bound/shared";
import {
	errorPayloadSchema,
	gateRemoteEffort,
	getTraceExporter,
	injectTraceContext,
	parseJsonSafe,
	parseJsonUntyped,
	reExportSpans,
	type SerializedSpan,
} from "@bound/shared";
import {
	asyncScheduler,
	catchError,
	concat,
	defer,
	EMPTY,
	filter,
	finalize,
	from,
	interval,
	merge,
	mergeMap,
	Observable,
	type SchedulerLike,
	scan,
	startWith,
	TimeoutError,
	takeUntil,
	takeWhile,
	tap,
	throwError,
	timeout,
	timer,
} from "rxjs";
import { splitInferenceRequest } from "./inference-request-parts";
import { type EligibleHost, relayHostRouteKey, routeRelayRequest } from "./relay-router";
import { fromEventBus } from "./rx-utils";
import { logSlowStep } from "./slow-step";
import type { TopologyRole } from "./topology";

export interface RelayStreamDeps {
	db: Database;
	eventBus: TypedEventEmitter;
	siteId: string;
	logger: Logger;
	maxPayloadBytes?: number;
	/** Cluster role, for the durable-relay spoke hub-hop capability gate. */
	topologyRole?: TopologyRole;
}

export interface RelayStreamOptions {
	/** Scheduler task ID for local diagnostic correlation only. */
	taskId?: string;
	wakeupMessageId?: string;
	pollIntervalMs?: number;
	/**
	 * Per-chunk inactivity timeout: max gap allowed *between* chunks once the
	 * stream is live. Heartbeats emitted by the source during extended thinking
	 * count as chunks and reset this, so it stays generous.
	 */
	perHostTimeoutMs?: number;
	/**
	 * First-token timeout: max wait for the first real model chunk from a target.
	 * Source heartbeats reset the inactivity timeout but do not satisfy this
	 * deadline, so a live backend that makes no progress fails over promptly.
	 */
	firstTokenTimeoutMs?: number;
	/**
	 * How long a detached drain keeps polling for a `trace_data` batch the
	 * remote publishes after the stream's terminal row. Bounded and detached:
	 * it never delays user-visible completion.
	 */
	lateTraceDrainMs?: number;
	/**
	 * How long to keep retrying the last candidate host while it restarts (#1075):
	 * it answered `executor shutting down` before any output, so the same request
	 * can run once the new daemon is up. Another candidate host is always tried
	 * first.
	 */
	hostRestartWaitMs?: number;
	/** Delay between retries while {@link hostRestartWaitMs} runs. */
	hostRestartRetryMs?: number;
	/**
	 * Called before each host is contacted; returns the payload to send it. Lets
	 * the caller drop message text that was edited while an earlier host ran.
	 */
	refreshPayload?: () => Promise<InferenceRequestPayload>;
	scheduler?: SchedulerLike;
}

const POLL_INTERVAL_MS = 500;
const LATE_TRACE_DRAIN_MS = 60_000;
/**
 * How many poll intervals a missing seq may stay missing before the consumer
 * skips it. The window is measured in elapsed time on the stream's scheduler,
 * never in scan ticks: every delivered row also raises a relay:inbox event, so
 * a burst of heartbeat rows landing ahead of a late output row would otherwise
 * exhaust a tick-counted window in milliseconds and drop that output (#575).
 */
const MAX_GAP_CYCLES = 6;

interface BufferedChunk {
	payload: StreamChunkPayload;
	// Deferred consumer: the durable ack (token-fenced) or legacy markProcessed for
	// the row this seq came from. Invoked ONLY after this seq's chunks are emitted
	// downstream (claim → deliver → ack), so a crash between delivery and ack
	// boot-resets the row and the re-fold is absorbed by seq-dedup below.
	settle: () => void;
}

interface ScanOutput {
	buffer: Map<number, BufferedChunk>;
	nextExpectedSeq: number;
	gapCyclesWaited: number;
	/** Scheduler time the current seq gap opened; null while delivery is contiguous. */
	gapOpenedAt: number | null;
	streamEndSeq: number | null;
	streamEndConsumed: boolean;
	firstChunkReceived: boolean;
	hostStartTime: number;
	chunksToEmit: StreamChunk[];
	// Settle callbacks whose rows were emitted (or terminally consumed) THIS tick,
	// invoked by the pipeline AFTER the tick's chunks are emitted downstream.
	settlesToRun: Array<() => void>;
	activity: boolean;
	traceConsumed: boolean;
	done: boolean;
	error: Error | null;
}

/**
 * Deliver a remote error downstream, then run the error row's settle callbacks.
 * `subscriber.error()` propagates synchronously through the operator chain to
 * the consumer, so the token-fenced ack lands strictly after delivery. When the
 * consumer has already gone away this inner observable is never subscribed, so
 * an undelivered error is never acknowledged.
 */
function errorThenSettle(error: Error, settles: Array<() => void>): Observable<never> {
	return new Observable<never>((subscriber) => {
		subscriber.error(error);
		for (const settle of settles) settle();
	});
}

/**
 * Rebuild the executor's error from a relayed error payload. When the executor
 * attached typed provider metadata, reconstruct an LLMError so rate-limit
 * classification and auto-parking see the original `statusCode` / `resetsAt`
 * (absolute epoch-ms, used as-is). Peers that send no metadata yield a plain
 * Error, as before.
 */
export function remoteInferenceError(
	payload: Partial<
		Pick<
			ErrorPayload,
			| "error"
			| "code"
			| "provider"
			| "status_code"
			| "retry_after_ms"
			| "resets_at"
			| "wording_ignored"
			| "declined"
		>
	>,
): Error {
	const message = payload.error || "Remote inference error";
	if (payload.code === "inference_modality_mismatch") {
		return new InferenceModalityMismatchError(message);
	}
	if (payload.declined) {
		return new LLMRefusalError(
			message,
			payload.provider ?? "remote",
			{ ...payload.declined },
			payload.status_code,
		);
	}
	const hasMetadata =
		payload.provider !== undefined ||
		payload.status_code !== undefined ||
		payload.retry_after_ms !== undefined ||
		payload.resets_at !== undefined;
	if (!hasMetadata) return new Error(message);
	return new LLMError(
		message,
		payload.provider ?? "remote",
		payload.status_code,
		undefined,
		payload.retry_after_ms,
		payload.resets_at,
		payload.wording_ignored,
	);
}

/** Executor-side message for an inference stream stopped by executor shutdown (#510). */
const EXECUTOR_SHUTDOWN_ERROR = "executor shutting down";
/** Executor-side prefix when the target host has no local backend for the model (#511). */
const MODEL_NOT_AVAILABLE_PREFIX = "Model not available on this host";

/**
 * Remote errors that say nothing about the request itself, only about the host
 * that received it, so another eligible host may serve the same request:
 *   - the executor shut down mid-stream (`executor shutting down`, #510);
 *   - the host has no local backend for the model right now (#511), e.g. a
 *     reload window; older executors flag this `retriable: false`, so it is
 *     matched by message;
 *   - any other executor-retriable error carrying no provider metadata
 *     (transport-level failures such as unresolved context segments).
 * Provider errors (typed status/provider metadata) stay terminal so rate-limit
 * classification and auto-parking see them on the error channel unchanged.
 */
const hostFailoverErrors = new WeakSet<Error>();
/** Remote `executor shutting down`: the host is draining or stopping for a restart. */
const hostRestartErrors = new WeakSet<Error>();
/** Remote `Model not available on this host`. */
const modelMissingErrors = new WeakSet<Error>();

const HOST_RESTART_WAIT_MS = 180_000;
const HOST_RESTART_RETRY_MS = 2_000;

function isHostScopedRemoteError(payload: {
	error: string;
	retriable: boolean;
	provider?: string;
	status_code?: number;
}): boolean {
	if (payload.error === EXECUTOR_SHUTDOWN_ERROR) return true;
	if (payload.error.startsWith(MODEL_NOT_AVAILABLE_PREFIX)) return true;
	return payload.retriable && payload.provider === undefined && payload.status_code === undefined;
}

/** True when a host attempt's error may advance failover to the next host. */
function isRelayHostFailoverError(err: unknown): boolean {
	return err instanceof Error && hostFailoverErrors.has(err);
}

/**
 * What a failed relay stream attempted before its terminal error: the route key
 * of every host it dispatched to (in order), and whether ANY host delivered a
 * model chunk downstream first. The loop host uses this to exclude exactly the
 * routes this attempt consumed from its per-turn failover walk, and to refuse a
 * cross-route replay once output reached the caller.
 */
export interface RelayAttemptInfo {
	attemptedRouteKeys: string[];
	delivered: boolean;
	/**
	 * True when the terminal error is the all-hosts-timed-out exhaustion: every
	 * dispatched host already spent its own deadline, so retrying the same
	 * candidate list only repeats them.
	 */
	exhausted: boolean;
	/** One outcome per failed attempt, in dispatch order (#684). */
	outcomes: RelayRouteOutcome[];
}

/**
 * How one remote route attempt of a relay stream failed. A stream can walk
 * several routes before its terminal error; each keeps its own cause, error
 * class, and provider reset so the loop host never attributes the last
 * route's error (or the first route's label) to every route it consumed.
 */
export interface RelayRouteOutcome {
	routeKey: string;
	routeId?: string;
	siteId: string;
	hostName: string;
	streamId: string;
	stage: "before-response" | "before-output-after-activity" | "after-output";
	error: Error;
	errorKind: RouteErrorClassification;
	/** Wait until the provider-reported reset, re-based on this host's clock. */
	retryAfterMs?: number;
	resetsAt?: number;
	/** Whether this attempt delivered a model chunk downstream before failing. */
	delivered: boolean;
	/**
	 * The host was restarting (#1075): it refused while draining, or had no model
	 * yet right after the restart. Says nothing about the route's own health.
	 */
	hostRestarting?: boolean;
}

/**
 * Caller-owned record of a relay stream's served route. The stream resets the
 * route fields and `failedAttempts` on each subscription, sets the route
 * fields when an attempt delivers its first model chunk, and appends every
 * failed attempt, so a stream that succeeds on its second route still reports
 * the first route's failure.
 */
export interface RelayMetadataRef {
	hostName?: string;
	firstChunkLatencyMs?: number;
	routeKey?: string;
	routeId?: string;
	failedAttempts?: RelayRouteOutcome[];
	/**
	 * Seqs the consumer skipped after the gap window expired (#575). A skipped
	 * seq's chunks never reached the caller, so an empty turn with skipped seqs
	 * is relay loss, not a provider empty completion.
	 */
	skippedSeqs?: number[];
}

const exhaustionErrors = new WeakSet<object>();

const relayAttemptInfo = new WeakMap<object, RelayAttemptInfo>();

/** The attempt record attached to a relay stream's terminal error, if any. */
export function getRelayAttemptInfo(err: unknown): RelayAttemptInfo | undefined {
	return typeof err === "object" && err !== null ? relayAttemptInfo.get(err) : undefined;
}

function toError(err: unknown): Error {
	return err instanceof Error ? err : new Error(String(err));
}

function outcomeResetFields(err: unknown): { retryAfterMs?: number; resetsAt?: number } {
	const resetsAt = err instanceof LLMError ? err.resetsAt : undefined;
	if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) {
		return { retryAfterMs: Math.max(0, resetsAt - Date.now()), resetsAt };
	}
	const retryAfterMs = getLlmRetryAfterMs(err);
	return retryAfterMs !== undefined ? { retryAfterMs } : {};
}

/**
 * Per-route outcomes for a relay stream's terminal error. An error without an
 * outcome record (a peer path that attached none) attributes itself to every
 * route the stream consumed, or to every candidate when nothing was recorded.
 */
export function getRelayRouteOutcomes(
	err: unknown,
	hosts: ReadonlyArray<Pick<EligibleHost, "routeId" | "site_id" | "host_name">>,
): RelayRouteOutcome[] {
	const info = getRelayAttemptInfo(err);
	if (info && info.outcomes.length > 0) return info.outcomes;
	const keys = info?.attemptedRouteKeys ?? hosts.map(relayHostRouteKey);
	const error = toError(err);
	return keys.map((routeKey) => {
		const host = hosts.find((candidate) => relayHostRouteKey(candidate) === routeKey);
		return {
			routeKey,
			...(host?.routeId ? { routeId: host.routeId } : {}),
			siteId: host?.site_id ?? "",
			hostName: host?.host_name ?? "",
			streamId: "",
			stage: info?.delivered ? "after-output" : "before-response",
			error,
			errorKind: classifyRouteError(err),
			...outcomeResetFields(err),
			delivered: info?.delivered ?? false,
		};
	});
}

/**
 * The routes a failed relay stream used up, for the caller to exclude when it
 * resolves again. A route refused only because its host was restarting (#1075) is
 * not used up: a later candidate waited out the restart, so the route may serve
 * now. When the stream ended on such a refusal the wait itself ran out, and every
 * attempted route counts, so each new resolution excludes at least one more route.
 */
export function consumedRelayRouteKeys(
	err: unknown,
	hosts: ReadonlyArray<Pick<EligibleHost, "routeId" | "site_id" | "host_name">>,
): string[] {
	const info = getRelayAttemptInfo(err);
	const attempted = info?.attemptedRouteKeys ?? hosts.map(relayHostRouteKey);
	const outcomes = info?.outcomes ?? [];
	if (outcomes.at(-1)?.hostRestarting) return attempted;
	const failed = new Set(outcomes.filter((o) => !o.hostRestarting).map((o) => o.routeKey));
	const restarting = new Set(outcomes.filter((o) => o.hostRestarting).map((o) => o.routeKey));
	return attempted.filter((key) => failed.has(key) || !restarting.has(key));
}

/**
 * Record each failed relay attempt against this host's health for that remote
 * route, with the attempt's own error class and provider reset (#684, #720).
 * An attempt that delivered output and a request-scoped 413 are not route
 * failures.
 */
export function recordRemoteRouteOutcomes(
	request: Pick<RouteRequest, "recordRouteFailure">,
	outcomes: ReadonlyArray<RelayRouteOutcome>,
): void {
	for (const outcome of outcomes) {
		if (outcome.delivered || outcome.errorKind === "payload_too_large") continue;
		if (outcome.hostRestarting) continue;
		if (outcome.error instanceof LLMRefusalError) continue;
		request.recordRouteFailure(outcome.routeKey, {
			errorKind: outcome.errorKind,
			...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
		});
	}
}

/** The route key whose attempt delivered a relay's output, or null when unknown. */
export function servedRelayRouteKey(
	hosts: ReadonlyArray<EligibleHost>,
	ref: RelayMetadataRef,
): string | null {
	if (ref.routeKey !== undefined) return ref.routeKey;
	if (ref.hostName === undefined) return null;
	const served = hosts.find((host) => host.host_name === ref.hostName);
	return served ? relayHostRouteKey(served) : null;
}

export { relayHostRouteKey } from "./relay-router";

/** Re-export a claimed trace_data payload; unparseable payloads are retired unexported. */
function reExportTracePayload(deps: RelayStreamDeps, payload: string, kind: string): void {
	const spanResult = parseJsonUntyped(payload, kind);
	if (spanResult.ok) {
		reExportSpans(spanResult.value as SerializedSpan[], getTraceExporter(), deps.logger);
	}
}

/**
 * Claim, re-export, and token-fenced-ack any pending trace_data rows for the
 * stream. Returns true when at least one batch was consumed.
 */
function drainTraceRowsOnce(deps: RelayStreamDeps, streamId: string): boolean {
	const traceIds = readDurableResponsesByStreamId(deps.db, streamId, deps.siteId)
		.filter((row) => row.kind === "trace_data")
		.map((row) => row.id);
	let consumed = false;
	for (const claimed of claimDurableWorkByIds(deps.db, traceIds, deps.siteId)) {
		if (!claimed.claim_token) continue;
		reExportTracePayload(deps, claimed.payload, claimed.kind);
		acknowledgeDurableWork(deps.db, claimed.id, claimed.claim_token);
		consumed = true;
	}
	return consumed;
}

/**
 * The remote publishes trace_data from its `finally`, after the terminal
 * stream_end/error row, so the stream's own poller has usually stopped by the
 * time it lands. Poll for it on a detached subscription — bounded by
 * `windowMs`, ended by the first consumed batch (one trace_data per request) —
 * so optional telemetry never holds user-visible completion open.
 */
function startLateTraceDrain(
	deps: RelayStreamDeps,
	streamId: string,
	pollIntervalMs: number,
	windowMs: number,
	scheduler?: SchedulerLike,
): void {
	merge(
		interval(pollIntervalMs, scheduler),
		fromEventBus(deps.eventBus, "relay:inbox").pipe(
			filter((event) => (event as Record<string, unknown>).stream_id === streamId),
		),
	)
		.pipe(
			startWith(0),
			takeUntil(timer(windowMs, scheduler)),
			takeWhile(() => !drainTraceRowsOnce(deps, streamId)),
		)
		.subscribe({
			error: (error) =>
				deps.logger.warn("RELAY_STREAM: late trace drain failed", {
					streamId,
					error: error instanceof Error ? error.message : String(error),
				}),
		});
}

const RELAY_ACTIVITY = Symbol("relay-activity");
type RelayEmission = StreamChunk | typeof RELAY_ACTIVITY;

function createStreamReducer(
	deps: RelayStreamDeps,
	streamId: string,
	host: EligibleHost,
	relayMetadataRef: RelayMetadataRef | undefined,
	gapWindowMs: number,
	now: () => number,
): (state: ScanOutput, tick: unknown) => ScanOutput {
	return (state, _tick) => {
		if (state.done || state.error) return state;

		const next: ScanOutput = {
			...state,
			buffer: new Map(state.buffer),
			chunksToEmit: [],
			settlesToRun: [],
			activity: false,
		};

		// Fold the pending durable response rows targeted at self for this
		// stream_id, adapted to a { id, kind, payload, settle } shape for the
		// seq-dedup / gap-skip logic below. CRITICAL ORDER (claim → deliver →
		// ack): a durable row is CLAIMED under a fresh token now, but its ack is
		// DEFERRED to settle() — invoked only after this seq's chunks are emitted
		// downstream. A crash between emission and ack boot-resets the row → the
		// re-fold is absorbed by the seq-dedup below (any seq < nextExpectedSeq is
		// suppressed), so a late ack is harmless while an early ack would be lossy.
		type UnionEntry = { id: string; kind: string; payload: string; settle: () => void };
		const unionEntries: UnionEntry[] = [];
		for (const durable of readDurableResponsesByStreamId(deps.db, streamId, deps.siteId)) {
			// Claim the exact target of the row (peer-addressed or loopback).
			const claimed = claimDurableWorkByIds(deps.db, [durable.id], durable.target_site_id)[0];
			if (!claimed?.claim_token) continue; // lost the race; a later tick re-reads
			const token = claimed.claim_token;
			unionEntries.push({
				id: claimed.id,
				kind: claimed.kind,
				payload: claimed.payload,
				settle: () => acknowledgeDurableWork(deps.db, claimed.id, token),
			});
		}

		// Handle trace_data responses (AC5.4) BEFORE the error branch: every row for
		// this stream was claimed above, and the late-trace drain only reads pending
		// rows, so a trace claimed in the error tick must be consumed here or it is
		// stranded and dead-lettered. A batch landing after the terminal row is
		// picked up by startLateTraceDrain instead.
		const traceDataEntry = unionEntries.find((e) => e.kind === "trace_data");
		if (traceDataEntry) {
			reExportTracePayload(deps, traceDataEntry.payload, traceDataEntry.kind);
			next.traceConsumed = true;
			// trace_data is fire-and-forget (no downstream chunk emission); its re-export
			// happens here, so settling it this tick keeps claim → deliver → ack order.
			next.settlesToRun.push(traceDataEntry.settle);
		}

		const errorEntry = unionEntries.find((e) => e.kind === "error");
		if (errorEntry) {
			const errResult = parseJsonSafe(errorPayloadSchema, errorEntry.payload, errorEntry.kind);
			// The error is delivered downstream as a thrown Error in mergeMap; settle
			// only after that emission (queued into settlesToRun, run post-emission).
			next.settlesToRun.push(errorEntry.settle);
			if (!errResult.ok) {
				next.error = new Error(`Invalid remote inference error response (stream ${streamId})`);
			} else {
				next.error = remoteInferenceError(errResult.value);
				if (
					!(next.error instanceof InferenceModalityMismatchError) &&
					isHostScopedRemoteError(errResult.value)
				) {
					hostFailoverErrors.add(next.error);
					if (errResult.value.error === EXECUTOR_SHUTDOWN_ERROR) hostRestartErrors.add(next.error);
					if (errResult.value.error.startsWith(MODEL_NOT_AVAILABLE_PREFIX)) {
						modelMissingErrors.add(next.error);
					}
				}
			}
			return next;
		}

		const streamEndEntry = unionEntries.find((e) => e.kind === "stream_end");
		const chunkEntries = unionEntries.filter((e) => e.kind === "stream_chunk");

		for (const entry of [...chunkEntries, ...(streamEndEntry ? [streamEndEntry] : [])]) {
			const chunkResult = parseJsonUntyped(entry.payload, entry.kind);
			if (!chunkResult.ok) {
				// Unparseable row: retire it now (its content is discarded, so there is
				// no downstream emission to order the ack after).
				next.settlesToRun.push(entry.settle);
				continue;
			}
			const chunkPayload = chunkResult.value as StreamChunkPayload;
			if (typeof chunkPayload.seq !== "number" || !Array.isArray(chunkPayload.chunks)) {
				next.settlesToRun.push(entry.settle);
				continue;
			}
			// A valid envelope proves liveness and resets only the inactivity clock.
			next.activity = true;
			if (!next.firstChunkReceived) {
				next.firstChunkReceived = true;
				const firstChunkLatencyMs = Date.now() - next.hostStartTime;
				if (relayMetadataRef) {
					relayMetadataRef.hostName = host.host_name;
					relayMetadataRef.firstChunkLatencyMs = firstChunkLatencyMs;
				}
				deps.logger.info("RELAY_STREAM: first response activity", {
					streamId,
					targetSiteId: host.site_id,
					latencyMs: firstChunkLatencyMs,
				});
			}
			if (next.buffer.has(chunkPayload.seq)) {
				// Duplicate seq already buffered (or already emitted via a prior tick):
				// retire this copy without re-buffering. seq-dedup keeps output clean.
				next.settlesToRun.push(entry.settle);
			} else {
				// Carry the row's settle WITH its payload: it fires only when this seq's
				// chunks are emitted downstream (or skipped by the gap logic), never before.
				next.buffer.set(chunkPayload.seq, { payload: chunkPayload, settle: entry.settle });
			}
			if (entry.kind === "stream_end") {
				next.streamEndSeq = chunkPayload.seq;
			}
		}

		while (next.buffer.has(next.nextExpectedSeq)) {
			// biome-ignore lint/style/noNonNullAssertion: checked with buffer.has() above
			const buffered = next.buffer.get(next.nextExpectedSeq)!;
			const chunkPayload = buffered.payload;
			next.buffer.delete(next.nextExpectedSeq);
			next.nextExpectedSeq++;

			next.chunksToEmit.push(...chunkPayload.chunks);

			// This seq's chunks are now queued for downstream emission this tick, so its
			// row may be acked — but only AFTER the pipeline emits chunksToEmit. Queue
			// the settle; the pipeline runs it post-emission (claim → deliver → ack).
			next.settlesToRun.push(buffered.settle);

			if (next.streamEndSeq !== null && next.nextExpectedSeq > next.streamEndSeq) {
				next.streamEndConsumed = true;
			}
			next.gapCyclesWaited = 0;
			next.gapOpenedAt = null;
		}

		if (next.streamEndConsumed && next.buffer.size === 0) {
			next.done = true;
			return next;
		}

		if (next.buffer.size > 0) {
			next.gapCyclesWaited++;
			next.gapOpenedAt ??= now();
			if (now() - next.gapOpenedAt >= gapWindowMs) {
				const sortedSeqs = Array.from(next.buffer.keys()).sort((a, b) => a - b);
				const lowestBuffered = sortedSeqs[0];
				deps.logger.warn("RELAY_STREAM: seq gap detected, skipping", {
					streamId,
					expectedSeq: next.nextExpectedSeq,
					bufferedSeqs: sortedSeqs,
					gapMs: now() - next.gapOpenedAt,
				});
				if (lowestBuffered < next.nextExpectedSeq) {
					for (const seq of sortedSeqs) {
						if (seq < next.nextExpectedSeq) {
							// biome-ignore lint/style/noNonNullAssertion: seq came from buffer.keys()
							const dropped = next.buffer.get(seq)!;
							// Skipped-behind seq: its content is discarded, so there is no
							// emission to order its ack after — retire it now so the row does
							// not linger pending and re-fold forever.
							next.settlesToRun.push(dropped.settle);
							next.buffer.delete(seq);
						}
					}
				} else {
					if (relayMetadataRef) {
						const skipped = relayMetadataRef.skippedSeqs ?? [];
						for (let seq = next.nextExpectedSeq; seq < lowestBuffered; seq++) skipped.push(seq);
						relayMetadataRef.skippedSeqs = skipped;
					}
					next.nextExpectedSeq = lowestBuffered;
				}
				next.gapCyclesWaited = 0;
				next.gapOpenedAt = null;
			}
		}

		return next;
	};
}

/**
 * The payload for one destination route. Its advertised id selects the exact
 * backend on the executor. `payload.effort` carries the ORIGINAL
 * requested effort; it is gated independently against each host's own
 * advertisement (§5.6) right before that attempt is serialized, so a failover
 * never inherits a value clamped for an earlier host. A think-tool route or one
 * without a reasoning advertisement gets no `effort` field at all — an older
 * executor forwards `payload.effort` to its driver ungated.
 */
function payloadForHost(
	payload: InferenceRequestPayload,
	host: EligibleHost,
): InferenceRequestPayload {
	const effort = gateRemoteEffort(payload.effort, host);
	return { ...payload, route_id: host.routeId, effort };
}

export function createRelayStream$(
	deps: RelayStreamDeps,
	payload: InferenceRequestPayload,
	eligibleHosts: EligibleHost[],
	aborted$: Observable<unknown>,
	relayMetadataRef?: RelayMetadataRef,
	options?: RelayStreamOptions,
): Observable<StreamChunk> {
	const pollIntervalMs = options?.pollIntervalMs ?? POLL_INTERVAL_MS;
	const perHostTimeoutMs = options?.perHostTimeoutMs ?? 300_000;
	const firstTokenTimeoutMs = options?.firstTokenTimeoutMs ?? 60_000;
	const hostRestartWaitMs = options?.hostRestartWaitMs ?? HOST_RESTART_WAIT_MS;
	const hostRestartRetryMs = options?.hostRestartRetryMs ?? HOST_RESTART_RETRY_MS;
	const clock = () => (options?.scheduler ?? asyncScheduler).now();

	/**
	 * One attempt against one host. Dispatch happens on subscribe (the caller
	 * wraps this in defer()), so a host is only contacted once every earlier host
	 * has failed over. A TimeoutError — or a host-scoped remote error before any
	 * chunk reached downstream — stays on the error channel and advances failover.
	 * Completion means the host succeeded. `attempt.delivered` records whether
	 * this host already emitted a model chunk downstream (no safe retry after).
	 */
	const attemptHost = (
		payload: InferenceRequestPayload,
		host: EligibleHost,
		attempt: { delivered: boolean; receivedActivity: boolean },
		streamId: string,
	): Observable<StreamChunk> => {
		const correlation = {
			streamId,
			threadId: payload.threadId,
			taskId: options?.taskId,
			wakeupMessageId: options?.wakeupMessageId,
			targetSiteId: host.site_id,
			routeKey: relayHostRouteKey(host),
		};
		const log = (step: string, startedAt: number) =>
			logSlowStep(deps.logger, "RELAY_STREAM: slow enqueue step", step, startedAt, correlation);
		let startedAt = performance.now();
		const serializedPayload = JSON.stringify(payloadForHost(payload, host));
		const traceContext = injectTraceContext();
		const maxPayloadBytes = deps.maxPayloadBytes ?? 2 * 1024 * 1024;
		const serializedBytes = new TextEncoder().encode(serializedPayload).byteLength;
		log("serialize-payload", startedAt);
		startedAt = performance.now();
		const requestId = randomUUID();
		const requestParts =
			serializedBytes <= maxPayloadBytes
				? null
				: splitInferenceRequest(serializedPayload, requestId, maxPayloadBytes);
		log("split-request", startedAt);
		startedAt = performance.now();
		// Multi-part inference REQUESTs (payload exceeds the transport ceiling)
		// route each part through the router (part-scoped keys) for reassembly on
		// the receiver. Stream chunks ride back by stream_id through the consumer
		// below.
		let outboxEntry: { id: string };
		if (requestParts) {
			// One clock read for the whole part set: the receiver's envelope check
			// requires every sibling to carry the same expires_at.
			const partsNow = new Date();
			const partIds = requestParts.map((part) => {
				const routed = routeRelayRequest(deps.db, {
					targetSiteId: host.site_id,
					sourceSiteId: deps.siteId,
					kind: "inference_part",
					payload: JSON.stringify(part),
					timeoutMs: perHostTimeoutMs,
					refId: requestId,
					// Verbatim #254 key: part-scoped so a redelivered part transfer dedupes.
					idempotencyKey: `inference-part:${requestId}:${part.index}`,
					streamId,
					traceContext: traceContext ? JSON.stringify(traceContext) : undefined,
					now: partsNow,
					topologyRole: deps.topologyRole,
				});
				if (routed.path === "error") throw new Error(routed.reason);
				return routed.id;
			});
			outboxEntry = { id: partIds[0] };
		} else {
			const routed = routeRelayRequest(deps.db, {
				targetSiteId: host.site_id,
				sourceSiteId: deps.siteId,
				kind: "inference",
				payload: serializedPayload,
				timeoutMs: perHostTimeoutMs,
				// Verbatim #254 key: inference-stream:<streamId>.
				idempotencyKey: `inference-stream:${streamId}`,
				streamId,
				traceContext: traceContext ? JSON.stringify(traceContext) : undefined,
				topologyRole: deps.topologyRole,
			});
			if (routed.path === "error") throw new Error(routed.reason);
			outboxEntry = { id: routed.id };
		}
		log("route-and-insert-spool", startedAt);
		const logicalRequestId = requestParts ? requestId : outboxEntry.id;

		deps.logger.info("RELAY_STREAM: request enqueued", {
			...correlation,
			requestId: logicalRequestId,
			partCount: requestParts?.length ?? 1,
		});

		let hostSucceeded = false;
		const hostStartTime = Date.now();

		const initialState: ScanOutput = {
			buffer: new Map(),
			nextExpectedSeq: 0,
			gapCyclesWaited: 0,
			gapOpenedAt: null,
			streamEndSeq: null,
			streamEndConsumed: false,
			firstChunkReceived: false,
			hostStartTime,
			chunksToEmit: [],
			settlesToRun: [],
			activity: false,
			traceConsumed: false,
			done: false,
			error: null,
		};

		const pollInterval$ = timer(0, pollIntervalMs, options?.scheduler);
		const inboxEvents$ = fromEventBus(deps.eventBus, "relay:inbox").pipe(
			filter((event) => (event as Record<string, unknown>).stream_id === streamId),
		);

		const relayEmissions$ = merge(pollInterval$, inboxEvents$).pipe(
			scan(
				createStreamReducer(
					deps,
					streamId,
					host,
					relayMetadataRef,
					MAX_GAP_CYCLES * pollIntervalMs,
					() => (options?.scheduler ?? asyncScheduler).now(),
				),
				initialState,
			),
			takeWhile((s) => !s.done && !s.error, true),
			tap((s) => {
				attempt.receivedActivity = s.firstChunkReceived;
				if (s.done) hostSucceeded = true;
				// A remote terminal (stream_end or error) means the remote's `finally`
				// may still publish trace_data. Cancelled/timed-out streams never reach
				// here, so they start no drain.
				if ((s.done || s.error) && !s.traceConsumed) {
					startLateTraceDrain(
						deps,
						streamId,
						pollIntervalMs,
						options?.lateTraceDrainMs ?? LATE_TRACE_DRAIN_MS,
						options?.scheduler,
					);
				}
			}),
			mergeMap((s): Observable<RelayEmission> => {
				const err = s.error;
				const settles = s.settlesToRun;
				if (err) {
					// CRITICAL ORDER (claim → deliver → ack): deliver the error downstream,
					// then settle the error row. concat() cannot do this — it advances on
					// completion, never on error — so the error is delivered synchronously
					// through the subscriber and the token-fenced ack runs after it returns.
					return errorThenSettle(err, settles);
				}
				const emissions: RelayEmission[] = s.activity
					? [RELAY_ACTIVITY, ...s.chunksToEmit]
					: [...s.chunksToEmit];
				// CRITICAL ORDER (claim → deliver → ack): emit this tick's chunks FIRST,
				// then run each emitted row's settle in a trailing defer() — so the durable
				// ack (or legacy markProcessed) lands only after the chunk content has been
				// delivered downstream. A crash between emission and settle boot-resets the
				// row → re-fold → seq-dedup (nextExpectedSeq guard) suppresses the replay.
				return concat(
					from(emissions),
					defer(() => {
						for (const settle of settles) settle();
						return EMPTY;
					}),
				);
			}),
			// Per-chunk inactivity clock: heartbeats (RELAY_ACTIVITY) reset this,
			// so a live backend mid-thinking is never falsely failed over.
			timeout({ each: perHostTimeoutMs }),
		);

		return relayEmissions$.pipe(
			// Heartbeats and empty deltas reset inactivity above, but are not model
			// progress. Keep the first-token clock armed until real output (#768).
			filter(
				(value): value is StreamChunk =>
					value !== RELAY_ACTIVITY && (value.type === "error" || isModelOutputChunk(value)),
			),
			tap((chunk) => {
				if (chunk.type === "error") return;
				if (!attempt.delivered) {
					deps.logger.info("RELAY_STREAM: first model chunk", correlation);
					// The route that delivers output is the route that serves the turn.
					if (relayMetadataRef) {
						relayMetadataRef.hostName = host.host_name;
						relayMetadataRef.routeKey = relayHostRouteKey(host);
						if (host.routeId) relayMetadataRef.routeId = host.routeId;
					}
				}
				attempt.delivered = true;
			}),
			timeout({ first: firstTokenTimeoutMs }),
			finalize(() => {
				if (!hostSucceeded) {
					// Cancel is a directed active request — route it through the same
					// helper as the initial dispatch. The receiving durable-work lane
					// dispatches the cancel row like any request.
					try {
						routeRelayRequest(deps.db, {
							targetSiteId: host.site_id,
							sourceSiteId: deps.siteId,
							kind: "cancel",
							payload: JSON.stringify({}),
							timeoutMs: 30_000,
							refId: logicalRequestId,
							traceContext: traceContext ? JSON.stringify(traceContext) : undefined,
							topologyRole: deps.topologyRole,
						});
					} catch (error) {
						deps.logger.warn("Failed to write relay cancel entry", {
							streamId,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}),
		);
	};

	// Keep attempt state subscription-local. Route candidates are not necessarily
	// distinct hosts; the destination site ID, not the route key, counts hosts.
	return defer(() => {
		const attemptedRouteKeys: string[] = [];
		const outcomes: RelayRouteOutcome[] = [];
		const timeouts: Array<{ siteId: string; streamId: string }> = [];
		let anyDelivered = false;
		// Set when the last candidate host first answered that it is restarting.
		let restartWaitStartedAt: number | null = null;
		if (relayMetadataRef) {
			delete relayMetadataRef.routeKey;
			delete relayMetadataRef.routeId;
			relayMetadataRef.failedAttempts = [];
			delete relayMetadataRef.skippedSeqs;
		}
		const recordOutcome = (outcome: RelayRouteOutcome) => {
			outcomes.push(outcome);
			relayMetadataRef?.failedAttempts?.push(outcome);
		};
		const exhausted$ = throwError(() => {
			const hostCount = new Set(timeouts.map(({ siteId }) => siteId)).size;
			const detail =
				timeouts.length === 0
					? "no eligible routes"
					: `${timeouts.length} route attempt(s) across ${hostCount} distinct host(s) timed out (streams: ${timeouts.map(({ streamId }) => streamId).join(", ")})`;
			const earlierFailures = attemptedRouteKeys.length - timeouts.length;
			const err = new Error(
				`Remote inference failed: ${detail}${earlierFailures ? `; ${earlierFailures} earlier route attempt(s) failed without timing out` : ""}`,
			);
			exhaustionErrors.add(err);
			return err;
		});
		const refreshPayload = options?.refreshPayload;
		const failover$ = eligibleHosts.reduceRight<Observable<StreamChunk>>(
			(next$, host, hostIndex) => {
				const attempt$ = (hostPayload: InferenceRequestPayload): Observable<StreamChunk> => {
					const streamId = randomUUID();
					const routeKey = relayHostRouteKey(host);
					const attempt = { delivered: false, receivedActivity: false };
					attemptedRouteKeys.push(routeKey);
					// defer(): a synchronous dispatch failure (typed routing error) is
					// still this route's outcome.
					return defer(() => attemptHost(hostPayload, host, attempt, streamId)).pipe(
						catchError((err) => {
							if (attempt.delivered) anyDelivered = true;
							const nextHostAvailable = hostIndex + 1 < eligibleHosts.length;
							const correlation = {
								streamId,
								targetSiteId: host.site_id,
								routeKey,
								nextRouteAvailable: nextHostAvailable,
							};
							const stage = attempt.delivered
								? ("after-output" as const)
								: attempt.receivedActivity
									? ("before-output-after-activity" as const)
									: ("before-response" as const);
							const outcome = (cause: unknown): RelayRouteOutcome => ({
								routeKey,
								...(host.routeId ? { routeId: host.routeId } : {}),
								siteId: host.site_id,
								hostName: host.host_name,
								streamId,
								stage,
								error: toError(cause),
								errorKind: classifyRouteError(cause),
								...outcomeResetFields(cause),
								delivered: attempt.delivered,
							});
							if (err instanceof TimeoutError) {
								deps.logger.warn("RELAY_STREAM: attempt timed out", { ...correlation, stage });
								if (attempt.delivered) {
									// The host stalled after its output reached the caller:
									// another host would replay it. End the stream here.
									const stalled = new Error(
										`Remote inference stalled on host ${host.host_name} after streaming output (timed out; stream ${streamId})`,
									);
									recordOutcome(outcome(stalled));
									throw stalled;
								}
								recordOutcome(
									outcome(
										new Error(
											`Remote inference timed out ${stage} (host ${host.host_name}, stream ${streamId})`,
										),
									),
								);
								timeouts.push({ siteId: host.site_id, streamId });
								return next$;
							}
							// A host restarting for an upgrade (#1075): another host serves the
							// request now; with none left, the request is sent again, refreshed, until
							// the new daemon is up. Right after the restart its model list may
							// still be loading, so `Model not available` keeps the wait going.
							const hostRestarting =
								!attempt.delivered &&
								err instanceof Error &&
								(hostRestartErrors.has(err) ||
									(restartWaitStartedAt !== null && modelMissingErrors.has(err)));
							if (hostRestarting && !nextHostAvailable) {
								restartWaitStartedAt ??= clock();
								if (clock() - restartWaitStartedAt < hostRestartWaitMs) {
									deps.logger.info("RELAY_STREAM: host restarting, retrying", correlation);
									return timer(hostRestartRetryMs, options?.scheduler).pipe(mergeMap(() => send$));
								}
							}
							recordOutcome({ ...outcome(err), ...(hostRestarting ? { hostRestarting } : {}) });
							if (!isRelayHostFailoverError(err) || attempt.delivered || !nextHostAvailable) {
								throw err;
							}
							deps.logger.warn("RELAY_STREAM: host-scoped error, failing over", correlation);
							return next$;
						}),
					);
				};
				// Every send refreshes first, resends during a restart wait included, so text
				// redacted while waiting is not sent. A failed refresh is a local fault, so it
				// is never this route's outcome.
				const send$: Observable<StreamChunk> = defer(() =>
					refreshPayload ? from(refreshPayload()).pipe(mergeMap(attempt$)) : attempt$(payload),
				);
				return send$;
			},
			exhausted$,
		);

		// Abort on the OUTER chain: it tears down the live host attempt (whose
		// finalize sends the cancel) and completes the whole stream, so an abort can
		// never look like host completion and advance to the next host. A terminal
		// error carries the attempt record (getRelayAttemptInfo) so the loop host can
		// exclude exactly these routes, record each route's own outcome, and never
		// replay after delivered output.
		return failover$.pipe(
			catchError((err: unknown) => {
				if (typeof err === "object" && err !== null) {
					relayAttemptInfo.set(err, {
						attemptedRouteKeys: [...attemptedRouteKeys],
						delivered: anyDelivered,
						exhausted: exhaustionErrors.has(err),
						outcomes: [...outcomes],
					});
				}
				return throwError(() => err);
			}),
		);
	}).pipe(takeUntil(aborted$));
}
