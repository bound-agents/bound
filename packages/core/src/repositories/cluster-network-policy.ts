import type { Database } from "bun:sqlite";
import {
	CLUSTER_NETWORK_POLICY_KEY,
	type ClusterNetworkPolicy,
	parseClusterNetworkPolicy,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getOne, queryBuilder } from "../query-builder";

/**
 * Replicated network access policy (#590): one `cluster_config` row keyed
 * `network.policy`. Writes go through the outbox (invariant #1); a re-set after
 * a clear un-tombstones the existing row rather than colliding on the PK.
 */

export type ClusterNetworkPolicyState =
	| { status: "unset" }
	| { status: "ok"; policy: ClusterNetworkPolicy; modified_at: string }
	| { status: "invalid"; modified_at: string };

/** The live cluster network policy: unset, parsed, or present but malformed. */
export function getClusterNetworkPolicy(db: Database): ClusterNetworkPolicyState {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["value", "modified_at"])
			.where("key", "=", CLUSTER_NETWORK_POLICY_KEY)
			.where("deleted", "=", 0),
	);
	if (!row) return { status: "unset" };
	const policy = parseClusterNetworkPolicy(row.value);
	return policy === "invalid"
		? { status: "invalid", modified_at: row.modified_at }
		: { status: "ok", policy, modified_at: row.modified_at };
}

/** Create or replace the cluster network policy, un-tombstoning a cleared row. */
export function setClusterNetworkPolicy(
	db: Database,
	policy: ClusterNetworkPolicy,
	siteId: string,
): void {
	const value = JSON.stringify(policy);
	const existing = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", CLUSTER_NETWORK_POLICY_KEY),
	);
	if (existing) {
		updateRow(db, "cluster_config", CLUSTER_NETWORK_POLICY_KEY, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{
				key: CLUSTER_NETWORK_POLICY_KEY,
				value,
				modified_at: new Date().toISOString(),
				deleted: 0,
			},
			siteId,
		);
	}
}

/** Soft-delete the cluster network policy. Returns false when no live row existed. */
export function clearClusterNetworkPolicy(db: Database, siteId: string): boolean {
	const live = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", CLUSTER_NETWORK_POLICY_KEY)
			.where("deleted", "=", 0),
	);
	if (!live) return false;
	softDelete(db, "cluster_config", CLUSTER_NETWORK_POLICY_KEY, siteId);
	return true;
}
