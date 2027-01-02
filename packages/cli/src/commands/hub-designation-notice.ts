import type { Database } from "bun:sqlite";
import { listHostSyncTargets } from "@bound/core";

/**
 * Peers that keep dialing their own `sync.hub` after the `cluster_hub`
 * designation changes: every registered host except this one and the
 * designated hub, sorted by host name.
 */
function listSpokesNeedingHubConfig(
	db: Database,
	localSiteId: string,
	newHub: string,
): Array<{ site_id: string; host_name: string }> {
	return listHostSyncTargets(db)
		.filter((host) => host.site_id !== localSiteId && host.host_name !== newHub)
		.map(({ site_id, host_name }) => ({ site_id, host_name }))
		.sort((a, b) => a.host_name.localeCompare(b.host_name));
}

/**
 * Prints what a designation change did and did not do. Writing `cluster_hub`
 * never moves a spoke's WebSocket connection: each spoke dials the URL in its
 * own `sync.hub` config until that config changes and the daemon restarts.
 */
export function printHubDesignationNotice(db: Database, localSiteId: string, newHub: string): void {
	console.log(`The cluster_hub designation is now: ${newHub}`);
	console.log(
		"Spoke connections have NOT moved. Each spoke keeps syncing with the hub URL in its own sync.hub config.",
	);
	const spokes = listSpokesNeedingHubConfig(db, localSiteId, newHub);
	if (spokes.length === 0) {
		console.log("No other registered spokes found.");
		return;
	}
	console.log(
		`Before taking down the old hub, set sync.hub (and the keyring entry) to ${newHub}'s URL and restart Bound on:`,
	);
	for (const spoke of spokes) {
		console.log(`  - ${spoke.host_name} (${spoke.site_id})`);
	}
	console.log("Then confirm each connection with `boundctl sync-status` on the new hub.");
}
