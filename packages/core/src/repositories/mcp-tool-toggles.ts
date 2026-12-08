import type { Database } from "bun:sqlite";
import { insertRow, softDelete, updateRow } from "../change-log";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
} from "./cluster-config";

/**
 * Operator per-tool toggles for MCP servers (#513): `cluster_config` rows keyed
 * `mcp.disabled_tools:<server>` whose value is a sorted JSON array of disabled
 * tool names. The row replicates, so one toggle governs the tool on every host
 * and for both host-local (`mcp.json`) and cluster-registered servers. An
 * empty list tombstones the row; re-disabling un-tombstones it.
 */
const MCP_DISABLED_TOOLS_KEY_PREFIX = "mcp.disabled_tools:";

function disabledToolsKey(serverName: string): string {
	return `${MCP_DISABLED_TOOLS_KEY_PREFIX}${serverName}`;
}

function parseToolList(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string");
	} catch {
		// Malformed row — treat as nothing disabled rather than blocking every tool.
		return [];
	}
}

/** Tool names the operator disabled on `serverName`; empty when none. */
export function getMcpDisabledTools(db: Database, serverName: string): Set<string> {
	const row = findClusterConfigValueByKey(db, disabledToolsKey(serverName));
	return new Set(row ? parseToolList(row.value) : []);
}

/** True when the operator disabled `toolName` on `serverName`. */
export function isMcpToolDisabled(db: Database, serverName: string, toolName: string): boolean {
	return getMcpDisabledTools(db, serverName).has(toolName);
}

/**
 * Enable or disable one tool on one server. Returns the server's disabled set
 * after the write, sorted. A no-op toggle writes nothing.
 */
export function setMcpToolEnabled(
	db: Database,
	serverName: string,
	toolName: string,
	enabled: boolean,
	siteId: string,
): string[] {
	const current = getMcpDisabledTools(db, serverName);
	if (current.has(toolName) !== enabled) return [...current].sort();
	if (enabled) current.delete(toolName);
	else current.add(toolName);
	const next = [...current].sort();
	const key = disabledToolsKey(serverName);
	const existing = findClusterConfigKeyByKeyIncludingDeleted(db, key);
	if (next.length === 0) {
		if (existing) softDelete(db, "cluster_config", key, siteId);
		return next;
	}
	const value = JSON.stringify(next);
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
	return next;
}
