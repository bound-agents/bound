import type { Database } from "bun:sqlite";
import { HOST_HEARTBEAT_INTERVAL, UNWATCHED_RUN_DEADLINE_MS, withChangeLog } from "@bound/core";
import type { Logger, PlatformConnectorConfig } from "@bound/shared";
import { counter, histogram } from "@bound/shared";
import { SpanStatusCode, trace } from "@opentelemetry/api";

const leadershipTransitions = counter("bound.platform.leadership.transitions", {
	description: "Platform leadership transitions by platform and outcome",
});
const leadershipConnectDuration = histogram("bound.platform.leadership.connect.duration", {
	description: "Platform leader connector activation duration",
	unit: "ms",
});

const KNOWN_PLATFORM_METRIC_NAMES = new Set(["discord", "discord-interaction", "rss", "check"]);

export function platformMetricName(platform: string): string {
	return KNOWN_PLATFORM_METRIC_NAMES.has(platform) ? platform : "other";
}

/**
 * Staleness is judged from `hosts.modified_at`, which a healthy host only
 * refreshes every host-heartbeat interval. A failover threshold at or below
 * that interval makes a live leader look stale for most of every heartbeat
 * period, so standbys would take the seat from healthy leaders (#659). The
 * effective threshold is therefore never below this multiple of the
 * heartbeat interval: one missed heartbeat plus jitter and sync delay.
 */
export const MIN_FAILOVER_HEARTBEAT_MULTIPLE = 2.5;

/**
 * A standby poll later than this multiple of its interval means this host was
 * suspended or its event loop blocked, so heartbeats sent meanwhile may still
 * be waiting to be applied. At the floor, a healthy leader's row is at most one
 * heartbeat old at the previous poll (0.4 of the threshold), so any gap up to
 * 1.5 intervals (0.5 of the threshold) cannot by itself make it look stale.
 */
const LATE_POLL_MULTIPLE = 1.5;

export function effectiveFailoverThresholdMs(
	configuredMs: number,
	hostHeartbeatIntervalMs: number = HOST_HEARTBEAT_INTERVAL,
): number {
	return Math.max(
		configuredMs,
		Math.ceil(hostHeartbeatIntervalMs * MIN_FAILOVER_HEARTBEAT_MULTIPLE),
	);
}

/**
 * Default limit on waiting for a service's open work when leadership ends.
 * A thread run with no live client is cancelled at UNWATCHED_RUN_DEADLINE_MS
 * (30 min), so the longest turn a drain can usefully wait for ends by then;
 * waiting longer would only keep the seat from a standby while this host
 * still heartbeats.
 */
const DEFAULT_DRAIN_TIMEOUT_MS = UNWATCHED_RUN_DEADLINE_MS;

/**
 * Tombstone `platform_leader:<platform>` through the change log, only while
 * it names `siteId`. Returns whether a seat was cleared.
 */
export function releaseLeaderSeat(db: Database, siteId: string, platform: string): boolean {
	const leaderKey = `platform_leader:${platform}`;
	const owner = db
		.query<{ value: string }, [string]>(
			"SELECT value FROM cluster_config WHERE key = ? AND deleted = 0 LIMIT 1",
		)
		.get(leaderKey)?.value;
	if (owner !== siteId) return false;
	const now = new Date().toISOString();
	withChangeLog(db, siteId, () => {
		db.run(
			"UPDATE cluster_config SET deleted = 1, modified_at = ? WHERE key = ? AND value = ?", // outbox-routed: withChangeLog writes the change_log entry in this transaction (cluster_config leader relinquish)
			[now, leaderKey, siteId],
		);
		return {
			tableName: "cluster_config",
			rowId: leaderKey,
			rowData: { key: leaderKey, value: siteId, modified_at: now, deleted: 1 },
			result: undefined,
		};
	});
	return true;
}

/**
 * Start a candidacy reconcile on every election at once, so one election's
 * drain never delays another, and log each failure. Callers on a reload path
 * should not await the result.
 */
export function reconcileElections(
	elections: ReadonlyArray<{
		connector: { platform: string };
		reconcileCandidacy: () => Promise<void>;
	}>,
	logger?: Pick<Logger, "warn">,
): Promise<void> {
	return Promise.all(
		elections.map((election) =>
			election.reconcileCandidacy().catch((error) => {
				logger?.warn("Platform leadership candidacy reconcile failed", {
					platform: election.connector.platform,
					error: error instanceof Error ? error.message : String(error),
				});
			}),
		),
	).then(() => {});
}

export interface PlatformLeaderElectionOptions {
	/** Cadence of `hosts.modified_at` refreshes; defaults to HOST_HEARTBEAT_INTERVAL. */
	hostHeartbeatIntervalMs?: number;
	/**
	 * Whether this host may hold the seat, read at start, at every standby
	 * check, and by {@link PlatformLeaderElection.reconcileCandidacy}. Defaults
	 * to always: every host is a candidate for the existing services. A
	 * non-candidate never claims or promotes, and gives up a seat it holds.
	 * A connector config with `leadership: "standby"` is never a candidate,
	 * whatever this returns.
	 */
	isCandidate?: () => boolean;
	/**
	 * Longest wait for `drain` when leadership ends; on expiry the election
	 * logs and stops the service anyway. Defaults to DEFAULT_DRAIN_TIMEOUT_MS.
	 */
	drainTimeoutMs?: number;
}

/** Why a host's leadership ended: replaced by a rival, or given up as a non-candidate. */
export type LeadershipEndReason = "lost" | "relinquished";

type DisconnectReason = "shutdown" | "ownership_replaced" | "relinquished";

/** The service an election runs on its leader. Every hook is optional. */
export interface ElectedService {
	platform: string;
	connect?: (url?: string) => Promise<void>;
	disconnect?: () => Promise<void>;
	/**
	 * Resolves when the service's open work has finished. Called after
	 * {@link PlatformLeaderElection.isLeader} turns false and before
	 * `disconnect`, when leadership is lost or given up (not at shutdown).
	 */
	drain?: () => Promise<void>;
	/**
	 * Runs after the service has stopped following a loss or relinquishment,
	 * and at startup when a non-candidate clears a seat it held.
	 */
	afterLeadershipEnded?: (reason: LeadershipEndReason) => Promise<void>;
}

// NOTE: Host heartbeat (hosts.modified_at) is handled by startHostHeartbeat() in @bound/core.
// This class only manages platform leader election via cluster_config.

/**
 * Manages which host is the active connector leader for one platform.
 *
 * On start():
 *   - If no leader exists in cluster_config, this host claims leadership (LWW race).
 *   - If this host is already leader, it reclaims (idempotent).
 *   - If another host is leader, enter standby and poll for staleness, except
 *     with `leadership: "leader"`, which claims the seat over a live leader.
 *   - If this host is not a candidate (`isCandidate`, or `leadership:
 *     "standby"`), it never claims or polls; a seat it still holds is cleared
 *     (tombstoned) so a candidate can take it at its next check.
 *
 * `leadership: "leader"` takes the seat only when it joins the election.
 * Once replaced, it waits for staleness like `auto`, so two preferred
 * leaders settle on one seat holder instead of trading it.
 *
 * reconcileCandidacy(), called after a configuration reload, applies a
 * change of candidacy: a leader that is no longer a candidate stops
 * reporting leadership, waits for `drain`, disconnects, and clears its seat;
 * a host that became a candidate joins the election.
 *
 * Failover: standby promotes if leader's hosts.modified_at is older than the
 * effective failover threshold (failover_threshold_ms, floored at
 * MIN_FAILOVER_HEARTBEAT_MULTIPLE × the host heartbeat interval). A poll that
 * itself ran late never judges staleness; the next on-time poll does.
 * (Host heartbeat is handled separately by startHostHeartbeat in @bound/core.)
 *
 * Accepted limits, with check intervals at the default threshold:
 * - A standby whose checks are always more than 150s apart never replaces a
 *   dead leader.
 * - A failover after a stall waits for the next on-time check, which is not
 *   always just one interval away.
 * - A standby whose sync is still down at that check can still promote over a
 *   live leader.
 * - Both hosts sleeping together can still cause an overlap.
 * - A leader that wakes after being replaced steps down at its next ownership
 *   check, up to about 100s after waking if the claim has synced.
 */
export class PlatformLeaderElection {
	private isLeaderFlag = false;
	private readonly isCandidate: () => boolean;
	private readonly preferred: boolean;
	private readonly drainTimeoutMs: number;
	private stalenessTimer: ReturnType<typeof setInterval> | null = null;
	private ownershipTimer: ReturnType<typeof setInterval> | null = null;
	private run: object | null = null;
	private transition: Promise<void> | null = null;
	/** True from a successful connect until disconnect is called. */
	private serviceRunning = false;
	private reconcileQueue: Promise<void> = Promise.resolve();
	private readonly stopWaiters = new Set<() => void>();
	private readonly thresholdMs: number;

	constructor(
		public readonly connector: ElectedService,
		config: PlatformConnectorConfig,
		private readonly db: Database,
		private readonly siteId: string,
		private readonly hostBaseUrl?: string,
		private readonly logger?: Pick<Logger, "warn" | "info">,
		options: PlatformLeaderElectionOptions = {},
	) {
		const candidate = options.isCandidate ?? (() => true);
		const standby = config.leadership === "standby";
		this.isCandidate = () => !standby && candidate();
		this.preferred = config.leadership === "leader";
		this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
		const heartbeatMs = options.hostHeartbeatIntervalMs ?? HOST_HEARTBEAT_INTERVAL;
		this.thresholdMs = effectiveFailoverThresholdMs(config.failover_threshold_ms, heartbeatMs);
		if (this.thresholdMs !== config.failover_threshold_ms) {
			this.logger?.warn("Platform failover threshold raised to cover the host heartbeat", {
				platform: connector.platform,
				configured_ms: config.failover_threshold_ms,
				effective_ms: this.thresholdMs,
				host_heartbeat_interval_ms: heartbeatMs,
			});
		}
	}

	/** Failover threshold actually applied, after the heartbeat floor. */
	get failoverThresholdMs(): number {
		return this.thresholdMs;
	}

	private get leaderKey(): string {
		return `platform_leader:${this.connector.platform}`;
	}

	async start(): Promise<void> {
		if (this.run) return;
		const run = {};
		this.run = run;
		// Do not overlap a new activation with cleanup from a previous run.
		if (this.transition) await this.transition.catch(() => {});
		if (this.run !== run) return;
		try {
			await this.enter(run);
		} catch (error) {
			if (this.run === run) this.run = null;
			throw error;
		}
	}

	/** Join the election as a candidate, or clear a held seat as a non-candidate. */
	private async enter(run: object): Promise<void> {
		const leaderKey = this.leaderKey;
		const owner = this.readOwner(leaderKey);
		if (!this.isCandidate()) {
			if (owner === this.siteId) {
				await this.trackTransition(this.relinquishIdleSeat());
			}
			return;
		}
		if (owner === undefined || owner === this.siteId || this.preferred) {
			await this.trackTransition(this.claimLeadership(leaderKey, run));
		} else {
			this.startStalenessCheck(leaderKey, run);
		}
	}

	/**
	 * Apply the current `isCandidate()` answer (R-ET59 after a reload). A
	 * leader that is no longer a candidate stops reporting leadership at once,
	 * waits for the service's open work (bounded by `drainTimeoutMs`), stops
	 * it, and clears its seat. A standby that is no longer a candidate stops
	 * polling. A host that has become a candidate joins the election.
	 * Otherwise nothing changes. Overlapping calls run one after another, each
	 * reading candidacy when it starts.
	 */
	reconcileCandidacy(): Promise<void> {
		const next = this.reconcileQueue.then(() => this.applyCandidacy());
		this.reconcileQueue = next.catch(() => {});
		return next;
	}

	private async applyCandidacy(): Promise<void> {
		const run = this.run;
		if (!run) return;
		if (this.transition) await this.transition.catch(() => {});
		if (this.run !== run) return;
		const participating = this.isLeaderFlag || this.stalenessTimer !== null;
		if (this.isCandidate()) {
			if (!participating) await this.enter(run);
			return;
		}
		if (this.stalenessTimer) {
			clearInterval(this.stalenessTimer);
			this.stalenessTimer = null;
		}
		if (this.isLeaderFlag) {
			this.clearOwnershipWatch();
			this.isLeaderFlag = false;
			leadershipTransitions.add(1, {
				platform: platformMetricName(this.connector.platform),
				outcome: "relinquished",
			});
			this.logger?.info("Platform leadership given up: host is not a candidate", {
				platform: this.connector.platform,
				site_id: this.siteId,
			});
			await this.trackTransition(this.endLeadership("relinquished", run));
		} else if (this.readOwner(this.leaderKey) === this.siteId) {
			await this.trackTransition(this.relinquishIdleSeat());
		}
	}

	/**
	 * Drain (bounded), stop, clear the seat if still ours (relinquish only),
	 * then report. After stop() it writes nothing: stop() already disconnected.
	 */
	private async endLeadership(reason: LeadershipEndReason, run: object): Promise<void> {
		await this.drainService(reason);
		if (this.run !== run) return;
		await this.disconnect(reason === "lost" ? "ownership_replaced" : "relinquished");
		if (this.run !== run) return;
		if (reason === "relinquished") this.clearSeat();
		await this.reportEnded(reason);
	}

	/** Wait for `drain`, at most `drainTimeoutMs`, and no longer than stop(). */
	private async drainService(reason: LeadershipEndReason): Promise<void> {
		if (!this.connector.drain) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onStop: (() => void) | undefined;
		const expired = new Promise<"expired">((resolve) => {
			timer = setTimeout(() => resolve("expired"), this.drainTimeoutMs);
		});
		const stopped = new Promise<"stopped">((resolve) => {
			onStop = () => resolve("stopped");
			this.stopWaiters.add(onStop);
		});
		try {
			const outcome = await Promise.race([
				this.connector.drain().then(() => "drained" as const),
				expired,
				stopped,
			]);
			if (outcome === "expired") {
				this.logger?.warn("Platform leader drain timed out; stopping the service", {
					platform: this.connector.platform,
					site_id: this.siteId,
					reason,
					drain_timeout_ms: this.drainTimeoutMs,
				});
			}
		} catch (error) {
			this.logger?.warn("Platform leader drain failed", {
				platform: this.connector.platform,
				site_id: this.siteId,
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			clearTimeout(timer);
			if (onStop) this.stopWaiters.delete(onStop);
		}
	}

	/** A non-candidate's held seat with no running service: clear and report. */
	private async relinquishIdleSeat(): Promise<void> {
		this.clearSeat();
		this.logger?.info("Platform leadership cleared: host is not a candidate", {
			platform: this.connector.platform,
			site_id: this.siteId,
		});
		await this.reportEnded("relinquished");
	}

	private async reportEnded(reason: LeadershipEndReason): Promise<void> {
		try {
			await this.connector.afterLeadershipEnded?.(reason);
		} catch (error) {
			this.logger?.warn("Platform leadership end hook failed", {
				platform: this.connector.platform,
				site_id: this.siteId,
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Tombstone the seat through the change log, only while this host owns it. */
	private clearSeat(): void {
		releaseLeaderSeat(this.db, this.siteId, this.connector.platform);
	}

	private clearOwnershipWatch(): void {
		if (this.ownershipTimer) {
			clearInterval(this.ownershipTimer);
			this.ownershipTimer = null;
		}
	}

	private readOwner(leaderKey: string): string | undefined {
		return this.db
			.query<{ value: string }, [string]>(
				"SELECT value FROM cluster_config WHERE key = ? AND deleted = 0 LIMIT 1",
			)
			.get(leaderKey)?.value;
	}

	private async trackTransition(pending: Promise<void>): Promise<void> {
		this.transition = pending;
		try {
			await pending;
		} finally {
			if (this.transition === pending) this.transition = null;
		}
	}

	stop(): void {
		this.run = null;
		if (this.stalenessTimer) {
			clearInterval(this.stalenessTimer);
			this.stalenessTimer = null;
		}
		if (this.ownershipTimer) {
			clearInterval(this.ownershipTimer);
			this.ownershipTimer = null;
		}
		for (const wake of this.stopWaiters) wake();
		this.stopWaiters.clear();
		// A service still draining is stopped too: shutdown does not wait.
		if (this.isLeaderFlag || this.serviceRunning) {
			this.isLeaderFlag = false;
			void this.trackTransition(this.disconnect("shutdown"));
		}
	}

	private async disconnect(reason: DisconnectReason): Promise<void> {
		this.serviceRunning = false;
		try {
			await this.connector.disconnect?.();
		} catch (error) {
			this.logDisconnectFailure(reason, error);
		}
	}

	isLeader(): boolean {
		return this.isLeaderFlag;
	}

	private async claimLeadership(leaderKey: string, run: object): Promise<void> {
		const now = new Date().toISOString();

		// Write self as leader using INSERT ... ON CONFLICT inside withChangeLog.
		// cluster_config uses `key` as its PK (not `id`), so insertRow/updateRow cannot be used.
		// withChangeLog (not a bare createChangeLogEntry) matters: it emits
		// changelog:written after COMMIT, which is what queues the claim for
		// WsTransport push. Without the event, peers only learned of claims from
		// the periodic consistency backfill (#659).
		withChangeLog(this.db, this.siteId, () => {
			// ON CONFLICT resets deleted = 0 so re-claiming a previously soft-deleted
			// leader key un-tombstones it (otherwise the live-filtered read can't see it).
			this.db.run(
				"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at, deleted = 0", // outbox-routed: withChangeLog writes the change_log entry in this transaction (cluster_config leader election)
				[leaderKey, this.siteId, now],
			);
			return {
				tableName: "cluster_config",
				rowId: leaderKey,
				rowData: { key: leaderKey, value: this.siteId, modified_at: now, deleted: 0 },
				result: undefined,
			};
		});

		const span = trace.getTracer("bound.platforms").startSpan("platform.leadership.claim", {
			attributes: { "platform.name": this.connector.platform },
		});
		const startedAt = performance.now();
		try {
			await this.connector.connect?.(this.hostBaseUrl);
			if (this.run !== run) {
				await this.disconnect("shutdown");
				return;
			}
			const owner = this.readOwner(leaderKey);
			if (owner !== undefined && owner !== this.siteId) {
				await this.disconnect("ownership_replaced");
				if (this.run === run) this.startStalenessCheck(leaderKey, run);
				return;
			}
			this.isLeaderFlag = true;
			this.serviceRunning = true;
			leadershipTransitions.add(1, {
				platform: platformMetricName(this.connector.platform),
				outcome: "claimed",
			});
			span.setStatus({ code: SpanStatusCode.OK });
			this.startOwnershipWatch(leaderKey, run);
		} catch (error) {
			if (this.run === run) this.isLeaderFlag = false;
			leadershipTransitions.add(1, {
				platform: platformMetricName(this.connector.platform),
				outcome: "error",
			});
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
			throw error;
		} finally {
			leadershipConnectDuration.record(performance.now() - startedAt, {
				platform: platformMetricName(this.connector.platform),
			});
			span.end();
		}
	}

	/**
	 * While leader, periodically verify this host still owns the seat.
	 *
	 * Without this, leadership loss is invisible to the deposed leader: a host
	 * that sleeps past failover_threshold_ms gets replaced via the standby
	 * staleness path, then wakes still believing it is leader — two hosts run
	 * the platform concurrently (dual pollers racing LWW cursors, duplicate
	 * intake). On loss, disconnect the connector and re-enter standby so this
	 * host can promote again later through the normal staleness path.
	 */
	private startOwnershipWatch(leaderKey: string, run: object): void {
		const checkInterval = Math.floor(this.thresholdMs / 3);

		this.ownershipTimer = setInterval(async () => {
			if (this.run !== run || this.ownershipTimer === null) return;
			const owner = this.readOwner(leaderKey);
			// A vanished row is not evidence of a rival.
			if (owner === undefined || owner === this.siteId) return;

			// Another site holds the seat — LWW replaced us while we weren't
			// looking (typically: this host slept past the failover threshold).
			this.clearOwnershipWatch();
			this.isLeaderFlag = false;
			leadershipTransitions.add(1, {
				platform: platformMetricName(this.connector.platform),
				outcome: "lost",
			});
			this.logger?.info("Platform leadership lost to rival", {
				platform: this.connector.platform,
				site_id: this.siteId,
				rival_site_id: owner,
			});
			await this.trackTransition(this.endLeadership("lost", run));
			if (this.run === run && this.isCandidate()) this.startStalenessCheck(leaderKey, run);
		}, checkInterval);
	}

	private logDisconnectFailure(reason: DisconnectReason, error: unknown): void {
		this.logger?.warn("Platform leader connector disconnect failed", {
			platform: this.connector.platform,
			site_id: this.siteId,
			reason,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	private startStalenessCheck(leaderKey: string, run: object): void {
		this.isLeaderFlag = false;
		const checkInterval = Math.floor(this.thresholdMs / 3);
		let lastPollAt = Date.now();

		this.stalenessTimer = setInterval(async () => {
			if (this.run !== run || this.stalenessTimer === null) return;
			// Candidacy can change without a reconcile; never promote as a non-candidate.
			if (!this.isCandidate()) return;
			const now = Date.now();
			const sincePollMs = now - lastPollAt;
			lastPollAt = now;
			// After a transient promotion failure, this seat already names us;
			// our own live heartbeat must not prevent a retry.
			const row = this.db
				.query<{ value: string; modified_at: string }, [string]>(
					"SELECT cc.value, h.modified_at FROM cluster_config cc JOIN hosts h ON h.site_id = cc.value WHERE cc.key = ? AND cc.deleted = 0 AND h.deleted = 0 LIMIT 1",
				)
				.get(leaderKey);
			if (row && row.value !== this.siteId) {
				if (!(now - Date.parse(row.modified_at) > this.thresholdMs)) return;
				if (sincePollMs > checkInterval * LATE_POLL_MULTIPLE) {
					this.logger?.info("Platform failover deferred after a late standby check", {
						platform: this.connector.platform,
						site_id: this.siteId,
						leader_site_id: row.value,
						since_last_check_ms: sincePollMs,
					});
					return;
				}
			}
			if (this.stalenessTimer !== null) clearInterval(this.stalenessTimer);
			this.stalenessTimer = null;
			try {
				await this.trackTransition(this.claimLeadership(leaderKey, run));
			} catch (error) {
				this.logger?.warn("Platform leader connector activation failed", {
					platform: this.connector.platform,
					site_id: this.siteId,
					error: error instanceof Error ? error.message : String(error),
				});
				if (this.run === run) this.startStalenessCheck(leaderKey, run);
			}
		}, checkInterval);
	}
}
