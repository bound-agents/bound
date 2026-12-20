import type { Database } from "bun:sqlite";
import {
	acknowledgeDurableWork,
	claimDurableWorkByIds,
	readDurableResponseByRefId,
} from "@bound/core";
import { parseJsonSafe, resultPayloadSchema } from "@bound/shared";
import { firstValueFrom, TimeoutError } from "rxjs";
import { pollUntil$ } from "./rx-utils";

/**
 * The winning scalar response for one awaiting request, adapted to a common
 * `{ id, kind, payload, settle }` shape. `settle()` retires the row: a durable
 * response row was claimed under a fresh token here, so `settle()` acks it to
 * `consumed`. The token-fenced lifecycle makes delivery exactly-once even if a
 * redelivered transfer produced a second (fenced-away) copy.
 */
export interface DurableResponseEntry {
	id: string;
	kind: string;
	payload: string;
	settle: () => void;
}

/**
 * Read one awaiting request's scalar response. Returns the winning
 * durable_work response row targeted at self (or LOCAL_WORK_TARGET) for `refId`,
 * or null when none has landed yet.
 *
 * CRITICAL ORDER (claim → deliver → ack): a durable row is CLAIMED under a
 * fresh token here, but its ack is DEFERRED to `settle()` — the caller must
 * invoke `settle()` only AFTER it has taken delivery of the value. A crash
 * between delivery and ack boot-resets the durable row to pending; the later
 * duplicate ages out via its TTL → dead_letter → prune (at-least-once with
 * bounded residue, never silent loss). A lost claim race (another reader took
 * the row) returns null: that reader delivers it.
 *
 * This is the shared primitive behind {@link createRelayWait$}'s
 * `readDurableResponse` and the two CLI remotePlatformRequest awaiters — the same
 * exactly-once lifecycle, so no call site hand-rolls its own poll loop.
 */
export function readDurableResponseEntry(
	db: Database,
	refId: string,
	ownSiteId: string,
): DurableResponseEntry | null {
	const durable = readDurableResponseByRefId(db, refId, ownSiteId);
	if (!durable) return null;
	const claimed = claimDurableWorkByIds(db, [durable.id], durable.target_site_id);
	const row = claimed[0];
	// Lost the claim race (another reader took it) — treat as not-yet-available;
	// the winning reader delivers it.
	if (!row?.claim_token) return null;
	const token = row.claim_token;
	return {
		id: row.id,
		kind: row.kind,
		payload: row.payload,
		// Deferred token-fenced ack: fires only after the awaiter receives the value.
		settle: () => acknowledgeDurableWork(db, row.id, token),
	};
}

interface PlatformResponseAwaitDeps {
	db: Database;
	siteId: string;
}

/**
 * Await a scalar `platform_request` response, polling durable_work response
 * rows until `deadline`. Resolves with
 * the parsed `stdout` (the platform tool's JSON result), rejects with the
 * remote error on a `kind === "error"` row, or throws a timeout when no
 * response lands before `deadline`. The exactly-once consume lifecycle
 * (claim → parse → ack) mirrors {@link readDurableResponseEntry}.
 */
export async function awaitPlatformRequestResponse(
	deps: PlatformResponseAwaitDeps,
	refId: string,
	options: { deadline: number; targetSiteId: string; pollIntervalMs?: number },
): Promise<unknown> {
	const pollIntervalMs = options.pollIntervalMs ?? 200;
	const timeoutError = () =>
		new Error(`Timeout waiting for platform_request response from ${options.targetSiteId}`);
	const timeoutMs = options.deadline - Date.now();
	if (timeoutMs <= 0) throw timeoutError();
	const read = (): ScalarResponseOutcome | null => {
		const entry = readDurableResponseEntry(deps.db, refId, deps.siteId);
		return entry ? settleScalarResponse(entry) : null;
	};
	let outcome: ScalarResponseOutcome;
	try {
		outcome = await firstValueFrom(pollUntil$(read, { pollIntervalMs, timeoutMs }));
	} catch (error) {
		if (error instanceof TimeoutError) throw timeoutError();
		throw error;
	}
	if (!outcome.ok) throw outcome.error;
	return outcome.value;
}

/** The outcome of consuming one scalar `platform_request`-shaped response. */
export type ScalarResponseOutcome = { ok: true; value: unknown } | { ok: false; error: Error };

/**
 * Deliver then retire one claimed scalar response: extract the resolution or
 * rejection, then `settle()` exactly once regardless of the outcome.
 */
function settleScalarResponse(entry: DurableResponseEntry): ScalarResponseOutcome {
	if (entry.kind === "error") {
		entry.settle();
		let message = entry.payload;
		try {
			message = (JSON.parse(entry.payload) as { error?: string }).error ?? entry.payload;
		} catch {
			// Keep the raw payload as the message.
		}
		return { ok: false, error: new Error(message) };
	}
	const parsed = parseJsonSafe(resultPayloadSchema, entry.payload, "platform_request result");
	entry.settle();
	if (!parsed.ok) {
		return { ok: false, error: new Error(`Invalid platform_request response: ${parsed.error}`) };
	}
	try {
		return { ok: true, value: JSON.parse(parsed.value.stdout) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
	}
}

/**
 * Keeps claiming scalar responses for requests whose foreground await already
 * gave up. A tracked request is polled until its response lands (claimed, acked
 * to `consumed`, and handed to `onSettled`) or its `deadline` passes, after
 * which the id is forgotten; nothing outlives its deadline. One shared timer
 * serves every tracked id and stops while the set is empty.
 */
export interface LateResponseTracker {
	track(
		refId: string,
		options: { deadline: number; onSettled: (outcome: ScalarResponseOutcome) => void },
	): void;
	/** Number of ids still tracked. */
	size(): number;
	/** Run one poll pass now (tests and the shared timer). */
	poll(): void;
	stop(): void;
}

export function createLateResponseTracker(
	deps: PlatformResponseAwaitDeps,
	options: { pollIntervalMs?: number; now?: () => number } = {},
): LateResponseTracker {
	const pollIntervalMs = options.pollIntervalMs ?? 250;
	const now = options.now ?? Date.now;
	const tracked = new Map<
		string,
		{ deadline: number; onSettled: (outcome: ScalarResponseOutcome) => void }
	>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const stopTimer = () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	};

	const poll = () => {
		const at = now();
		for (const [refId, entry] of tracked) {
			let response: DurableResponseEntry | null = null;
			try {
				response = readDurableResponseEntry(deps.db, refId, deps.siteId);
			} catch {
				// A transient read failure retries on the next pass until the deadline.
			}
			if (response) {
				tracked.delete(refId);
				const outcome = settleScalarResponse(response);
				try {
					entry.onSettled(outcome);
				} catch {
					// A throwing consumer must not stall the other tracked ids.
				}
				continue;
			}
			if (at >= entry.deadline) tracked.delete(refId);
		}
		if (tracked.size === 0) stopTimer();
	};

	return {
		track(refId, opts) {
			tracked.set(refId, opts);
			if (!timer) {
				timer = setInterval(poll, pollIntervalMs);
				(timer as { unref?: () => void }).unref?.();
			}
		},
		size: () => tracked.size,
		poll,
		stop() {
			tracked.clear();
			stopTimer();
		},
	};
}
