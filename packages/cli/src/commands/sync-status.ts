import { getSyncCryptoStatus } from "@bound/core";
import { openBoundDBWithSite, resolveDataDir } from "../lib/db";

export interface SyncStatusArgs {
	configDir?: string;
}

interface SyncStateRow {
	peer_site_id: string;
	last_sync_at: string | null;
	last_sent: string | null;
	last_received: string | null;
	sync_errors: number;
}

interface ChangeLogRow {
	total: number;
	latest: string | null;
}

interface HostRow {
	site_id: string;
	host_name: string;
	online_at: string | null;
	modified_at: string | null;
}

export async function runSyncStatus(args: SyncStatusArgs): Promise<void> {
	const dataDir = resolveDataDir(args.configDir);
	console.log("Checking sync status...\n");

	const { db, siteId: localSiteId } = openBoundDBWithSite(dataDir);
	try {
		console.log(`Local site_id: ${localSiteId}\n`);

		// #427: the crypto suite and PSK-protected peers the daemon booted with.
		// Recorded at daemon boot and on SIGHUP; membership only, never key material.
		const crypto = getSyncCryptoStatus(db);
		const pskPeers = new Set(crypto?.pskPeers ?? []);
		if (crypto) {
			console.log(`Sync crypto suite: ${crypto.suite}`);
			console.log(
				`Pre-shared keys: ${pskPeers.size === 0 ? "none configured" : `${pskPeers.size} peer(s)`}\n`,
			);
		} else {
			console.log(
				"Sync crypto suite: unknown (daemon has not recorded it; start or restart bound)\n",
			);
		}

		// Query change_log for total entries
		const changeLogRow = db
			.query("SELECT COUNT(*) as total, MAX(hlc) as latest FROM change_log")
			.get() as ChangeLogRow;

		console.log(
			`Change log: ${changeLogRow.total} entries, latest hlc: ${changeLogRow.latest ?? "none"}\n`,
		);

		// Query hosts
		const hosts = db
			.query("SELECT site_id, host_name, online_at, modified_at FROM hosts WHERE deleted = 0")
			.all() as HostRow[];

		if (hosts.length > 0) {
			console.log("Registered hosts:");
			for (const host of hosts) {
				const siteIdShort = host.site_id.substring(0, 8);
				const startedAt = host.online_at ? new Date(host.online_at).toLocaleString() : "never";
				const lastSeen = host.modified_at ? new Date(host.modified_at).toLocaleString() : "never";
				console.log(
					`  ${host.host_name} (${siteIdShort}...) - last seen: ${lastSeen}, started: ${startedAt}`,
				);
			}
			console.log();
		} else {
			console.log("No hosts registered.\n");
		}

		// Query sync_state
		const syncStates = db
			.query(
				"SELECT peer_site_id, last_sync_at, last_sent, last_received, sync_errors FROM sync_state",
			)
			.all() as SyncStateRow[];

		if (syncStates.length === 0) {
			console.log("No peer sync state found.");
		} else {
			console.log("Peer sync status:");
			console.log("┌────────────┬──────────────────────┬────────────┬─────────────────┬─────────┐");
			console.log("│ Site ID    │ Last Sync            │ Pending    │ Errors          │ PSK     │");
			console.log("├────────────┼──────────────────────┼────────────┼─────────────────┼─────────┤");

			for (const state of syncStates) {
				const siteIdShort = `${state.peer_site_id.substring(0, 8)}..`;
				const lastSync = state.last_sync_at
					? new Date(state.last_sync_at).toLocaleString()
					: "never";
				// With HLC cursors, count pending events by querying change_log
				let pending: string | number = "?";
				if (state.last_sent !== null) {
					const pendingRow = db
						.query("SELECT COUNT(*) as count FROM change_log WHERE hlc > ?")
						.get(state.last_sent) as { count: number } | undefined;
					pending = pendingRow?.count ?? 0;
				}
				const errors = state.sync_errors || 0;
				const psk = crypto ? (pskPeers.has(state.peer_site_id) ? "yes" : "no") : "?";

				console.log(
					`│ ${siteIdShort.padEnd(10)} │ ${lastSync.padEnd(20)} │ ${String(pending).padEnd(10)} │ ${String(errors).padEnd(15)} │ ${psk.padEnd(7)} │`,
				);
			}

			console.log("└────────────┴──────────────────────┴────────────┴─────────────────┴─────────┘");
			console.log();
		}

		// The durable_work spool is the sole relay store.
		const spool = db
			.query(
				"SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE consumed_at IS NULL) as pending FROM durable_work",
			)
			.get() as { total: number; pending: number } | null;
		console.log("Relay: durable work spool");
		console.log(`  spool: ${spool?.pending ?? 0} pending, ${spool?.total ?? 0} total`);
		console.log();
	} finally {
		db.close();
	}
}
