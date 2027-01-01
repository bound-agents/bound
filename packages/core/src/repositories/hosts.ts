import type { Database } from "bun:sqlite";
import { compareSemver, type Host } from "@bound/shared";
import type { NotNull } from "kysely";
import { getAll, getOne, queryBuilder } from "../query-builder";

export function listHostsOrderedByName(db: Database): Host[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.selectAll()
			.where("deleted", "=", 0)
			.orderBy("host_name", "asc")
			// `Host` treats `deleted` as non-null; the filter above guarantees it.
			.$narrowType<{ deleted: NotNull }>(),
	);
}

/**
 * Existence check WITHOUT the `deleted = 0` filter: host registration keys
 * solely on `site_id`, so a tombstoned row still counts.
 */
export function findHostSiteIdById(db: Database, siteId: string): { site_id: string } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("hosts").select("site_id").where("site_id", "=", siteId),
	);
}

export function listHostSiteIdAndName(db: Database): Array<{ site_id: string; host_name: string }> {
	return getAll(
		db,
		queryBuilder.selectFrom("hosts").select(["site_id", "host_name"]).where("deleted", "=", 0),
	);
}

export function findHostSiteIdAndNameById(
	db: Database,
	siteId: string,
): { site_id: string; host_name: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name"])
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0),
	);
}

/** Relay-routing view of a live host row (`EligibleHost` shape). */
export function findHostRoutingRowById(
	db: Database,
	siteId: string,
): {
	site_id: string;
	host_name: string;
	sync_url: string | null;
	online_at: string | null;
	modified_at: string | null;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "sync_url", "online_at", "modified_at"])
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0),
	);
}

export function listHostsWithLiveness(db: Database): Array<{
	site_id: string;
	host_name: string;
	online_at: string | null;
	modified_at: string | null;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "online_at", "modified_at"])
			.where("deleted", "=", 0),
	);
}

/** What platform intake routing reads about each host, in site id order. */
export function listIntakeHostCandidates(db: Database): Array<{
	site_id: string;
	platforms: string | null;
	models: string | null;
	mcp_tools: string | null;
	online_at: string | null;
	modified_at: string | null;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "platforms", "models", "mcp_tools", "online_at", "modified_at"])
			.where("deleted", "=", 0)
			.orderBy("site_id"),
	);
}

export function listAllHostModels(db: Database): Array<{ models: string | null }> {
	return getAll(db, queryBuilder.selectFrom("hosts").select("models").where("deleted", "=", 0));
}

export function listRemoteHostModelLiveness(
	db: Database,
	localSiteId: string,
): Array<{
	site_id: string;
	host_name: string;
	models: string;
	online_at: string | null;
	modified_at: string | null;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "models", "online_at", "modified_at"])
			.where("deleted", "=", 0)
			.where("models", "is not", null)
			.where("site_id", "!=", localSiteId)
			.$narrowType<{ models: NotNull }>(),
	);
}

export function listHostSyncTargets(
	db: Database,
): Array<{ site_id: string; host_name: string; sync_url: string | null }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "sync_url"])
			.where("deleted", "=", 0),
	);
}

export function listHostMcpInfo(db: Database): Array<{
	site_id: string;
	host_name: string;
	online_at: string | null;
	mcp_servers: string | null;
	mcp_tool_annotations: string | null;
	mcp_capabilities: string | null;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select([
				"site_id",
				"host_name",
				"online_at",
				"mcp_servers",
				"mcp_tool_annotations",
				"mcp_capabilities",
			])
			.where("deleted", "=", 0)
			.orderBy("host_name"),
	);
}

export function listHostSiteIdNameAndModels(
	db: Database,
): Array<{ site_id: string; host_name: string; models: string | null }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "models"])
			.where("deleted", "=", 0),
	);
}

/**
 * Includes tombstones because bootstrap updates the physical host row in place.
 * The caller picks the row type `T`, so the builder's inferred row is widened to it.
 */
export function findHostRowForChangeLog<T>(db: Database, siteId: string): T | null {
	return getOne(
		db,
		queryBuilder.selectFrom("hosts").selectAll().where("site_id", "=", siteId),
	) as T | null;
}

/** R-DW14 capability finder. A missing/legacy advertisement is conservatively false. */
export function findHostWorkSpoolCapabilityById(
	db: Database,
	siteId: string,
): { work_spool_capable: number } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select("work_spool_capable")
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0),
	);
}

/**
 * Peers (excluding `localSiteId`) that advertise the durable work spool, with
 * their heartbeat, for relay request kinds that need a live peer to answer.
 */
export function listWorkSpoolPeersWithLiveness(
	db: Database,
	localSiteId: string,
): Array<{ site_id: string; host_name: string; online_at: string | null }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "online_at"])
			.where("deleted", "=", 0)
			.where("work_spool_capable", "=", 1)
			.where("site_id", "!=", localSiteId),
	);
}

/** Live hosts with the columns the staged rollout (#344) gates on and reports (#754). */
export function listHostRolloutRows(db: Database): Array<{
	site_id: string;
	host_name: string;
	version: string | null;
	online_at: string | null;
	commit_hash: string | null;
	supervisor: string | null;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "version", "online_at", "commit_hash", "supervisor"])
			.where("deleted", "=", 0),
	);
}

/** The raw `hosts.supervisor` advertisement for one host row (#754), or null when no row. */
export function findHostSupervisorById(
	db: Database,
	siteId: string,
): { supervisor: string | null } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("hosts").select("supervisor").where("site_id", "=", siteId),
	);
}

/** Site id of the live host named `hostName`, or null. */
export function findHostSiteIdByName(db: Database, hostName: string): { site_id: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select("site_id")
			.where("host_name", "=", hostName)
			.where("deleted", "=", 0)
			.orderBy("site_id")
			.limit(1),
	);
}

/** Name and advertised release version of a live host row (relay capability gates, #745). */
export function findHostNameAndVersionById(
	db: Database,
	siteId: string,
): { host_name: string; version: string | null } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["host_name", "version"])
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0),
	);
}

/**
 * Every live host's raw `hosts.sync_crypto` advertisement (#430, #427), for
 * `boundctl sync-status` PSK/suite diagnostics. Membership only, never keys.
 */
export function listHostSyncCryptoAdvertisements(
	db: Database,
): { site_id: string; host_name: string; sync_crypto: string | null }[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "host_name", "sync_crypto"])
			.where("deleted", "=", 0)
			.orderBy("host_name", "asc"),
	);
}

/** The raw `hosts.sync_crypto` advertisement for one host row (#430), or null. */
export function findHostSyncCryptoById(
	db: Database,
	siteId: string,
): { sync_crypto: string | null } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("hosts").select("sync_crypto").where("site_id", "=", siteId),
	);
}

/** Version, commit, heartbeat, and advertised MCP servers of a live host row (`bound doctor`). */
export function findHostDoctorRowById(
	db: Database,
	siteId: string,
): {
	version: string | null;
	commit_hash: string | null;
	online_at: string | null;
	mcp_servers: string | null;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["version", "commit_hash", "online_at", "mcp_servers"])
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0),
	);
}

/**
 * Liveness + credential-store capability of a live host row, for
 * `refresh_owner` routing and `set-owner` validation (R-CS14, R-CS22).
 */
export function findHostCredentialsCapabilityById(
	db: Database,
	siteId: string,
): { site_id: string; modified_at: string; credentials_capable: number } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "modified_at", "credentials_capable"])
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0)
			.$castTo<{ site_id: string; modified_at: string; credentials_capable: number }>(),
	);
}

/**
 * First release whose hosts write the task ordering keys on every task write:
 * the first containing both 1694043f and eef43b45 (#1112).
 */
export const TASK_ROW_KEYS_MIN_VERSION = "0.0.395";

/**
 * Whether a host row image says its host writes the task ordering keys (#1112):
 * `task_row_keys_capable = 1` AND `version` at least `minVersion`. The flag
 * alone is not enough: a host rolled back below the minimum keeps the 1 in its
 * own row, because the older bootstrap never resets a column it does not know.
 * A missing, dev or unparseable version counts as below the minimum, as in
 * `externalWakePathSupported`.
 */
export function hostRowWritesTaskRowKeys(
	row: { task_row_keys_capable?: unknown; version?: unknown } | null | undefined,
	minVersion: string = TASK_ROW_KEYS_MIN_VERSION,
): boolean {
	if (!row || Number(row.task_row_keys_capable ?? 0) !== 1) return false;
	if (typeof row.version !== "string" || !row.version) return false;
	const order = compareSemver(row.version, minVersion);
	return order !== null && order >= 0;
}

/**
 * True only when at least one live host exists and every live host writes the
 * task ordering keys ({@link hostRowWritesTaskRowKeys}, #1112). A host that never
 * advertised it reads the column default 0, and a host rolled back below
 * {@link TASK_ROW_KEYS_MIN_VERSION} fails the version check, so a mixed-version
 * cluster keeps keyed task-row merging off.
 */
export function allLiveHostsWriteTaskRowKeys(
	db: Database,
	minVersion: string = TASK_ROW_KEYS_MIN_VERSION,
): boolean {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["task_row_keys_capable", "version"])
			.where("deleted", "=", 0),
	);
	return rows.length > 0 && rows.every((row) => hostRowWritesTaskRowKeys(row, minVersion));
}

/**
 * Whether a live host writes the task ordering keys (#1112,
 * {@link hostRowWritesTaskRowKeys}): true or false, or undefined when this host
 * holds no live row for it.
 */
export function findHostTaskRowKeysCapabilityById(
	db: Database,
	siteId: string,
	minVersion: string = TASK_ROW_KEYS_MIN_VERSION,
): boolean | undefined {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["task_row_keys_capable", "version"])
			.where("site_id", "=", siteId)
			.where("deleted", "=", 0),
	);
	return row ? hostRowWritesTaskRowKeys(row, minVersion) : undefined;
}

/**
 * Remote hosts with a non-null `mcp_capabilities` inventory, most recently
 * beating first. Feeds MCP Events host routing (`findFreshMcpEventHost`).
 */
export function listRemoteHostMcpCapabilities(
	db: Database,
	localSiteId: string,
): Array<{
	site_id: string;
	mcp_capabilities: string;
	modified_at: string;
	online_at: string | null;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "mcp_capabilities", "modified_at", "online_at"])
			.where("deleted", "=", 0)
			.where("mcp_capabilities", "is not", null)
			.where("site_id", "!=", localSiteId)
			.orderBy("modified_at", "desc")
			.$narrowType<{ mcp_capabilities: NotNull }>(),
	);
}
