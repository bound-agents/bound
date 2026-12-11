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

/**
 * Per-host inventory of the server names a host's local `mcp.json` declares
 * (#585): `cluster_config` rows keyed `mcp.local_servers:<site_id>` whose value
 * is `{"servers": [...names]}`. Disabled servers advertise nowhere else (they
 * never connect, so `hosts.mcp_servers` omits them), so this row is the only
 * cluster-visible record that a host still declares a switched-off server. A
 * stopped or offline host's last row stays in place, so its servers keep
 * counting as declared until the host publishes a new inventory or is removed.
 */
const MCP_LOCAL_SERVERS_KEY_PREFIX = "mcp.local_servers:";

function localServersKey(siteId: string): string {
	return `${MCP_LOCAL_SERVERS_KEY_PREFIX}${siteId}`;
}

function parseInventory(value: string): string[] | null {
	try {
		const parsed = JSON.parse(value) as { servers?: unknown };
		if (!Array.isArray(parsed.servers)) return null;
		return parsed.servers.filter((name): name is string => typeof name === "string");
	} catch {
		return null;
	}
}

/**
 * Every published local-server inventory, keyed by site id. A row whose value
 * does not parse is left out, so its host counts as not having published.
 */
export function listMcpLocalServerInventories(db: Database): Map<string, Set<string>> {
	const inventories = new Map<string, Set<string>>();
	for (const row of listClusterConfigEntriesByPrefix(db, MCP_LOCAL_SERVERS_KEY_PREFIX)) {
		const names = parseInventory(row.value);
		if (names === null) continue;
		inventories.set(row.key.slice(MCP_LOCAL_SERVERS_KEY_PREFIX.length), new Set(names));
	}
	return inventories;
}

/**
 * Publish this host's local `mcp.json` server names. Writes only when the
 * stored inventory differs, so a reload triggered by the write itself is a
 * no-op. Returns true when a row changed.
 */
export function publishMcpLocalServerInventory(
	db: Database,
	siteId: string,
	names: Iterable<string>,
): boolean {
	const servers = [...new Set(names)].sort();
	const current = listMcpLocalServerInventories(db).get(siteId);
	if (current && current.size === servers.length && servers.every((name) => current.has(name))) {
		return false;
	}
	const key = localServersKey(siteId);
	const value = JSON.stringify({ servers });
	if (findClusterConfigKeyByKeyIncludingDeleted(db, key)) {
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
