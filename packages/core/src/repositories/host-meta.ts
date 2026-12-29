import type { Database } from "bun:sqlite";
import { getAll, getOne, queryBuilder } from "../query-builder";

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
 * Canonical JSON encoding of a sync crypto status: `{suite, pskPeers}` with the
 * peer site ids sorted, so an unchanged status always serializes to the same
 * bytes. Shared by the local `host_meta` record and the synced
 * `hosts.sync_crypto` advertisement (#430).
 */
export function serializeSyncCryptoStatus(status: SyncCryptoStatus): string {
	return JSON.stringify({ suite: status.suite, pskPeers: [...status.pskPeers].sort() });
}

/** Parse a serialized sync crypto status; null when absent or malformed. */
export function parseSyncCryptoStatus(raw: string | null | undefined): SyncCryptoStatus | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { suite?: unknown; pskPeers?: unknown } | null;
		if (!parsed || typeof parsed.suite !== "string" || !Array.isArray(parsed.pskPeers)) {
			return null;
		}
		const pskPeers = parsed.pskPeers.filter((p): p is string => typeof p === "string");
		return { suite: parsed.suite, pskPeers };
	} catch {
		return null;
	}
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
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)", [
		SYNC_CRYPTO_STATUS_KEY,
		serializeSyncCryptoStatus(status),
	]);
}

/** A cancel this host keeps restoring until `until` (epoch ms); `deleted` keeps the task deleted too. */
export interface KeptCancel {
	until: number;
	deleted: boolean;
}

const keptCancelPrefix = (siteId: string) => `kept_cancel:${siteId}:`;

/**
 * Cancels `siteId` restores if the running host overturns them (#1032, #1049).
 * Each is a row in the local, unsynced `host_meta` table, so a cancel made by
 * `boundctl` or before a daemon restart is still restored by the daemon, and
 * no two writers rewrite the same row.
 */
export function getKeptCancels(db: Database, siteId: string): Map<string, KeptCancel> {
	const prefix = keptCancelPrefix(siteId);
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("host_meta")
			.select(["key", "value"])
			.where("key", ">=", prefix)
			.where("key", "<", `${prefix}\uffff`),
	);
	const kept = new Map<string, KeptCancel>();
	for (const row of rows) {
		try {
			const entry = JSON.parse(row.value) as { until?: unknown; deleted?: unknown } | null;
			if (typeof entry?.until === "number") {
				kept.set(row.key.slice(prefix.length), {
					until: entry.until,
					deleted: entry.deleted === true,
				});
			}
		} catch {
			// A malformed row keeps nothing; forgetting it below is not needed.
		}
	}
	return kept;
}

/** Record (or replace) a kept cancel. `host_meta` is unsynced, so the write skips the outbox. */
export function keepCancel(db: Database, siteId: string, taskId: string, entry: KeptCancel): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)", [
		`${keptCancelPrefix(siteId)}${taskId}`,
		JSON.stringify(entry),
	]);
}

/** Stop restoring a cancel. */
export function forgetKeptCancel(db: Database, siteId: string, taskId: string): void {
	db.run("DELETE FROM host_meta WHERE key = ?", [`${keptCancelPrefix(siteId)}${taskId}`]);
}
/** The recorded sync crypto status, or null when none was recorded or it is malformed. */
export function getSyncCryptoStatus(db: Database): SyncCryptoStatus | null {
	return parseSyncCryptoStatus(getHostMetaValue(db, SYNC_CRYPTO_STATUS_KEY));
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
