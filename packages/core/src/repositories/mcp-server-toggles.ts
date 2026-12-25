import type { Database } from "bun:sqlite";
import { insertRow, softDelete, updateRow } from "../change-log";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigRowByKeyIncludingDeleted,
	findClusterConfigValueByKey,
	listClusterConfigEntriesByPrefix,
} from "./cluster-config";
import { hasClusterBmsMcpHistory } from "./cluster-mcp-bms";

/**
 * Operator per-server on/off toggles for MCP servers (#167): `cluster_config`
 * rows keyed `mcp.disabled_server:<name>`. A live row means the server is
 * switched off on every host; enabling tombstones the row. One key per server
 * so concurrent toggles of different servers never collide under LWW. Applies
 * to every source — host-local `mcp.json`, cluster-registered remote, BMS-jailed,
 * and built-in servers.
 *
 * A BMS server's disable is also written to `mcp.bms.disabled:<name>`. Hosts
 * older than the split BMS keys cannot see a `mcp.bms.registration:<name>` row,
 * so their toggle pruning tombstones `mcp.disabled_server:<name>`, and their
 * `bms-mcp remove` clears it too. They never touch the second key, so upgraded
 * hosts keep the server off until an operator enables it on an upgraded host.
 */
const MCP_DISABLED_SERVER_KEY_PREFIX = "mcp.disabled_server:";
const BMS_DISABLED_KEY_PREFIX = "mcp.bms.disabled:";
const DURABLE_VALUE = JSON.stringify({ disabled: true, durable: true });

function disabledServerKey(serverName: string): string {
	return `${MCP_DISABLED_SERVER_KEY_PREFIX}${serverName}`;
}

function bmsDisabledKey(serverName: string): string {
	return `${BMS_DISABLED_KEY_PREFIX}${serverName}`;
}

/** Names of every server the operator switched off; empty when none. */
export function listMcpDisabledServers(db: Database): Set<string> {
	const names = new Set<string>();
	for (const prefix of [MCP_DISABLED_SERVER_KEY_PREFIX, BMS_DISABLED_KEY_PREFIX]) {
		for (const row of listClusterConfigEntriesByPrefix(db, prefix)) {
			names.add(row.key.slice(prefix.length));
		}
	}
	return names;
}

/** True when the operator switched `serverName` off. */
export function isMcpServerDisabled(db: Database, serverName: string): boolean {
	return listMcpDisabledServers(db).has(serverName);
}

function writeDisabled(
	db: Database,
	key: string,
	value: string,
	siteId: string,
	modifiedAt: string,
): boolean {
	if (findClusterConfigValueByKey(db, key)?.value === value) return false;
	if (findClusterConfigKeyByKeyIncludingDeleted(db, key)) {
		updateRow(db, "cluster_config", key, { value, deleted: 0 }, siteId, { modifiedAt });
	} else {
		insertRow(db, "cluster_config", { key, value, modified_at: modifiedAt, deleted: 0 }, siteId);
	}
	return true;
}

/**
 * The stamp for an operator switch: later than every stamp this host holds for
 * either key, tombstones included, so it outranks a legacy row or copy written
 * by a host whose clock runs fast. It moves past the wall clock only by 1 ms
 * over a stamp that already exists, so it grows only with operator writes.
 */
function operatorStamp(db: Database, keys: readonly string[]): string {
	let newest = 0;
	for (const k of keys) {
		const row = findClusterConfigRowByKeyIncludingDeleted(db, k);
		if (row) newest = Math.max(newest, Date.parse(row.modified_at) || 0);
	}
	return new Date(Math.max(Date.now(), newest + 1)).toISOString();
}

/**
 * Switch one server on or off cluster-wide. Returns true when a row changed;
 * a no-op toggle writes nothing. Both keys are stamped by `operatorStamp`, so
 * a switch made after this host has seen a legacy row wins on every upgraded
 * host in any arrival order. A legacy row stamped later than the switch that
 * arrives after it is indistinguishable from a later disable on an older host
 * and wins; repeating the switch on an upgraded host that has received it
 * outranks it again.
 */
export function setMcpServerEnabled(
	db: Database,
	serverName: string,
	enabled: boolean,
	siteId: string,
): boolean {
	const key = disabledServerKey(serverName);
	const durableKey = bmsDisabledKey(serverName);
	const keys = [key, durableKey];
	if (enabled) {
		if (!keys.some((k) => findClusterConfigValueByKey(db, k))) return false;
		const modifiedAt = operatorStamp(db, keys);
		for (const k of keys) {
			if (findClusterConfigKeyByKeyIncludingDeleted(db, k)) {
				softDelete(db, "cluster_config", k, siteId, { modifiedAt });
			}
		}
		// A host that has not seen this enable may still copy the legacy disable
		// into the durable key; this tombstone outranks that copy.
		if (!findClusterConfigKeyByKeyIncludingDeleted(db, durableKey)) {
			insertRow(
				db,
				"cluster_config",
				{ key: durableKey, value: DURABLE_VALUE, modified_at: modifiedAt, deleted: 1 },
				siteId,
			);
		}
		return true;
	}
	if (!hasClusterBmsMcpHistory(db, serverName)) {
		const value = JSON.stringify({ disabled: true });
		if (findClusterConfigValueByKey(db, key)?.value === value) return false;
		return writeDisabled(db, key, value, siteId, operatorStamp(db, keys));
	}
	if (keys.every((k) => findClusterConfigValueByKey(db, k)?.value === DURABLE_VALUE)) return false;
	const modifiedAt = operatorStamp(db, keys);
	// Rewrite the legacy key too: an older host's prune may have tombstoned it.
	const legacy = writeDisabled(db, key, DURABLE_VALUE, siteId, modifiedAt);
	const durable = writeDisabled(db, durableKey, DURABLE_VALUE, siteId, modifiedAt);
	return legacy || durable;
}

/**
 * Copy each live `mcp.disabled_server:<name>` of a name with BMS history into
 * `mcp.bms.disabled:<name>`, so a disable made before the split keys (or on a
 * host that had not yet seen the registration) survives an older host's prune
 * or remove. The copy carries the legacy row's `modified_at`: concurrent copies
 * by two hosts are identical, and an operator enable on an upgraded host (a
 * newer tombstone on the durable key) outranks it in any arrival order. Skips a
 * name whose durable row is already at least as new. Returns the names copied.
 */
export function adoptLegacyBmsMcpDisables(db: Database, siteId: string): string[] {
	const adopted: string[] = [];
	for (const row of listClusterConfigEntriesByPrefix(db, MCP_DISABLED_SERVER_KEY_PREFIX)) {
		const name = row.key.slice(MCP_DISABLED_SERVER_KEY_PREFIX.length);
		if (!hasClusterBmsMcpHistory(db, name)) continue;
		const key = bmsDisabledKey(name);
		const durable = findClusterConfigRowByKeyIncludingDeleted(db, key);
		if (durable && durable.modified_at >= row.modified_at) continue;
		if (durable) {
			updateRow(db, "cluster_config", key, { value: DURABLE_VALUE, deleted: 0 }, siteId, {
				modifiedAt: row.modified_at,
			});
		} else {
			insertRow(
				db,
				"cluster_config",
				{ key, value: DURABLE_VALUE, modified_at: row.modified_at, deleted: 0 },
				siteId,
			);
		}
		adopted.push(name);
	}
	return adopted;
}

/**
 * Drop the on/off toggle of a server that no longer exists (#557): tombstones
 * a live `mcp.disabled_server:<name>` row through the outbox so the removal
 * replicates. Returns true when a row was tombstoned. A BMS name's toggle is
 * never pruned: its switch outlives the registration.
 */
export function clearMcpServerToggle(db: Database, serverName: string, siteId: string): boolean {
	const key = disabledServerKey(serverName);
	const row = findClusterConfigValueByKey(db, key);
	if (!row || hasClusterBmsMcpHistory(db, serverName)) return false;
	// The toggle may arrive before the BMS registration on this replica.
	if (row.value === DURABLE_VALUE) return false;
	softDelete(db, "cluster_config", key, siteId);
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
