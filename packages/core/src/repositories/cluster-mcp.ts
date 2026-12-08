import type { Database } from "bun:sqlite";
import {
	CLUSTER_REMOTE_MCP_KEY_PREFIX,
	type ClusterRemoteMcpServer,
	clusterRemoteMcpKey,
	parseClusterRemoteMcpServer,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * Cluster-registered remote MCP servers (#492): `cluster_config` rows keyed
 * `mcp.remote:<name>`. Writes go through the outbox (invariant #1); a re-create
 * after a delete un-tombstones the existing row rather than colliding on the PK.
 */

export interface ClusterRemoteMcpEntry {
	server: ClusterRemoteMcpServer;
	modified_at: string;
}

/** Every live, well-formed cluster remote MCP server, ordered by name. Malformed rows are skipped. */
export function listClusterRemoteMcpServers(db: Database): ClusterRemoteMcpEntry[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at"])
			.where("key", "like", `${CLUSTER_REMOTE_MCP_KEY_PREFIX.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
			.where("deleted", "=", 0)
			.orderBy("key"),
	);
	const out: ClusterRemoteMcpEntry[] = [];
	for (const row of rows) {
		const server = parseClusterRemoteMcpServer(row.key, row.value);
		if (server) out.push({ server, modified_at: row.modified_at });
	}
	return out;
}

/** Live cluster_config rows under the prefix whose value fails validation (for doctor). */
export function listMalformedClusterRemoteMcpKeys(db: Database): string[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value"])
			.where("key", "like", `${CLUSTER_REMOTE_MCP_KEY_PREFIX.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
			.where("deleted", "=", 0)
			.orderBy("key"),
	);
	return rows
		.filter((row) => row.key.startsWith(CLUSTER_REMOTE_MCP_KEY_PREFIX))
		.filter((row) => parseClusterRemoteMcpServer(row.key, row.value) === null)
		.map((row) => row.key);
}

/** The live, well-formed server named `name`, or null. */
export function getClusterRemoteMcpServer(
	db: Database,
	name: string,
): ClusterRemoteMcpEntry | null {
	const key = clusterRemoteMcpKey(name);
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at"])
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	if (!row) return null;
	const server = parseClusterRemoteMcpServer(row.key, row.value);
	return server ? { server, modified_at: row.modified_at } : null;
}

/** Create or replace `mcp.remote:<server.name>`, un-tombstoning a deleted row. */
export function upsertClusterRemoteMcpServer(
	db: Database,
	server: ClusterRemoteMcpServer,
	siteId: string,
): void {
	const key = clusterRemoteMcpKey(server.name);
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

/** Soft-delete `mcp.remote:<name>`. Returns false when no live row existed. */
export function deleteClusterRemoteMcpServer(db: Database, name: string, siteId: string): boolean {
	const key = clusterRemoteMcpKey(name);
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
