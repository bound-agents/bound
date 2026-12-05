import type { Database } from "bun:sqlite";
import {
	findHostSyncCryptoById,
	type SyncCryptoStatus,
	serializeSyncCryptoStatus,
	setSyncCryptoStatus,
	updateRow,
} from "@bound/core";

/**
 * Record the booted sync crypto status locally (`host_meta`, #427) and
 * advertise it cluster-wide on this host's synced `hosts.sync_crypto` column
 * (#430). Only the suite id and the sorted PSK peer site ids are published —
 * never key material. `null` (sync not configured) clears both.
 *
 * The synced write goes through the outbox and is skipped when the stored
 * advertisement already matches, so a SIGHUP that leaves PSKs untouched emits
 * no change-log row. A missing host row is a no-op (registration runs first).
 */
export function publishSyncCryptoStatus(
	db: Database,
	siteId: string,
	status: SyncCryptoStatus | null,
): void {
	setSyncCryptoStatus(db, status);
	const row = findHostSyncCryptoById(db, siteId);
	if (!row) return;
	const next = status ? serializeSyncCryptoStatus(status) : null;
	if (row.sync_crypto === next) return;
	updateRow(db, "hosts", siteId, { sync_crypto: next }, siteId);
}
