import type { Database } from "bun:sqlite";
import {
	CLUSTER_BMS_MCP_KEY_PREFIX,
	type ClusterBmsMcpPolicy,
	type ClusterBmsMcpServer,
	clusterBmsMcpKey,
	clusterBmsMcpPolicySchema,
	parseClusterBmsMcpServer,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getAll, queryBuilder } from "../query-builder";
import {
	findClusterConfigEntryByKey,
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigRowByKeyIncludingDeleted,
} from "./cluster-config";

// Do not overwrite unversioned registrations: they may contain operator policy.
// A new registration supersedes their launch settings, not their restrictions.
// Separate keys let the ordinary cluster_config reducer replay guest and operator
// changes in either order without a guest write winning over an operator write.
// Hosts older than these keys read only `mcp.bms:<name>` and prune
// `mcp.disabled_server:<name>`; `mcp.bms.disabled:<name>` is out of their reach,
// so upgraded hosts keep enforcing an operator disable whatever an old host prunes.
const REGISTRATION_PREFIX = "mcp.bms.registration:";
const POLICY_PREFIX = "mcp.bms.policy:";
// Restrictions copied from a legacy `mcp.bms:<name>` row. Consulted only while no
// operator policy row exists, so a copy never competes with an operator write.
const LEGACY_POLICY_PREFIX = "mcp.bms.legacy_policy:";
// Written by mcp-server-toggles; counted here so a disabled name keeps its history.
const DISABLED_PREFIX = "mcp.bms.disabled:";

export interface ClusterBmsMcpEntry {
	server: ClusterBmsMcpServer;
	modified_at: string;
}

type ConfigValue = { value: string; modified_at: string };

function parsePolicy(policy: ConfigValue): ClusterBmsMcpPolicy | null {
	try {
		return clusterBmsMcpPolicySchema.parse(JSON.parse(policy.value));
	} catch {
		return null;
	}
}

function restrictions(server: ClusterBmsMcpPolicy): ClusterBmsMcpPolicy {
	return {
		...(server.allow_tools && { allow_tools: server.allow_tools }),
		...(server.confirm && { confirm: server.confirm }),
	};
}

type LegacyValue = ConfigValue & { deleted: number | null };

/** The tighter of two restriction sets: allow lists intersect, confirm lists union. */
function tighten(a: ClusterBmsMcpPolicy, b: ClusterBmsMcpPolicy): ClusterBmsMcpPolicy {
	const allow =
		a.allow_tools && b.allow_tools
			? a.allow_tools.filter((tool) => b.allow_tools?.includes(tool))
			: (a.allow_tools ?? b.allow_tools);
	const confirm =
		a.confirm || b.confirm ? [...new Set([...(a.confirm ?? []), ...(b.confirm ?? [])])] : undefined;
	return { ...(allow && { allow_tools: allow }), ...(confirm && { confirm }) };
}

function resolveEntry(
	name: string,
	registration: ConfigValue | undefined | null,
	legacyRow: LegacyValue | undefined | null,
	policy: ConfigValue | undefined | null,
	legacyPolicy: ConfigValue | undefined | null,
): ClusterBmsMcpEntry | null {
	const key = clusterBmsMcpKey(name);
	const legacy = legacyRow && legacyRow.deleted === 0 ? legacyRow : null;
	const old = legacy ? parseClusterBmsMcpServer(key, legacy.value) : null;
	// The newer write decides the launch settings. A host older than the split keys
	// can still remove and reinstall through `mcp.bms:<name>` after a new host's write.
	if (legacyRow && !legacy && registration && legacyRow.modified_at > registration.modified_at) {
		return null;
	}
	const legacyLaunches =
		!!legacy && (!registration || legacy.modified_at > registration.modified_at);
	const active = legacyLaunches ? legacy : registration;
	if (!active) return null;
	const server = legacyLaunches ? old : parseClusterBmsMcpServer(key, active.value);
	if (!server) return null;
	let operator: ClusterBmsMcpPolicy = old ? restrictions(old) : {};
	if (policy) {
		const parsed = parsePolicy(policy);
		// Do not expose a server whose explicit policy cannot be interpreted.
		if (!parsed) return null;
		operator = parsed;
	} else if (legacyPolicy) {
		const parsed = parsePolicy(legacyPolicy);
		if (!parsed) return null;
		operator = tighten(parsed, operator);
	}
	// Without an explicit policy, a launching legacy row's lists are the operator's.
	const guest: ClusterBmsMcpPolicy = legacyLaunches && !policy ? {} : server;
	const allow = operator.allow_tools;
	const allowTools =
		allow && guest.allow_tools
			? guest.allow_tools.filter((tool) => allow.includes(tool))
			: (allow ?? guest.allow_tools);
	const confirm =
		operator.confirm || guest.confirm
			? [...new Set([...(operator.confirm ?? []), ...(guest.confirm ?? [])])]
			: undefined;
	const resolved = { ...server };
	delete resolved.allow_tools;
	delete resolved.confirm;
	if (allowTools !== undefined) resolved.allow_tools = allowTools;
	if (confirm !== undefined) resolved.confirm = confirm;
	return { server: resolved, modified_at: active.modified_at };
}

/** Every live, well-formed BMS-jailed MCP server, ordered by name. */
export function listClusterBmsMcpServers(db: Database): ClusterBmsMcpEntry[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at", "deleted"])
			.where("key", "like", "mcp.bms%"),
	);
	const entries = new Map(rows.map((row) => [row.key, row]));
	const live = (key: string) => {
		const row = entries.get(key);
		return row && row.deleted === 0 ? row : null;
	};
	const names = new Set<string>();
	for (const { key, deleted } of rows) {
		if (deleted !== 0) continue;
		if (key.startsWith(REGISTRATION_PREFIX)) names.add(key.slice(REGISTRATION_PREFIX.length));
		else if (key.startsWith(CLUSTER_BMS_MCP_KEY_PREFIX))
			names.add(key.slice(CLUSTER_BMS_MCP_KEY_PREFIX.length));
	}
	const out: ClusterBmsMcpEntry[] = [];
	for (const name of [...names].sort()) {
		const entry = resolveEntry(
			name,
			live(REGISTRATION_PREFIX + name),
			entries.get(clusterBmsMcpKey(name)),
			live(POLICY_PREFIX + name),
			live(LEGACY_POLICY_PREFIX + name),
		);
		if (entry) out.push(entry);
	}
	return out;
}

/** The live, well-formed BMS server named `name`, with its effective tool policy. */
export function getClusterBmsMcpServer(db: Database, name: string): ClusterBmsMcpEntry | null {
	return resolveEntry(
		name,
		findClusterConfigEntryByKey(db, REGISTRATION_PREFIX + name),
		findClusterConfigRowByKeyIncludingDeleted(db, clusterBmsMcpKey(name)),
		findClusterConfigEntryByKey(db, POLICY_PREFIX + name),
		findClusterConfigEntryByKey(db, LEGACY_POLICY_PREFIX + name),
	);
}

/**
 * True when any BMS registration or tool policy was ever recorded for `name`,
 * including for a server that is now removed.
 */
export function hasClusterBmsMcpHistory(db: Database, name: string): boolean {
	return !!(
		findClusterConfigKeyByKeyIncludingDeleted(db, REGISTRATION_PREFIX + name) ??
		findClusterConfigKeyByKeyIncludingDeleted(db, clusterBmsMcpKey(name)) ??
		findClusterConfigKeyByKeyIncludingDeleted(db, POLICY_PREFIX + name) ??
		findClusterConfigKeyByKeyIncludingDeleted(db, LEGACY_POLICY_PREFIX + name) ??
		findClusterConfigKeyByKeyIncludingDeleted(db, DISABLED_PREFIX + name)
	);
}

function writeConfig(db: Database, key: string, value: string, siteId: string): void {
	const current = findClusterConfigEntryByKey(db, key);
	// LWW compares modified_at, not the changelog HLC. Two writes in one
	// millisecond (notably remove/install) must not replay as a single write.
	const modifiedAt = new Date(
		Math.max(Date.now(), (Date.parse(current?.modified_at ?? "") || 0) + 1),
	).toISOString();
	if (current || findClusterConfigKeyByKeyIncludingDeleted(db, key)) {
		updateRow(db, "cluster_config", key, { value, deleted: 0 }, siteId, { modifiedAt });
	} else {
		insertRow(db, "cluster_config", { key, value, modified_at: modifiedAt, deleted: 0 }, siteId);
	}
}

/** Create or replace the launch settings and guest-supplied tool restrictions. */
export function upsertClusterBmsMcpServer(
	db: Database,
	server: ClusterBmsMcpServer,
	siteId: string,
): void {
	writeConfig(db, REGISTRATION_PREFIX + server.name, JSON.stringify(server), siteId);
}

/** Replace the operator policy; an explicit empty policy supersedes unversioned restrictions. */
export function setClusterBmsMcpPolicy(
	db: Database,
	name: string,
	policy: ClusterBmsMcpPolicy,
	siteId: string,
): void {
	writeConfig(db, POLICY_PREFIX + name, JSON.stringify(policy), siteId);
}

/**
 * Copy a live legacy row's tool lists into `mcp.bms.legacy_policy:<name>`, once
 * per name. A host older than the split keys can remove and reinstall
 * `mcp.bms:<name>`, which would erase the only copy of those restrictions. The
 * copy is never read while an operator policy row exists, so its stamp (the
 * legacy row's `modified_at`) only orders copies of different legacy versions.
 */
function adoptLegacyRow(
	db: Database,
	row: { key: string; value: string; modified_at: string },
	siteId: string,
): string | null {
	const server = parseClusterBmsMcpServer(row.key, row.value);
	if (!server || (!server.allow_tools && !server.confirm)) return null;
	const key = LEGACY_POLICY_PREFIX + server.name;
	if (findClusterConfigKeyByKeyIncludingDeleted(db, key)) return null;
	const value = JSON.stringify(restrictions(server));
	insertRow(db, "cluster_config", { key, value, modified_at: row.modified_at, deleted: 0 }, siteId);
	return server.name;
}

/** Copy every live legacy row's restrictions aside. Returns the names copied. */
export function adoptLegacyBmsMcpPolicies(db: Database, siteId: string): string[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value", "modified_at"])
			.where("key", "like", `${CLUSTER_BMS_MCP_KEY_PREFIX}%`)
			.where("deleted", "=", 0),
	);
	const adopted: string[] = [];
	for (const row of rows) {
		if (!row.key.startsWith(CLUSTER_BMS_MCP_KEY_PREFIX)) continue;
		const name = adoptLegacyRow(db, row, siteId);
		if (name) adopted.push(name);
	}
	return adopted;
}

/** Unregister without deleting the name's policy. Returns false when already absent. */
export function deleteClusterBmsMcpServer(db: Database, name: string, siteId: string): boolean {
	if (!getClusterBmsMcpServer(db, name)) return false;
	const legacyKey = clusterBmsMcpKey(name);
	const legacy = findClusterConfigEntryByKey(db, legacyKey);
	if (legacy) adoptLegacyRow(db, { key: legacyKey, ...legacy }, siteId);
	// The absence record must survive a snapshot (which omits soft-deleted rows),
	// or a preserved legacy registration would reappear on a freshly synced host.
	writeConfig(db, REGISTRATION_PREFIX + name, "null", siteId);
	// Hosts older than the split keys run the legacy row; tombstoning it stops them.
	if (legacy) softDelete(db, "cluster_config", legacyKey, siteId);
	return true;
}
