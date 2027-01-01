import type { Database } from "bun:sqlite";
import { withTx } from "./change-log";
import { claimDurableWorkByIds, LOCAL_WORK_TARGET } from "./durable-work";
import {
	acceptExternalWakeAnswer,
	type ExternalWakeAnswer,
	type ExternalWakeAnswerLogger,
	readExternalWakeSend,
} from "./external-wake-sends";
import { noteExternalTurnInterrupted } from "./external-wake-turns";
import { isHostFresh, PLATFORM_HOST_STALE_THRESHOLD_MS } from "./platform-routing";
import { findClusterConfigValueByKey } from "./repositories/cluster-config";
import {
	listPendingExternalWakeAnswers,
	listUnansweredMessageWakes,
} from "./repositories/durable-work";
import { findHostRoutingRowById, findHostSiteIdByName } from "./repositories/hosts";
import { findMessageById, REDACTED_CONTENT } from "./repositories/messages";

/** R-ET171: longest wait for the final message named in an answer to arrive by sync. */
export const EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS = 10 * 60 * 1000;

/**
 * Step 6 (R-ET37), starting host: claim every pending `result`/`error` row
 * addressed to this host whose `ref_id` names a sent-wake record, and pass each
 * to {@link acceptExternalWakeAnswer}. Responses whose `ref_id` has no record
 * (every native awaiter's outbox ID) are never read, so no existing waiter loses
 * its row. A row another reader already claimed is skipped. `wakeId` limits the
 * pass to one wake. Runs on `relay:inbox` and at relay-processor start, for
 * answers stored while no process listened.
 */
export function consumeExternalWakeAnswers(
	db: Database,
	siteId: string,
	logger: ExternalWakeAnswerLogger,
	wakeId?: string,
): ExternalWakeAnswer[] {
	// An answer this host wrote to itself (source and route host are one) is addressed
	// to LOCAL_WORK_TARGET, so both targets are read.
	const targets = siteId === LOCAL_WORK_TARGET ? [siteId] : [siteId, LOCAL_WORK_TARGET];
	return targets.flatMap((target) => {
		const ids = listPendingExternalWakeAnswers(db, target, wakeId).map((row) => row.id);
		if (ids.length === 0) return [];
		return claimDurableWorkByIds(db, ids, target).map((row) =>
			acceptExternalWakeAnswer(db, row, siteId, logger),
		);
	});
}

/** The synced final message named by an answer, read at wait time (never a stored copy). */
export type ExternalWakeFinalMessage =
	| { state: "none" }
	| { state: "present"; id: string; text: string }
	| { state: "redacted"; id: string }
	| { state: "deleted"; id: string };

export type ExternalWakeWaitOutcome =
	| {
			outcome: "result";
			turnId: string | null;
			status: string | null;
			message: ExternalWakeFinalMessage;
	  }
	| { outcome: "failed" | "refused" | "stale" | "erased" | "not_accepted" | "stopped" }
	| { outcome: "interrupted" }
	| { outcome: "aborted" };

export interface ExternalWakeWaitOptions {
	/** False once the route's leader is no longer live under the election's staleness rule (R-ET72). */
	leaderLive: () => boolean;
	signal?: AbortSignal;
	pollMs?: number;
	/** How long to wait for the final message to sync after the answer arrived (R-ET171). */
	messageWaitMs?: number;
}

/** States the waiter may still settle as interrupted: no answer has been accepted. */
const INTERRUPTIBLE = new Set(["queued", "sending", "accepted", "uncertain"]);

/**
 * R-ET82: CAS the record from `from` to `interrupted` and write the R-ET168
 * notice in the same transaction (same ID and text as the route host's, so the
 * synced thread holds one). False when another writer moved the record first
 * (the caller reads it again). A `queued` record settled here is dead-lettered by
 * the next begin (settled entries are never sent).
 */
function interruptExternalWake(
	db: Database,
	wakeId: string,
	from: string,
	siteId: string,
): boolean {
	return withTx(
		db,
		() => {
			const now = new Date().toISOString();
			const entry = db
				.query<{ thread_id: string }, [string, string, string]>(
					`UPDATE external_wake_sends SET state = 'interrupted', transfer_token = NULL, modified_at = ?
					 WHERE wake_id = ? AND state = ? RETURNING thread_id`,
				)
				.get(now, wakeId, from);
			if (!entry) return false;
			noteExternalTurnInterrupted(db, entry.thread_id, wakeId, siteId, now);
			return true;
		},
		{ immediate: true },
	);
}

/** A pass later than this multiple of the interval judges no host (leader election's late-poll rule). */
const LATE_PASS_MULTIPLE = 1.5;

/**
 * Step 6 (R-ET37, R-ET82), starting host: settle message-turn records that can
 * no longer be answered. Message turns have no waiter and no time limit, so a
 * record in `sending`/`accepted` is interrupted only when its route host is gone
 * under the host staleness rule (`hosts.modified_at` older than
 * PLATFORM_HOST_STALE_THRESHOLD_MS, the rule leader election and routing use),
 * and only on an on-time pass after this sweep has watched for one threshold, so
 * a restart here or a late pass (sleep, blocked loop) never reads an unsynced
 * heartbeat as a dead host. An `uncertain` record is interrupted at any pass.
 * Pending answers for the wake are consumed first. Nothing is ever sent or
 * redirected. With no message-turn record a pass is one indexed read.
 */
export class ExternalWakeMessageSweep {
	readonly intervalMs: number;
	private firstRunAt: number | null = null;
	private lastRunAt: number | null = null;

	constructor(
		private readonly db: Database,
		private readonly siteId: string,
		private readonly logger: ExternalWakeAnswerLogger,
		private readonly staleMs: number = PLATFORM_HOST_STALE_THRESHOLD_MS,
	) {
		this.intervalMs = Math.floor(staleMs / 3);
	}

	/** One pass; returns how many records it interrupted. */
	run(now: number = Date.now()): number {
		const previous = this.lastRunAt;
		this.lastRunAt = now;
		this.firstRunAt ??= now;
		// A late pass (sleep, blocked loop) restarts the watching period: rows written
		// while this host was not looking may not have synced yet.
		const late = previous !== null && now - previous > this.intervalMs * LATE_PASS_MULTIPLE;
		if (late) this.firstRunAt = now;
		const records = listUnansweredMessageWakes(this.db);
		if (records.length === 0) return 0;
		// This host's own view is stale while the hub's row is (it cannot reach the hub,
		// so no heartbeat arrives): judge nothing, and start a full watching period again
		// at the first pass whose view is fresh.
		if (!this.viewFresh(now)) this.firstRunAt = null;
		const judge =
			previous !== null &&
			!late &&
			this.firstRunAt !== null &&
			now - this.firstRunAt >= this.staleMs;
		let interrupted = 0;
		for (const { wake_id } of records) {
			consumeExternalWakeAnswers(this.db, this.siteId, this.logger, wake_id);
			const entry = readExternalWakeSend(this.db, wake_id);
			if (!entry || !INTERRUPTIBLE.has(entry.state) || entry.state === "queued") continue;
			const gone =
				entry.state === "uncertain" || (judge && !this.routeLive(entry.route_site_id, now));
			if (gone && interruptExternalWake(this.db, wake_id, entry.state, this.siteId)) interrupted++;
		}
		return interrupted;
	}

	/**
	 * Fresh unless a hub is named and its `hosts` row is stale by the same rule. A hub
	 * that is this host sees every peer directly; no named hub means no relay to lose.
	 */
	private viewFresh(now: number): boolean {
		const hubName = findClusterConfigValueByKey(this.db, "cluster_hub")?.value;
		const hubSite = hubName ? findHostSiteIdByName(this.db, hubName)?.site_id : undefined;
		if (!hubName) return true;
		if (hubSite === this.siteId) return true;
		const hub = hubSite ? findHostRoutingRowById(this.db, hubSite) : null;
		return hub !== null && isHostFresh(hub, now, this.staleMs);
	}

	/**
	 * No route host recorded means no answer can ever be accepted (R-ET37): not live.
	 * Accepted limit: a route host that is also the hub is never judged gone, since its
	 * stale row makes viewFresh false first. The starting host cannot tell a dead hub
	 * from being cut off from it, so such a record waits for the hub to return.
	 */
	private routeLive(routeSiteId: string | null, now: number): boolean {
		if (!routeSiteId) return false;
		const host = findHostRoutingRowById(this.db, routeSiteId);
		return host !== null && isHostFresh(host, now, this.staleMs);
	}
}

function readFinalMessage(db: Database, id: string | null): ExternalWakeFinalMessage | null {
	if (!id) return { state: "none" };
	const message = findMessageById(db, id);
	if (!message) return null;
	if (message.deleted === 1) return { state: "deleted", id };
	if (message.content === REDACTED_CONTENT) return { state: "redacted", id };
	return { state: "present", id, text: message.content };
}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});

/**
 * Step 6 (R-ET71, R-ET72, R-ET82), starting host: wait for the outcome of a task
 * or aux run's wake, keyed by wake ID. Reads the settled record, so an answer
 * accepted before the waiter started or before a restart is returned the same.
 * Each pass consumes this wake's pending answers itself. Ends `aborted` on the
 * signal (record unchanged); `interrupted` when the record is missing, uncertain
 * or the leader is gone (record CAS to `interrupted`, one alert; a later answer
 * is then dropped), when the answer's status is `interrupted` (the route host
 * wrote the notice), or when the final message has not synced within
 * R-ET171's wait (R-ET173; the record stays `result_received`). Nothing here
 * sends a wake.
 */
export async function awaitExternalWakeOutcome(
	db: Database,
	wakeId: string,
	siteId: string,
	logger: ExternalWakeAnswerLogger,
	options: ExternalWakeWaitOptions,
): Promise<ExternalWakeWaitOutcome> {
	const pollMs = options.pollMs ?? 250;
	const messageWaitMs = options.messageWaitMs ?? EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS;
	for (;;) {
		if (options.signal?.aborted) return { outcome: "aborted" };
		consumeExternalWakeAnswers(db, siteId, logger, wakeId);
		const entry = readExternalWakeSend(db, wakeId);
		if (!entry) return { outcome: "interrupted" };
		switch (entry.state) {
			case "result_received":
				if (entry.answer_kind !== "result") return { outcome: "failed" };
				// Only a normal completion is a result (the route host writes ok, error,
				// aborted or interrupted); anything else ends interrupted.
				if (entry.answer_status === "error") return { outcome: "failed" };
				if (entry.answer_status !== "ok") return { outcome: "interrupted" };
				return awaitFinalMessage(db, entry, messageWaitMs, pollMs, options.signal);
			case "refused":
			case "stale":
			case "erased":
			case "stopped":
				return { outcome: entry.state };
			case "withdrawn":
				return { outcome: "not_accepted" };
			case "interrupted":
				return { outcome: "interrupted" };
		}
		if (INTERRUPTIBLE.has(entry.state) && (entry.state === "uncertain" || !options.leaderLive())) {
			if (interruptExternalWake(db, wakeId, entry.state, siteId)) return { outcome: "interrupted" };
			continue;
		}
		await sleep(pollMs, options.signal);
	}
}

async function awaitFinalMessage(
	db: Database,
	entry: { turn_id: string | null; answer_status: string | null; final_message_id: string | null },
	messageWaitMs: number,
	pollMs: number,
	signal: AbortSignal | undefined,
): Promise<ExternalWakeWaitOutcome> {
	const deadline = Date.now() + messageWaitMs;
	let message = readFinalMessage(db, entry.final_message_id);
	while (!message && Date.now() < deadline && !signal?.aborted) {
		await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), signal);
		message = readFinalMessage(db, entry.final_message_id);
	}
	if (!message && signal?.aborted) return { outcome: "aborted" };
	if (!message) return { outcome: "interrupted" };
	return {
		outcome: "result",
		turnId: entry.turn_id,
		status: entry.answer_status,
		message,
	};
}
