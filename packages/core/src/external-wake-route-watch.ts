import type { Database } from "bun:sqlite";
import { isHostFresh, PLATFORM_HOST_STALE_THRESHOLD_MS } from "./platform-routing";
import { findClusterConfigValueByKey } from "./repositories/cluster-config";
import { findHostRoutingRowById, findHostSiteIdByName } from "./repositories/hosts";

/** A pass later than this multiple of the interval judges no host (leader election's late-poll rule). */
const LATE_PASS_MULTIPLE = 1.5;

/**
 * R-ET72, starting host: when a route host may be judged gone. One rule for the
 * message sweep and for task/aux waiters. A route host is gone when its `hosts`
 * row is older than the staleness threshold (the rule leader election and routing
 * use), judged only on an on-time pass after one full threshold of watching, so a
 * restart here or a late pass (sleep, blocked loop) never reads an unsynced
 * heartbeat as a dead host. While this host's own view is stale (the named hub's
 * row is stale) nothing is judged and the watching period starts again.
 */
export class ExternalWakeRouteWatch {
	readonly intervalMs: number;
	private firstRunAt: number | null = null;
	private lastRunAt: number | null = null;
	private onTime = false;

	constructor(
		private readonly db: Database,
		private readonly siteId: string,
		readonly staleMs: number = PLATFORM_HOST_STALE_THRESHOLD_MS,
	) {
		this.intervalMs = Math.floor(staleMs / 3);
	}

	/** Start a pass. Reads nothing. */
	tick(now: number): void {
		const previous = this.lastRunAt;
		this.lastRunAt = now;
		this.firstRunAt ??= now;
		// A late pass restarts the watching period: rows written while this host was
		// not looking may not have synced yet.
		const late = previous !== null && now - previous > this.intervalMs * LATE_PASS_MULTIPLE;
		if (late) this.firstRunAt = now;
		this.onTime = previous !== null && !late;
	}

	/** Whether this pass (after {@link tick}) may judge route hosts. Reads the hub's row. */
	mayJudge(now: number): boolean {
		if (!this.viewFresh(now)) this.firstRunAt = null;
		return this.onTime && this.firstRunAt !== null && now - this.firstRunAt >= this.staleMs;
	}

	/**
	 * No route host recorded means no answer can ever be accepted (R-ET37): not live.
	 * Accepted limit: a route host that is also the hub is never judged gone, since its
	 * stale row makes the view stale first. The starting host cannot tell a dead hub
	 * from being cut off from it, so such a record waits for the hub to return.
	 */
	routeLive(routeSiteId: string | null, now: number): boolean {
		if (!routeSiteId) return false;
		const host = findHostRoutingRowById(this.db, routeSiteId);
		return host !== null && isHostFresh(host, now, this.staleMs);
	}

	/**
	 * A waiter's `leaderLive`: one pass per call. Live unless this pass may judge and
	 * the route host is stale.
	 */
	leaderLive(routeSiteId: string | null, now: number = Date.now()): boolean {
		this.tick(now);
		if (!this.mayJudge(now)) return true;
		return this.routeLive(routeSiteId, now);
	}

	/**
	 * Fresh unless a hub is named and its `hosts` row is stale by the same rule. A hub
	 * that is this host sees every peer directly; no named hub means no relay to lose.
	 */
	private viewFresh(now: number): boolean {
		const hubName = findClusterConfigValueByKey(this.db, "cluster_hub")?.value;
		if (!hubName) return true;
		const hubSite = findHostSiteIdByName(this.db, hubName)?.site_id;
		if (hubSite === this.siteId) return true;
		const hub = hubSite ? findHostRoutingRowById(this.db, hubSite) : null;
		return hub !== null && isHostFresh(hub, now, this.staleMs);
	}
}
