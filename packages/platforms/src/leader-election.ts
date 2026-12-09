import type { Database } from "bun:sqlite";
import { createChangeLogEntry } from "@bound/core";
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

// NOTE: Host heartbeat (hosts.modified_at) is handled by startHostHeartbeat() in @bound/core.
// This class only manages platform leader election via cluster_config.

/**
 * Manages which host is the active connector leader for one platform.
 *
 * On start():
 *   - If no leader exists in cluster_config, this host claims leadership (LWW race).
 *   - If this host is already leader, it reclaims (idempotent).
 *   - If another host is leader, enter standby and poll for staleness.
 *
 * Failover: standby promotes if leader's modified_at is older than failover_threshold_ms.
 * (Host heartbeat is handled separately by startHostHeartbeat in @bound/core.)
 */
export class PlatformLeaderElection {
	private isLeaderFlag = false;
	private stalenessTimer: ReturnType<typeof setInterval> | null = null;
	private ownershipTimer: ReturnType<typeof setInterval> | null = null;
	private run: object | null = null;
	private transition: Promise<void> | null = null;

	constructor(
		public readonly connector: {
			platform: string;
			connect?: (url?: string) => Promise<void>;
			disconnect?: () => Promise<void>;
		},
		private readonly config: PlatformConnectorConfig,
		private readonly db: Database,
		private readonly siteId: string,
		private readonly hostBaseUrl?: string,
		private readonly logger?: Pick<Logger, "warn">,
	) {}

	async start(): Promise<void> {
		if (this.run) return;
		const run = {};
		this.run = run;
		// Do not overlap a new activation with cleanup from a previous run.
		if (this.transition) await this.transition.catch(() => {});
		if (this.run !== run) return;
		const leaderKey = `platform_leader:${this.connector.platform}`;
		try {
			const owner = this.readOwner(leaderKey);
			if (owner === undefined || owner === this.siteId) {
				await this.trackTransition(this.claimLeadership(leaderKey, run));
			} else {
				this.startStalenessCheck(leaderKey, run);
			}
		} catch (error) {
			if (this.run === run) this.run = null;
			throw error;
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
		if (this.isLeaderFlag) {
			this.isLeaderFlag = false;
			void this.trackTransition(this.disconnect("shutdown"));
		}
	}

	private async disconnect(reason: "shutdown" | "ownership_replaced"): Promise<void> {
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

		// Write self as leader using INSERT OR REPLACE + manual change_log entry.
		// cluster_config uses `key` as its PK (not `id`), so insertRow/updateRow cannot be used.
		// Follow the pattern from packages/cli/src/commands/set-hub.ts.
		this.db.transaction(() => {
			// ON CONFLICT resets deleted = 0 so re-claiming a previously soft-deleted
			// leader key un-tombstones it (otherwise the live-filtered read can't see it).
			this.db.run(
				"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at, deleted = 0", // outbox-routed: explicit createChangeLogEntry follows the INSERT...CONFLICT in this transaction (cluster_config leader election)
				[leaderKey, this.siteId, now],
			);
			createChangeLogEntry(this.db, "cluster_config", leaderKey, this.siteId, {
				key: leaderKey,
				value: this.siteId,
				modified_at: now,
				deleted: 0,
			});
		})();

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
		const checkInterval = Math.floor(this.config.failover_threshold_ms / 3);

		this.ownershipTimer = setInterval(async () => {
			if (this.run !== run || this.ownershipTimer === null) return;
			const owner = this.readOwner(leaderKey);
			// A vanished row is not evidence of a rival.
			if (owner === undefined || owner === this.siteId) return;

			// Another site holds the seat — LWW replaced us while we weren't
			// looking (typically: this host slept past the failover threshold).
			if (this.ownershipTimer !== null) {
				clearInterval(this.ownershipTimer);
			}
			this.ownershipTimer = null;
			this.isLeaderFlag = false;
			leadershipTransitions.add(1, {
				platform: platformMetricName(this.connector.platform),
				outcome: "lost",
			});
			await this.trackTransition(this.disconnect("ownership_replaced"));
			if (this.run === run) this.startStalenessCheck(leaderKey, run);
		}, checkInterval);
	}

	private logDisconnectFailure(reason: "shutdown" | "ownership_replaced", error: unknown): void {
		this.logger?.warn("Platform leader connector disconnect failed", {
			platform: this.connector.platform,
			site_id: this.siteId,
			reason,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	private startStalenessCheck(leaderKey: string, run: object): void {
		this.isLeaderFlag = false;
		const checkInterval = Math.floor(this.config.failover_threshold_ms / 3);

		this.stalenessTimer = setInterval(async () => {
			if (this.run !== run || this.stalenessTimer === null) return;
			// After a transient promotion failure, this seat already names us;
			// our own live heartbeat must not prevent a retry.
			const row = this.db
				.query<{ value: string; modified_at: string }, [string]>(
					"SELECT cc.value, h.modified_at FROM cluster_config cc JOIN hosts h ON h.site_id = cc.value WHERE cc.key = ? AND cc.deleted = 0 AND h.deleted = 0 LIMIT 1",
				)
				.get(leaderKey);
			if (
				row &&
				row.value !== this.siteId &&
				!(Date.now() - Date.parse(row.modified_at) > this.config.failover_threshold_ms)
			)
				return;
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
