import {
	getSyncCryptoStatus,
	listHostSyncCryptoAdvertisements,
	listSyncRecoveryConflictLines,
	listSyncRecoveryObligations,
	listSyncRecoveryRetryLines,
	listSyncRecoveryTransferLines,
	listSyncRecoveryVerificationFailures,
	listSyncState,
	parseSyncCryptoStatus,
	type SyncCryptoStatus,
	syncRecoveryConflictHeading,
} from "@bound/core";
import { parseHlc } from "@bound/shared";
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

/** One-line hint for turning on a PSK between a spoke and the hub (#427). */
export const PSK_ENABLE_HINT =
	"on the spoke run `boundctl keygen --psk`, add the printed value under psk.peers.<spoke site_id> in the hub's config.{js,json}, then run `boundctl config reload psk` on both hosts";

/**
 * The explicit PSK policy line plus actionable diagnostics comparing this
 * host's booted crypto status with each peer's advertised `hosts.sync_crypto`.
 * Works on site-id membership only; key material never reaches this function.
 */
function describeSyncCrypto(
	localSiteId: string,
	crypto: SyncCryptoStatus,
	peerSiteIds: string[],
	advertised: { site_id: string; host_name: string; sync_crypto: string | null }[],
): { policy: string; warnings: string[] } {
	const pskPeers = new Set(crypto.pskPeers);
	const protectedPeers = peerSiteIds.filter((p) => pskPeers.has(p));
	const unprotected = peerSiteIds.filter((p) => !pskPeers.has(p));
	const nameOf = (id: string): string => {
		const name = advertised.find((h) => h.site_id === id)?.host_name;
		return name ? `${name} (${id.substring(0, 8)})` : id.substring(0, 8);
	};

	let policy: string;
	if (pskPeers.size === 0) {
		policy = `PSK policy: disabled (optional). Sessions rely on ${crypto.suite} alone. To enable: ${PSK_ENABLE_HINT}.`;
	} else if (peerSiteIds.length > 0 && unprotected.length === 0) {
		policy = `PSK policy: enabled for all ${peerSiteIds.length} peer(s).`;
	} else if (peerSiteIds.length === 0) {
		policy = `PSK policy: enabled for ${pskPeers.size} configured peer(s); no peer has synced yet.`;
	} else {
		policy = `PSK policy: enabled for ${protectedPeers.length} of ${peerSiteIds.length} peer(s); without a PSK: ${unprotected.map(nameOf).join(", ")}.`;
	}

	const warnings: string[] = [];
	for (const peer of peerSiteIds) {
		const row = advertised.find((h) => h.site_id === peer);
		const peerStatus = parseSyncCryptoStatus(row?.sync_crypto);
		if (!peerStatus) continue;
		if (peerStatus.suite !== crypto.suite) {
			warnings.push(
				`suite: ${nameOf(peer)} booted ${peerStatus.suite}, this host booted ${crypto.suite}; set the same sync.crypto_suite on both and restart`,
			);
		}
		const localHas = pskPeers.has(peer);
		const peerHas = peerStatus.pskPeers.includes(localSiteId);
		if (localHas && !peerHas) {
			warnings.push(
				`psk: this host has a PSK for ${nameOf(peer)}, but the peer has none for this host; handshakes fail until both sides hold the same key (add it on the peer, or remove it here), then run \`boundctl config reload psk\``,
			);
		} else if (!localHas && peerHas) {
			warnings.push(
				`psk: ${nameOf(peer)} has a PSK for this host, but this host has none for it; handshakes fail until both sides hold the same key (add it here, or remove it on the peer), then run \`boundctl config reload psk\``,
			);
		}
	}
	return { policy, warnings };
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
				`Pre-shared keys: ${pskPeers.size === 0 ? "none configured" : `${pskPeers.size} peer(s)`}`,
			);
			const peerSiteIds = listSyncState(db).map((r) => r.peer_site_id);
			const { policy, warnings } = describeSyncCrypto(
				localSiteId,
				crypto,
				peerSiteIds,
				listHostSyncCryptoAdvertisements(db),
			);
			console.log(`${policy}\n`);
			if (warnings.length > 0) {
				console.log("⚠ Sync crypto mismatches:");
				for (const w of warnings) console.log(`  ${w}`);
				console.log();
			}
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

		// This CLI can open a database before an upgraded daemon has applied its schema.
		const gaps = db
			.query(
				"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sync_recovery_obligations'",
			)
			.get()
			? listSyncRecoveryObligations(db)
			: [];
		const gapsByPeer = new Map(gaps.map((gap) => [gap.peer_site_id, gap]));
		const conflicts = listSyncRecoveryConflictLines(db);
		const verificationFailures = listSyncRecoveryVerificationFailures(db);
		const retries = listSyncRecoveryRetryLines(db);
		const transfers = listSyncRecoveryTransferLines(db);
		if (
			gaps.length > 0 ||
			conflicts.size > 0 ||
			verificationFailures.length > 0 ||
			retries.size > 0 ||
			transfers.size > 0
		) {
			const peerLabel = (id: string) => {
				const name = hosts.find((host) => host.site_id === id)?.host_name;
				return name ? `${name} (${id})` : id;
			};
			console.log("Pending sync recovery (local to this host):");
			for (const gap of gaps) {
				const id = gap.peer_site_id;
				console.log(
					`  ${peerLabel(id)}: outbound replay paused (first missed write: ${parseHlc(gap.first_missed_hlc)[0]})`,
				);
				for (const line of conflicts.get(id) ?? []) console.log(line);
				conflicts.delete(id);
			}
			for (const [id, diagnostics] of conflicts) {
				console.log(`  ${peerLabel(id)}: ${syncRecoveryConflictHeading(diagnostics)}`);
				for (const line of diagnostics) console.log(line);
			}
			for (const { peer_site_id: id, reason } of verificationFailures) {
				console.log(`  ${peerLabel(id)}: recovery verification blocked: ${reason}`);
				if (reason === "deadline-exceeded") {
					const site = /^[a-z0-9][a-z0-9_-]*$/i.test(id) ? id : "<peer-site-id>";
					console.log(
						`    After addressing the timeout, run on this host: boundctl sync-recovery-reset ${site} --yes`,
					);
				}
			}
			for (const [id, line] of retries) console.log(`  ${peerLabel(id)}: ${line}`);
			for (const [id, line] of transfers) console.log(`  ${peerLabel(id)}: ${line}`);
			console.log();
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
				if (gapsByPeer.has(state.peer_site_id)) {
					pending = "paused";
				} else if (state.last_sent !== null) {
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
