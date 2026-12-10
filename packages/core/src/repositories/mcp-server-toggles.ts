import type { Database } from "bun:sqlite";
import { insertRow, softDelete, updateRow } from "../change-log";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	listClusterConfigEntriesByPrefix,
} from "./cluster-config";

/**
 * Operator per-server on/off toggles for MCP servers (#167): `cluster_config`
 * rows keyed `mcp.disabled_server:<name>`. A live row means the server is
 * switched off on every host; enabling tombstones the row. One key per server
 * so concurrent toggles of different servers never collide under LWW. Applies
 * to every source — host-local `mcp.json`, cluster-registered remote, BMS-jailed,
 * and built-in servers.
 */
const MCP_DISABLED_SERVER_KEY_PREFIX = "mcp.disabled_server:";

function disabledServerKey(serverName: string): string {
	return `${MCP_DISABLED_SERVER_KEY_PREFIX}${serverName}`;
}

/** Names of every server the operator switched off; empty when none. */
export function listMcpDisabledServers(db: Database): Set<string> {
	return new Set(
		listClusterConfigEntriesByPrefix(db, MCP_DISABLED_SERVER_KEY_PREFIX).map((row) =>
			row.key.slice(MCP_DISABLED_SERVER_KEY_PREFIX.length),
		),
	);
}

/** True when the operator switched `serverName` off. */
export function isMcpServerDisabled(db: Database, serverName: string): boolean {
	return listMcpDisabledServers(db).has(serverName);
}

/**
 * Switch one server on or off cluster-wide. Returns true when a row changed;
 * a no-op toggle writes nothing.
 */
export function setMcpServerEnabled(
	db: Database,
	serverName: string,
	enabled: boolean,
	siteId: string,
): boolean {
	const key = disabledServerKey(serverName);
	const existing = findClusterConfigKeyByKeyIncludingDeleted(db, key);
	const currentlyDisabled = isMcpServerDisabled(db, serverName);
	if (currentlyDisabled !== enabled) return false;
	if (enabled) {
		if (existing) softDelete(db, "cluster_config", key, siteId);
		return true;
	}
	const value = JSON.stringify({ disabled: true });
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
	return true;
}

/**
 * Drop the on/off toggle of a server that no longer exists (#557): tombstones
 * a live `mcp.disabled_server:<name>` row through the outbox so the removal
 * replicates. Returns true when a row was tombstoned.
 */
export function clearMcpServerToggle(db: Database, serverName: string, siteId: string): boolean {
	if (!isMcpServerDisabled(db, serverName)) return false;
	softDelete(db, "cluster_config", disabledServerKey(serverName), siteId);
	return true;
}

/**
 * Tombstone every toggle row whose server is not in `declared` (#557). Callers
 * pass the full set of names any source still declares; a row naming anything
 * else is orphaned toggle state. Returns the pruned names.
 */
export function pruneMcpServerToggles(
	db: Database,
	declared: ReadonlySet<string>,
	siteId: string,
): string[] {
	const pruned: string[] = [];
	for (const name of listMcpDisabledServers(db)) {
		if (declared.has(name)) continue;
		if (clearMcpServerToggle(db, name, siteId)) pruned.push(name);
	}
	return pruned;
}
