import type { Database } from "bun:sqlite";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * `cluster_config` is keyed by `key`, not `id`.
 *
 * cluster_config now soft-deletes (invariant #2): live reads filter `deleted = 0`.
 * The existence-probe variant below intentionally does NOT filter — writers use it
 * to detect a tombstoned row so a re-set UPDATEs (un-tombstones) rather than
 * colliding on the `key` PK with an INSERT.
 */

/**
 * Resolve a single LIVE cluster_config row's `value` by key, or null if absent/tombstoned.
 * (context-assembly persona load, leader lookup, scheduler emergency_stop check)
 */
export function findClusterConfigValueByKey(db: Database, key: string): { value: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("value")
			.where("key", "=", key)
			.where("deleted", "=", 0)
			.limit(1),
	);
}

/**
 * Resolve a single LIVE cluster_config row's `value` and `modified_at` by key,
 * or null if absent/tombstoned. (agent-name route: the value plus its LWW stamp)
 */
export function findClusterConfigEntryByKey(
	db: Database,
	key: string,
): { value: string; modified_at: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["value", "modified_at"])
			.where("key", "=", key)
			.where("deleted", "=", 0)
			.limit(1),
	);
}

/**
 * Existence check for a LIVE cluster_config row, returning its `key` or null.
 */
export function findClusterConfigKeyByKey(db: Database, key: string): { key: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
}

/**
 * Existence check that INCLUDES tombstoned rows. Use this on the write path to
 * decide UPDATE-vs-INSERT: a soft-deleted row still occupies the `key` PK, so a
 * re-set must UPDATE (setting deleted = 0) rather than INSERT a colliding row.
 */
export function findClusterConfigKeyByKeyIncludingDeleted(
	db: Database,
	key: string,
): { key: string } | null {
	return getOne(db, queryBuilder.selectFrom("cluster_config").select("key").where("key", "=", key));
}

/**
 * A cluster_config row's `value`, `modified_at`, and `deleted` by key, tombstones
 * included; null when the key was never written. For readers that order a
 * deletion against other rows' LWW stamps.
 */
export function findClusterConfigRowByKeyIncludingDeleted(
	db: Database,
	key: string,
): { value: string; modified_at: string; deleted: number | null } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["value", "modified_at", "deleted"])
			.where("key", "=", key),
	);
}

/** Every LIVE cluster_config row whose key starts with `prefix`, ordered by key. */
export function listClusterConfigEntriesByPrefix(
	db: Database,
	prefix: string,
): Array<{ key: string; value: string; modified_at: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at"])
			// No ESCAPE clause is emitted, so `%`/`_` in the prefix stay wildcards
			// that can only over-match; the exact `startsWith` filter below trims it.
			.where("key", "like", `${prefix}%`)
			.where("deleted", "=", 0)
			.orderBy("key"),
	).filter((row) => row.key.startsWith(prefix));
}
