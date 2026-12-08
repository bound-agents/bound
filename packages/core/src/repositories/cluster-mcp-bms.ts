import type { Database } from "bun:sqlite";
import {
	CLUSTER_BMS_MCP_KEY_PREFIX,
	type ClusterBmsMcpServer,
	clusterBmsMcpKey,
	parseClusterBmsMcpServer,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * BMS-jailed local MCP servers (#467): `cluster_config` rows keyed
 * `mcp.bms:<name>`. Writes go through the outbox (invariant #1); a re-create
 * after a delete un-tombstones the existing row rather than colliding on the PK.
 */

export interface ClusterBmsMcpEntry {
	server: ClusterBmsMcpServer;
	modified_at: string;
}

const KEY_LIKE = `${CLUSTER_BMS_MCP_KEY_PREFIX.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Every live, well-formed BMS-jailed MCP server, ordered by name. Malformed rows are skipped. */
export function listClusterBmsMcpServers(db: Database): ClusterBmsMcpEntry[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at"])
			.where("key", "like", KEY_LIKE)
			.where("deleted", "=", 0)
			.orderBy("key"),
	);
	const out: ClusterBmsMcpEntry[] = [];
	for (const row of rows) {
		const server = parseClusterBmsMcpServer(row.key, row.value);
		if (server) out.push({ server, modified_at: row.modified_at });
	}
	return out;
}

/** The live, well-formed BMS server named `name`, or null. */
export function getClusterBmsMcpServer(db: Database, name: string): ClusterBmsMcpEntry | null {
	const key = clusterBmsMcpKey(name);
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at"])
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	if (!row) return null;
	const server = parseClusterBmsMcpServer(row.key, row.value);
	return server ? { server, modified_at: row.modified_at } : null;
}

/** Create or replace `mcp.bms:<server.name>`, un-tombstoning a deleted row. */
export function upsertClusterBmsMcpServer(
	db: Database,
	server: ClusterBmsMcpServer,
	siteId: string,
): void {
	const key = clusterBmsMcpKey(server.name);
	const value = JSON.stringify(server);
	const existing = getOne(
		db,
		queryBuilder.selectFrom("cluster_config").select("key").where("key", "=", key),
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
}

/** Soft-delete `mcp.bms:<name>`. Returns false when no live row existed. */
export function deleteClusterBmsMcpServer(db: Database, name: string, siteId: string): boolean {
	const key = clusterBmsMcpKey(name);
	const live = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	if (!live) return false;
	softDelete(db, "cluster_config", key, siteId);
	return true;
}
