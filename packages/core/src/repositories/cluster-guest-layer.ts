import type { Database } from "bun:sqlite";
import {
	type ClusterGuestLayer,
	clusterGuestLayerKey,
	clusterGuestLayerSchema,
	parseClusterGuestLayer,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getOne, queryBuilder } from "../query-builder";

/**
 * Replicated guest root layer pointer (#817): one `cluster_config` row per
 * distro keyed `sandbox.guest_layer.<distro>`. Writes go through the outbox
 * (invariant #1); clearing soft-deletes, and a later publish un-tombstones
 * the row. Reads validate, because the row arrives from peers.
 */

export type ClusterGuestLayerState =
	| { status: "unset" }
	| { status: "ok"; layer: ClusterGuestLayer; modified_at: string }
	| { status: "invalid"; modified_at: string };

/** The live layer row of `distro`: unset, parsed, or present but malformed. */
export function getClusterGuestLayer(db: Database, distro: string): ClusterGuestLayerState {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["value", "modified_at"])
			.where("key", "=", clusterGuestLayerKey(distro))
			.where("deleted", "=", 0),
	);
	if (!row) return { status: "unset" };
	const layer = parseClusterGuestLayer(row.value);
	return layer === "invalid"
		? { status: "invalid", modified_at: row.modified_at }
		: { status: "ok", layer, modified_at: row.modified_at };
}

/**
 * Publish `layer` as `distro`'s row. Throws when the distro name or the value
 * fails validation, leaving the stored row alone. Returns the stored value.
 */
export function publishClusterGuestLayer(
	db: Database,
	distro: string,
	layer: ClusterGuestLayer,
	siteId: string,
): ClusterGuestLayer {
	const key = clusterGuestLayerKey(distro);
	const parsed = clusterGuestLayerSchema.parse(layer);
	const value = JSON.stringify(parsed);
	const existing = getOne(
		db,
		queryBuilder.selectFrom("cluster_config").select(["key"]).where("key", "=", key),
	);
	if (existing) {
		updateRow(db, "cluster_config", key, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key, value, modified_at: new Date().toISOString(), deleted: 0 },
			siteId,
		);
	}
	return parsed;
}

/** Clear `distro`'s row. Returns whether a live row was cleared. */
export function clearClusterGuestLayer(db: Database, distro: string, siteId: string): boolean {
	const key = clusterGuestLayerKey(distro);
	const existing = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key"])
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	if (!existing) return false;
	softDelete(db, "cluster_config", key, siteId);
	return true;
}
