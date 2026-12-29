import type { Database } from "bun:sqlite";
import { insertRow, updateRow } from "./change-log.js";
import { isHostFresh, PLATFORM_HOST_STALE_THRESHOLD_MS } from "./platform-routing.js";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
} from "./repositories/cluster-config.js";
import { findHostRoutingRowById, findHostSiteIdByName } from "./repositories/hosts.js";

/**
 * The hub's view of which peers hold an authenticated sync connection to it, or
 * held one within the last grace period (#1042). Heartbeats ride the changelog,
 * so a peer whose outbound changelog is backlogged looks offline to everyone
 * else while it is connected and running turns. Spokes connect only to the hub,
 * so the hub publishes the set.
 *
 * Each peer carries its own horizon in `until`: the hub's clock at its last
 * sight of the peer plus the grace period. A connected peer's horizon moves
 * forward on every refresh; a departed peer's stays where its departure put it,
 * and a restarted hub reads the horizons back instead of granting a new grace
 * period. Every host lists a peer until its horizon, so nothing extends a
 * listing past the hub's last sight of the peer plus one grace period, and a set
 * nobody refreshes (a stopped, rolled-back or demoted hub, or a write that
 * failed) empties on its own. See "Connected-peers timing" in
 * docs/design/agent-system.md for the invariant these times satisfy.
 */
export const CONNECTED_PEERS_KEY = "sync.connected_peers";

/** `cluster_config` key naming the hub host (set by `boundctl set-hub`). */
const CLUSTER_HUB_KEY = "cluster_hub";
/** Site id → horizon, ms since the epoch on the hub's clock. */
type ConnectedPeerHorizons = Record<string, number>;
interface ConnectedPeersValue {
	hub: string;
	/** Publisher's clock at the write, ISO 8601. */
	at: string;
	until: ConnectedPeerHorizons;
}

function parseConnectedPeers(raw: string | undefined): ConnectedPeersValue | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as { hub?: unknown; at?: unknown; until?: unknown };
		// A value from an older build has no `until` and lists nothing.
		if (typeof value.hub !== "string" || typeof value.until !== "object" || !value.until) {
			return null;
		}
		const until: ConnectedPeerHorizons = {};
		for (const [peer, iso] of Object.entries(value.until as Record<string, unknown>)) {
			const ms = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
			if (!Number.isNaN(ms)) until[peer] = ms;
		}
		return { hub: value.hub, at: typeof value.at === "string" ? value.at : "", until };
	} catch {
		return null;
	}
}

/**
 * Record `horizons` as the hub's connected set. The hub calls this when a new
 * peer connects, when a departed peer's grace period runs out, and on every tick
 * of its refresh timer, which moves each connected peer's horizon forward. An
 * empty set already published is not rewritten.
 */
export function publishConnectedPeers(
	db: Database,
	hubSiteId: string,
	horizons: ConnectedPeerHorizons,
	nowMs = Date.now(),
): void {
	const until: Record<string, string> = {};
	for (const peer of Object.keys(horizons).sort()) {
		if (peer !== hubSiteId) until[peer] = new Date(horizons[peer] as number).toISOString();
	}
	const current = parseConnectedPeers(findClusterConfigValueByKey(db, CONNECTED_PEERS_KEY)?.value);
	if (
		Object.keys(until).length === 0 &&
		current?.hub === hubSiteId &&
		Object.keys(current.until).length === 0
	) {
		return;
	}
	const at = new Date(nowMs).toISOString();
	const value = JSON.stringify({ hub: hubSiteId, at, until });
	if (findClusterConfigKeyByKeyIncludingDeleted(db, CONNECTED_PEERS_KEY) !== null) {
		updateRow(db, "cluster_config", CONNECTED_PEERS_KEY, { value, deleted: 0 }, hubSiteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key: CONNECTED_PEERS_KEY, value, modified_at: at, deleted: 0 },
			hubSiteId,
		);
	}
}

/**
 * The horizons `hubSiteId` itself last published, so a restarted hub keeps each
 * peer listed only for what remains of its grace period.
 */
export function readPublishedConnectedPeers(
	db: Database,
	hubSiteId: string,
): ConnectedPeerHorizons {
	const value = parseConnectedPeers(findClusterConfigValueByKey(db, CONNECTED_PEERS_KEY)?.value);
	return value?.hub === hubSiteId ? value.until : {};
}

/**
 * Peers the hub lists at `nowMs`: those whose horizon has not passed. Empty when
 * nothing is published or `cluster_hub` names a different host. A horizon more
 * than two staleness windows ahead of the reader comes from a clock far ahead
 * and is ignored.
 */
export function listHubConnectedPeers(
	db: Database,
	nowMs = Date.now(),
	staleMs = PLATFORM_HOST_STALE_THRESHOLD_MS,
): Set<string> {
	const value = parseConnectedPeers(findClusterConfigValueByKey(db, CONNECTED_PEERS_KEY)?.value);
	if (!value) return new Set();
	const hubName = findClusterConfigValueByKey(db, CLUSTER_HUB_KEY)?.value;
	const namedHub = hubName ? findHostSiteIdByName(db, hubName)?.site_id : undefined;
	if (namedHub && namedHub !== value.hub) return new Set();
	const listed = new Set<string>();
	for (const [peer, until] of Object.entries(value.until)) {
		if (until > nowMs && until - nowMs < 2 * staleMs) listed.add(peer);
	}
	return listed;
}
/**
 * Whether `siteId` can be reached now: its heartbeat is fresh, or the hub
 * lists it (#1042). A host that is neither is offline.
 */
export function isHostReachable(
	db: Database,
	siteId: string,
	nowMs = Date.now(),
	staleMs = PLATFORM_HOST_STALE_THRESHOLD_MS,
): boolean {
	const host = findHostRoutingRowById(db, siteId);
	if (!host) return false;
	return isHostFresh(host, nowMs, staleMs) || listHubConnectedPeers(db, nowMs, staleMs).has(siteId);
}

/**
 * A reachability predicate over host rows for one routing pass (#1045): a row
 * counts when its heartbeat is within `staleMs` or the hub lists it. The hub's
 * set is read once here, so callers filtering many candidate rows add one
 * `cluster_config` read per pass, not one per row.
 */
export function hostReachability(
	db: Database,
	nowMs = Date.now(),
	staleMs = PLATFORM_HOST_STALE_THRESHOLD_MS,
): (row: { site_id: string; modified_at: string | null; online_at: string | null }) => boolean {
	const listed = listHubConnectedPeers(db, nowMs, staleMs);
	return (row) => isHostFresh(row, nowMs, staleMs) || listed.has(row.site_id);
}
