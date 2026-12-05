import type { Database } from "bun:sqlite";
import { getOne, queryBuilder } from "../query-builder";

/** Single-table access for the local, unsynced `host_meta` key/value table. */
export function getHostMetaValue(db: Database, key: string): string | null {
	const row = getOne(
		db,
		queryBuilder.selectFrom("host_meta").select("value").where("key", "=", key),
	);
	return row?.value ?? null;
}

export function getHostMetaSiteId(db: Database): string {
	return getHostMetaValue(db, "site_id") ?? "unknown";
}

export function getHostMetaHostName(db: Database): string | null {
	return getHostMetaValue(db, "host_name");
}

/** `host_meta` key holding the daemon's booted sync crypto status (#427). */
export const SYNC_CRYPTO_STATUS_KEY = "sync_crypto_status";

/**
 * The sync crypto status the running daemon booted with: the active
 * `crypto_suite` and the site ids that have a pre-shared key configured.
 * Holds booleans-by-membership only — never key material.
 */
export interface SyncCryptoStatus {
	suite: string;
	pskPeers: string[];
}

/**
 * Record (or clear, with `null`) the booted sync crypto status. `host_meta` is
 * local and unsynced, so the write skips the change-log outbox.
 */
export function setSyncCryptoStatus(db: Database, status: SyncCryptoStatus | null): void {
	if (status === null) {
		db.run("DELETE FROM host_meta WHERE key = ?", [SYNC_CRYPTO_STATUS_KEY]);
		return;
	}
	const value = JSON.stringify({ suite: status.suite, pskPeers: [...status.pskPeers].sort() });
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)", [
		SYNC_CRYPTO_STATUS_KEY,
		value,
	]);
}

/** The recorded sync crypto status, or null when none was recorded or it is malformed. */
export function getSyncCryptoStatus(db: Database): SyncCryptoStatus | null {
	const raw = getHostMetaValue(db, SYNC_CRYPTO_STATUS_KEY);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { suite?: unknown; pskPeers?: unknown };
		if (typeof parsed.suite !== "string" || !Array.isArray(parsed.pskPeers)) return null;
		const pskPeers = parsed.pskPeers.filter((p): p is string => typeof p === "string");
		return { suite: parsed.suite, pskPeers };
	} catch {
		return null;
	}
}

/** Returns the persisted `site_id`, minting and storing one on first boot. */
export function ensureHostMetaSiteId(
	db: Database,
	mint: () => string,
): {
	siteId: string;
	created: boolean;
} {
	const existing = getHostMetaValue(db, "site_id");
	if (existing) return { siteId: existing, created: false };
	const siteId = mint();
	db.run("INSERT INTO host_meta (key, value) VALUES (?, ?)", ["site_id", siteId]);
	return { siteId, created: true };
}
