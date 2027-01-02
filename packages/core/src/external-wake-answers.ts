import type { Database } from "bun:sqlite";
import { withTx } from "./change-log";
import { claimDurableWorkByIds, LOCAL_WORK_TARGET } from "./durable-work";
import {
	acceptExternalWakeAnswer,
	type ExternalWakeAnswer,
	type ExternalWakeAnswerLogger,
	markExternalWakeOutcomeTaken,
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
	/** #1085 R-ET177, R-ET193: refused because another wake of the task is live there. */
	| { outcome: "task_wake_live" }
	| { outcome: "interrupted" }
	/** #1085 R-ET36: the route host returned the work as a continuation; a queued notification drives it. */
	| { outcome: "continued" }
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
 * Asks a wake's route host, through thread_cancel with `only_if_unstarted`, what the wake is
 * there: `void` (it can never start: recorded stopped), `ended`, `refused` or `running`. Null
 * when the host did not answer, was unreachable or answered anything else.
 */
export type ExternalWakeUnstartedProbe = (target: {
	wakeId: string;
	routeSiteId: string | null;
	threadId: string;
}) => Promise<"void" | "ended" | "refused" | "running" | null>;

/** Shortest gap between two questions about one wake (R-ET82 sweep, expired message turns). */
const EXTERNAL_WAKE_PROBE_EVERY_MS = 5 * 60 * 1000;

/**
 * Asks a wake's route host whether an expired, `accepted` wake ever started (the hub may have
 * dead-lettered it and tells no one). At most one question per wake per `everyMs`, one in
 * flight at a time, never awaited by the caller. Only a confirmed `void` settles the record
 * (`interrupted`, one R-ET168 notice) after consuming any pending answer, which wins.
 * `ended`/`refused` consume the stored answer; `running`, no answer or a throw change nothing.
 * Used by the message sweep and by task and aux waiters (step 9 S3).
 */
export class ExternalWakeUnstartedAsker {
	private readonly askedAt = new Map<string, number>();
	private readonly inFlight = new Set<string>();

	constructor(
		private readonly db: Database,
		private readonly siteId: string,
		private readonly logger: ExternalWakeAnswerLogger,
		private readonly everyMs: number = EXTERNAL_WAKE_PROBE_EVERY_MS,
	) {}

	ask(
		probe: ExternalWakeUnstartedProbe,
		entry: { wake_id: string; thread_id: string; route_site_id: string | null },
		now: number = Date.now(),
	): void {
		const wakeId = entry.wake_id;
		if (this.inFlight.has(wakeId)) return;
		const last = this.askedAt.get(wakeId);
		if (last !== undefined && now - last < this.everyMs) return;
		this.askedAt.set(wakeId, now);
		this.inFlight.add(wakeId);
		let asked: Promise<"void" | "ended" | "refused" | "running" | null>;
		try {
			asked = Promise.resolve(
				probe({ wakeId, routeSiteId: entry.route_site_id, threadId: entry.thread_id }),
			);
		} catch {
			asked = Promise.resolve(null);
		}
		asked
			.then((answer) => {
				if (answer === "ended" || answer === "refused") {
					// The route host wrote its stored answer again under this question's own key, so
					// no older copy fences it; take it if it is already here.
					consumeExternalWakeAnswers(this.db, this.siteId, this.logger, wakeId);
					return;
				}
				if (answer !== "void") return;
				// An answer stored meanwhile wins over the void.
				consumeExternalWakeAnswers(this.db, this.siteId, this.logger, wakeId);
				if (readExternalWakeSend(this.db, wakeId)?.state !== "accepted") return;
				interruptExternalWake(this.db, wakeId, "accepted", this.siteId);
			})
			.catch(() => {})
			.finally(() => {
				this.inFlight.delete(wakeId);
				// The waiter or host may have closed the database while the question was out.
				let state: string | undefined;
				try {
					state = readExternalWakeSend(this.db, wakeId)?.state;
				} catch {
					return;
				}
				if (state !== "accepted") this.askedAt.delete(wakeId);
			});
	}
}

export interface ExternalWakeMessageSweepOptions {
	/** Read at each pass, so the forwarder can be wired after the sweep starts. */
	probe?: () => ExternalWakeUnstartedProbe | null;
	probeEveryMs?: number;
}

/**
 * The probe for {@link ExternalWakeMessageSweep}, built on the thread_cancel forwarder: only the
 * wake's route host is asked, with `only_if_unstarted`, so a running turn is never stopped and
 * the provider is never called. Any report other than that host's `answered` with a `wake`: null.
 */
export function createExternalWakeUnstartedProbe(
	forward: (
		threadId: string,
		boundary: undefined,
		scope: { wakeId: string; targetSiteId: string; onlyIfUnstarted: true },
	) => Promise<Array<ExternalWakeStopForwardReport & { wake?: string }>>,
): ExternalWakeUnstartedProbe {
	return async ({ threadId, routeSiteId, wakeId }) => {
		if (!routeSiteId) return null;
		try {
			const reports = await forward(threadId, undefined, {
				wakeId,
				targetSiteId: routeSiteId,
				onlyIfUnstarted: true,
			});
			const mine = reports.find((r) => r.site_id === routeSiteId && r.status === "answered");
			const wake = mine?.wake;
			return wake === "void" || wake === "ended" || wake === "refused" || wake === "running"
				? wake
				: null;
		} catch {
			return null;
		}
	};
}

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
 *
 * An `accepted` record whose wake has expired (its `expires_at`, kept from the queue) may
 * have been dead-lettered by the hub, which tells no one. Its route host is then asked,
 * through the probe, whether the wake started; only a confirmed `void` settles it
 * (`interrupted`, one R-ET168 notice), after consuming any pending answer. `running`,
 * `ended`, `refused`, no answer or a throw change nothing and the wake is asked again after
 * `probeEveryMs`; one question per wake is in flight at a time and the pass never waits for
 * it. Age alone never interrupts. A record with no expiry is never asked about.
 */
export class ExternalWakeMessageSweep {
	readonly intervalMs: number;
	private firstRunAt: number | null = null;
	private lastRunAt: number | null = null;
	private readonly asker: ExternalWakeUnstartedAsker;

	constructor(
		private readonly db: Database,
		private readonly siteId: string,
		private readonly logger: ExternalWakeAnswerLogger,
		private readonly staleMs: number = PLATFORM_HOST_STALE_THRESHOLD_MS,
		private readonly options: ExternalWakeMessageSweepOptions = {},
	) {
		this.intervalMs = Math.floor(staleMs / 3);
		this.asker = new ExternalWakeUnstartedAsker(db, siteId, logger, options.probeEveryMs);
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
			if (gone && interruptExternalWake(this.db, wake_id, entry.state, this.siteId)) {
				interrupted++;
				continue;
			}
			if (
				!gone &&
				entry.state === "accepted" &&
				// Kept for the type: Date.parse needs a string (null would parse as NaN and never match).
				entry.expires_at !== null &&
				Date.parse(entry.expires_at) <= now
			)
				this.askRouteHost(entry, now);
		}
		return interrupted;
	}

	/** One question per wake in flight, at most one per `probeEveryMs`; never awaited by the pass. */
	private askRouteHost(
		entry: { wake_id: string; thread_id: string; route_site_id: string | null },
		now: number,
	): void {
		const probe = this.options.probe?.() ?? null;
		if (!probe) return;
		this.asker.ask(probe, entry, now);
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

/**
 * #1085 companion sweep, starting host: task and aux wakes whose owner is over while their
 * outcome is still untaken. An aux owner is over when its seed message is gone, deleted,
 * marked `foreground_settled`, or its background report was delivered (`background_reported`);
 * a seed that only carries `background_parent` is a live dispatcher-owned errand. A task owner
 * (`firing:<taskId>:<at>` or `event:<taskId>:<message>`) is over when the task is missing,
 * deleted, or neither `claimed` nor `running`. A settled record is marked taken, as
 * {@link retireRunExternalWakes} does; an unsettled one is settled `interrupted` with the one
 * R-ET168 notice and then marked taken, so no later run resumes it. Message wakes are never
 * read. Each record is one immediate transaction. With no untaken run record a pass is one
 * indexed read.
 */
export function retireOrphanedRunExternalWakes(
	db: Database,
	siteId: string,
	logger: ExternalWakeAnswerLogger,
): { retired: number; interrupted: number } {
	const rows = db
		.query<{ wake_id: string; turn_kind: "task" | "aux"; owner_id: string; state: string }, []>(
			`SELECT wake_id, turn_kind, owner_id, state FROM external_wake_sends
			 WHERE turn_kind IN ('task', 'aux') AND owner_id IS NOT NULL AND outcome_taken_at IS NULL
			 ORDER BY created_at, rowid`,
		)
		.all();
	let retired = 0;
	let interrupted = 0;
	for (const row of rows) {
		if (!runOwnerOver(db, row.turn_kind, row.owner_id)) continue;
		consumeExternalWakeAnswers(db, siteId, logger, row.wake_id);
		const entry = readExternalWakeSend(db, row.wake_id);
		if (!entry || entry.outcome_taken_at !== null) continue;
		if (!INTERRUPTIBLE.has(entry.state)) {
			if (markExternalWakeOutcomeTaken(db, row.wake_id)) retired++;
			continue;
		}
		const settled = withTx(
			db,
			() =>
				interruptExternalWake(db, row.wake_id, entry.state, siteId) &&
				markExternalWakeOutcomeTaken(db, row.wake_id),
			{ immediate: true },
		);
		if (settled) interrupted++;
	}
	return { retired, interrupted };
}

function runOwnerOver(db: Database, kind: "task" | "aux", ownerId: string): boolean {
	if (kind === "aux") {
		const seed = db
			.query<{ deleted: number; metadata: string | null }, [string]>(
				"SELECT deleted, metadata FROM messages WHERE id = ?",
			)
			.get(ownerId);
		if (!seed || seed.deleted !== 0) return true;
		let meta: Record<string, unknown> = {};
		try {
			const parsed = seed.metadata ? (JSON.parse(seed.metadata) as unknown) : null;
			if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
		} catch {
			// Unreadable metadata settles nothing: the seed stays live.
		}
		return meta.foreground_settled !== undefined || meta.background_reported === true;
	}
	const match = /^(?:firing|event):(.+?):/.exec(ownerId);
	if (!match?.[1]) return false;
	const task = db
		.query<{ status: string; deleted: number }, [string]>(
			"SELECT status, deleted FROM tasks WHERE id = ?",
		)
		.get(match[1]);
	return !task || task.deleted !== 0 || (task.status !== "claimed" && task.status !== "running");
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
				if (entry.answer_kind === "continuation") return { outcome: "continued" };
				if (entry.answer_kind !== "result") return { outcome: "failed" };
				// Only a normal completion is a result (the route host writes ok, error,
				// aborted or interrupted); anything else ends interrupted.
				if (entry.answer_status === "error") return { outcome: "failed" };
				if (entry.answer_status !== "ok") return { outcome: "interrupted" };
				return awaitFinalMessage(db, entry, messageWaitMs, pollMs, options.signal);
			case "refused":
				return entry.answer_status === "task_wake_live"
					? { outcome: "task_wake_live" }
					: { outcome: "refused" };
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
	entry: {
		turn_id: string | null;
		answer_status: string | null;
		final_message_id: string | null;
		modified_at: string;
	},
	messageWaitMs: number,
	pollMs: number,
	signal: AbortSignal | undefined,
): Promise<ExternalWakeWaitOutcome> {
	// R-ET171: the window runs from the answer's acceptance (the record's last write), so a
	// waiter started again (after the run's limit aborted the first one) never gets a new one.
	const acceptedAt = Date.parse(entry.modified_at);
	const message = await awaitSyncedFinalMessage(db, entry.final_message_id, {
		...(Number.isFinite(acceptedAt) && { fromMs: acceptedAt }),
		waitMs: messageWaitMs,
		pollMs,
		signal,
	});
	if (!message && signal?.aborted) return { outcome: "aborted" };
	if (!message) return { outcome: "interrupted" };
	return {
		outcome: "result",
		turnId: entry.turn_id,
		status: entry.answer_status,
		message,
	};
}

export interface SyncedFinalMessageWaitOptions {
	/** Start of the window (epoch ms); now by default. */
	fromMs?: number;
	/** Length of the window (R-ET171); 10 minutes by default. */
	waitMs?: number;
	pollMs?: number;
	signal?: AbortSignal;
}

/**
 * R-ET171, R-ET172: wait for the final message `id` to arrive by sync, at most `waitMs`
 * from `fromMs`. Returns it as read at arrival: its text, or its erased state (redacted
 * or deleted), never text from another source. No ID is `{ state: "none" }` at once.
 * Null when it never arrived in the window or the signal aborted the wait; the caller
 * then treats the run as interrupted (R-ET173) or, on abort, leaves it for later.
 */
export async function awaitSyncedFinalMessage(
	db: Database,
	id: string | null,
	options: SyncedFinalMessageWaitOptions = {},
): Promise<ExternalWakeFinalMessage | null> {
	const pollMs = options.pollMs ?? 250;
	const deadline =
		(options.fromMs ?? Date.now()) + (options.waitMs ?? EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS);
	const { signal } = options;
	let message = readFinalMessage(db, id);
	while (!message && Date.now() < deadline && !signal?.aborted) {
		await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), signal);
		message = readFinalMessage(db, id);
	}
	return message;
}

/**
 * R-ET73: how long the starting host waits for the route host's answer to a stop. The
 * thread_cancel forwarder (THREAD_CANCEL_FORWARD_TIMEOUT_MS in the cli, 15 s) starts its own
 * deadline slightly after this wait starts, so this is that deadline plus a margin: an answer
 * the forwarder still accepts is never cut off here. It only guards an adapter that never
 * settles.
 */
export const EXTERNAL_WAKE_STOP_WAIT_MS = 15_000 + 2_000;

export type ExternalWakeRunOutcome = ExternalWakeWaitOutcome | { outcome: "timed_out" };

export interface ExternalWakeRunOptions extends Omit<ExternalWakeWaitOptions, "signal"> {
	/** The run's own time limit (epoch ms); none for a message turn, which has no limit. */
	deadline?: number;
	/** The caller's stop (a cancelled task, a shutdown that ends the run): stops the turn. */
	stopSignal?: AbortSignal;
	/** Releases the waiter only (a restart of this host): the turn is still wanted, never stopped. */
	releaseSignal?: AbortSignal;
	/**
	 * Ask the route host to stop the turn through thread_cancel (#1077). True only when the
	 * route host confirmed it applied the stop; anything else (no answer, expired, failed,
	 * unreachable, a throw) is unconfirmed.
	 */
	requestStop: (target: {
		threadId: string;
		routeSiteId: string | null;
		wakeId: string;
	}) => Promise<boolean>;
	stopWaitMs?: number;
}

/** One line of the thread_cancel forwarder's report (#1077), as the adapter reads it. */
export interface ExternalWakeStopForwardReport {
	site_id: string;
	status: "answered" | "expired" | "failed" | "no_answer" | "unreachable" | "unsupported";
	run_stopped?: boolean;
}

/**
 * Step 7 item 3, starting host: the `requestStop` for {@link awaitExternalWakeRun}, built on
 * the existing thread_cancel forwarder. It asks only the wake's route host, with the wake_id
 * (so the route host stops that wake and nothing else on the thread), and is true only when
 * that host answered with `run_stopped`. No route host, any other report, or a throw: false.
 * Not wired into task or aux runs (step 9).
 */
export function createExternalWakeStopRequest(
	forward: (
		threadId: string,
		boundary: undefined,
		scope: { wakeId: string; targetSiteId: string },
	) => Promise<ExternalWakeStopForwardReport[]>,
): ExternalWakeRunOptions["requestStop"] {
	return async ({ threadId, routeSiteId, wakeId }) => {
		if (!routeSiteId) return false;
		try {
			const reports = await forward(threadId, undefined, { wakeId, targetSiteId: routeSiteId });
			return reports.some(
				(r) => r.site_id === routeSiteId && r.status === "answered" && r.run_stopped === true,
			);
		} catch {
			return false;
		}
	};
}

async function confirmStop(
	requestStop: ExternalWakeRunOptions["requestStop"],
	target: { threadId: string; routeSiteId: string | null; wakeId: string },
	waitMs: number,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			requestStop(target).then((confirmed) => confirmed === true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), waitMs);
			}),
		]);
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

function settleExternalWakeStopped(db: Database, wakeId: string, from: string): boolean {
	return (
		db
			.query(
				`UPDATE external_wake_sends SET state = 'stopped', transfer_token = NULL, modified_at = ?
				 WHERE wake_id = ? AND state = ? RETURNING wake_id`,
			)
			.get(new Date().toISOString(), wakeId, from) !== null
	);
}

/**
 * Step 7 (R-ET73), starting host: {@link awaitExternalWakeOutcome} under the run's own
 * time limit. When the limit passes, or `stopSignal` fires, and no answer has been
 * accepted, the route host is asked to stop the turn (`requestStop`, thread_cancel) and
 * its answer is awaited for at most `stopWaitMs`. An answer accepted meanwhile wins. A
 * confirmed stop settles the record `stopped` (reported `timed_out` for the limit,
 * `stopped` for the caller's stop); an unconfirmed one settles it `interrupted` with the
 * R-ET168 notice. Each settle is one CAS, so the record settles once; settled records
 * are never sent again. A `queued` wake never left, so it settles `stopped` without a
 * request. An answer accepted before the limit (final message still syncing) is never
 * stopped. `releaseSignal` ends the wait with `aborted` and leaves the turn running. A
 * message turn has no limit: deadline and stopSignal are ignored.
 */
export async function awaitExternalWakeRun(
	db: Database,
	wakeId: string,
	siteId: string,
	logger: ExternalWakeAnswerLogger,
	options: ExternalWakeRunOptions,
): Promise<ExternalWakeRunOutcome> {
	const { deadline, stopSignal, releaseSignal, requestStop, stopWaitMs, ...wait } = options;
	const release = { ...wait, signal: releaseSignal };
	const first = readExternalWakeSend(db, wakeId);
	if (first?.turn_kind === "message")
		return awaitExternalWakeOutcome(db, wakeId, siteId, logger, release);

	const limit = new AbortController();
	let timedOut = false;
	const timer =
		deadline === undefined
			? undefined
			: setTimeout(
					() => {
						timedOut = true;
						limit.abort();
					},
					Math.max(0, deadline - Date.now()),
				);
	const onStop = () => limit.abort();
	const onRelease = () => limit.abort();
	stopSignal?.addEventListener("abort", onStop, { once: true });
	releaseSignal?.addEventListener("abort", onRelease, { once: true });
	if (stopSignal?.aborted || releaseSignal?.aborted) limit.abort();
	try {
		const outcome = await awaitExternalWakeOutcome(db, wakeId, siteId, logger, {
			...wait,
			signal: limit.signal,
		});
		if (outcome.outcome !== "aborted" || releaseSignal?.aborted) return outcome;
	} finally {
		clearTimeout(timer);
		stopSignal?.removeEventListener("abort", onStop);
		releaseSignal?.removeEventListener("abort", onRelease);
	}

	const stoppedAs = timedOut ? { outcome: "timed_out" as const } : { outcome: "stopped" as const };
	let asked: boolean | null = null;
	for (;;) {
		consumeExternalWakeAnswers(db, siteId, logger, wakeId);
		const entry = readExternalWakeSend(db, wakeId);
		// Answered (or settled) already: the answer wins, with no limit left on it. The one
		// exception is the `aborted` answer of the turn this host asked to stop: that is the
		// stop itself, whichever of the answer and the confirmation came first.
		if (!entry || !INTERRUPTIBLE.has(entry.state)) {
			if (
				asked === true &&
				entry?.state === "result_received" &&
				entry.answer_kind === "result" &&
				entry.answer_status === "aborted"
			)
				return stoppedAs;
			return awaitExternalWakeOutcome(db, wakeId, siteId, logger, release);
		}
		if (entry.state === "queued") {
			if (settleExternalWakeStopped(db, wakeId, "queued")) return stoppedAs;
			continue;
		}
		asked ??= await confirmStop(
			requestStop,
			{ threadId: entry.thread_id, routeSiteId: entry.route_site_id, wakeId },
			stopWaitMs ?? EXTERNAL_WAKE_STOP_WAIT_MS,
		);
		consumeExternalWakeAnswers(db, siteId, logger, wakeId);
		const now = readExternalWakeSend(db, wakeId);
		if (!now || !INTERRUPTIBLE.has(now.state)) continue;
		if (asked) {
			if (settleExternalWakeStopped(db, wakeId, now.state)) return stoppedAs;
		} else if (interruptExternalWake(db, wakeId, now.state, siteId)) {
			return { outcome: "interrupted" };
		}
	}
}
