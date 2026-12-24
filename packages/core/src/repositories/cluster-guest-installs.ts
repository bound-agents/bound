import type { Database } from "bun:sqlite";
import {
	CLUSTER_GUEST_INSTALLS_KEY,
	type ClusterGuestInstalls,
	clusterGuestInstallsSchema,
	EMPTY_GUEST_INSTALLS,
	isEmptyGuestInstalls,
	normalizeGuestInstalls,
	parseClusterGuestInstalls,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getOne, queryBuilder } from "../query-builder";

/**
 * Replicated guest install declaration (#817): one `cluster_config` row keyed
 * `sandbox.guest_installs` naming what the `bms_bash` guest installed
 * deliberately. Writes go through the outbox (invariant #1); an emptied
 * declaration is soft-deleted, and a later add un-tombstones the row.
 */

export type ClusterGuestInstallsState =
	| { status: "unset" }
	| { status: "ok"; installs: ClusterGuestInstalls; modified_at: string }
	| { status: "invalid"; modified_at: string };

/** The live declaration: unset, parsed, or present but malformed. */
export function getClusterGuestInstalls(db: Database): ClusterGuestInstallsState {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["value", "modified_at"])
			.where("key", "=", CLUSTER_GUEST_INSTALLS_KEY)
			.where("deleted", "=", 0),
	);
	if (!row) return { status: "unset" };
	const installs = parseClusterGuestInstalls(row.value);
	return installs === "invalid"
		? { status: "invalid", modified_at: row.modified_at }
		: { status: "ok", installs, modified_at: row.modified_at };
}

/**
 * Replace the declaration. An empty one clears the row. Throws when the value
 * fails validation (a bad name or too many entries). Returns the stored value.
 */
export function setClusterGuestInstalls(
	db: Database,
	installs: ClusterGuestInstalls,
	siteId: string,
): ClusterGuestInstalls {
	const normalized = normalizeGuestInstalls(clusterGuestInstallsSchema.parse(installs));
	const existing = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "deleted"])
			.where("key", "=", CLUSTER_GUEST_INSTALLS_KEY),
	);
	if (isEmptyGuestInstalls(normalized)) {
		if (existing && existing.deleted === 0) {
			softDelete(db, "cluster_config", CLUSTER_GUEST_INSTALLS_KEY, siteId);
		}
		return normalized;
	}
	const value = JSON.stringify(normalized);
	if (existing) {
		updateRow(db, "cluster_config", CLUSTER_GUEST_INSTALLS_KEY, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{
				key: CLUSTER_GUEST_INSTALLS_KEY,
				value,
				modified_at: new Date().toISOString(),
				deleted: 0,
			},
			siteId,
		);
	}
	return normalized;
}

/** The current declaration, treating unset and malformed as empty. */
function currentInstalls(db: Database): ClusterGuestInstalls {
	const state = getClusterGuestInstalls(db);
	return state.status === "ok" ? state.installs : EMPTY_GUEST_INSTALLS;
}

/** Add names to the declaration. Throws on an invalid name or a full list. */
export function addClusterGuestInstalls(
	db: Database,
	add: Partial<ClusterGuestInstalls>,
	siteId: string,
): ClusterGuestInstalls {
	const current = currentInstalls(db);
	return setClusterGuestInstalls(
		db,
		{
			packages: [...current.packages, ...(add.packages ?? [])],
			runtimes: [...current.runtimes, ...(add.runtimes ?? [])],
		},
		siteId,
	);
}

/** Remove names from the declaration; names it does not hold are ignored. */
export function removeClusterGuestInstalls(
	db: Database,
	remove: Partial<ClusterGuestInstalls>,
	siteId: string,
): ClusterGuestInstalls {
	const current = currentInstalls(db);
	const packages = new Set(remove.packages ?? []);
	const runtimes = new Set<string>(remove.runtimes ?? []);
	return setClusterGuestInstalls(
		db,
		{
			packages: current.packages.filter((p) => !packages.has(p)),
			runtimes: current.runtimes.filter((r) => !runtimes.has(r)),
		},
		siteId,
	);
}
