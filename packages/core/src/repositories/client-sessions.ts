import type { Database } from "bun:sqlite";
import { normalizeShellKind } from "@bound/shared";
import type { NotNull } from "kysely";
import { listHubConnectedPeers } from "../connected-peers";
import { getAll, getOne, queryBuilder } from "../query-builder";

export function listClientSessionSiteIdsByThreadId(
	db: Database,
	threadId: string,
): Array<{ site_id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("client_sessions")
			.select("site_id")
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0),
	);
}

/**
 * Existence check by id WITHOUT the `deleted = 0` filter — matches the
 * upsert read-back in `recordClientSession`, which re-undeletes existing rows.
 */
export function findClientSessionIdById(db: Database, id: string): { id: string } | null {
	return getOne(db, queryBuilder.selectFrom("client_sessions").select("id").where("id", "=", id));
}

export function findLiveClientSessionIdById(db: Database, id: string): { id: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("client_sessions")
			.select("id")
			.where("id", "=", id)
			.where("deleted", "=", 0),
	);
}

/** List distinct live client connections (`connection_id`, `site_id`) across the cluster. */
export function listLiveClientSessionConnections(
	db: Database,
): Array<{ connection_id: string; site_id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("client_sessions")
			.select(["connection_id", "site_id"])
			.distinct()
			.where("deleted", "=", 0),
	);
}

/** List live session ids held by a single connection (cleared on disconnect). */
export function listClientSessionIdsByConnectionId(
	db: Database,
	connectionId: string,
): Array<{ id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("client_sessions")
			.select("id")
			.where("connection_id", "=", connectionId)
			.where("deleted", "=", 0),
	);
}

/**
 * Hosts whose heartbeat (`hosts.modified_at`, falling back to `online_at`) is
 * older than this are treated as unable to serve a client session. Shared by
 * `resolveClientSessionHost` (relay routing) and `listRemoteClientToolsForThreads`
 * (tool discovery) so the two never disagree about which sessions are live.
 */
export const CLIENT_SESSION_HOST_STALE_MS = 5 * 60 * 1000;

/**
 * Serialized client tool definitions from live client sessions held by OTHER
 * hosts on any of `threadIds`, restricted to hosts that are reachable (fresh
 * heartbeat or listed by the hub, #1045) by the same rule
 * `resolveClientSessionHost` uses. Rows without tools are omitted.
 */
export function listRemoteClientToolsForThreads(
	db: Database,
	threadIds: string[],
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): string[] {
	if (threadIds.length === 0) return [];
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("client_sessions as cs")
			.innerJoin("hosts as h", (join) =>
				join.onRef("h.site_id", "=", "cs.site_id").on("h.deleted", "=", 0),
			)
			.select([
				"cs.client_tools as client_tools",
				"cs.site_id as site_id",
				"h.modified_at as modified_at",
				"h.online_at as online_at",
			])
			.where("cs.thread_id", "in", threadIds)
			.where("cs.deleted", "=", 0)
			.where("cs.site_id", "!=", localSiteId)
			.where("cs.client_tools", "is not", null)
			.orderBy("cs.modified_at", "desc")
			.$narrowType<{ client_tools: NotNull }>(),
	);
	const cutoff = now - staleMs;
	const listed = listHubConnectedPeers(db, now, staleMs);
	const out: string[] = [];
	for (const row of rows) {
		const tsRaw = row.modified_at ?? row.online_at;
		const ts = tsRaw ? new Date(tsRaw).getTime() : Number.NaN;
		if (!(ts >= cutoff) && !listed.has(row.site_id)) continue;
		out.push(row.client_tools);
	}
	return out;
}

/**
 * Serialized client tool definitions of every live satellite session bound to
 * a thread owned by `userId` (#805), for a thread with no satellite of its
 * own. A satellite is reached through the user who runs it: another user's
 * sessions never appear. This host's own rows count as live whatever its
 * synced heartbeat says. Ordered by satellite ref, freshest session first.
 */
export function listLiveSatelliteClientToolsForUser(
	db: Database,
	userId: string,
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): string[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("client_sessions as cs")
			.innerJoin("threads as t", (join) =>
				join.onRef("t.id", "=", "cs.thread_id").on("t.deleted", "=", 0),
			)
			.leftJoin("hosts as h", (join) =>
				join.onRef("h.site_id", "=", "cs.site_id").on("h.deleted", "=", 0),
			)
			.select([
				"cs.client_tools as client_tools",
				"cs.site_id as site_id",
				"h.host_name as host_name",
				"h.modified_at as modified_at",
				"h.online_at as online_at",
			])
			.where("t.user_id", "=", userId)
			.where("cs.deleted", "=", 0)
			.where("cs.satellite_ref", "is not", null)
			.where("cs.client_tools", "is not", null)
			.orderBy("cs.satellite_ref")
			.orderBy("cs.modified_at", "desc")
			.$narrowType<{ client_tools: NotNull }>(),
	);
	const cutoff = now - staleMs;
	const listed = listHubConnectedPeers(db, now, staleMs);
	const out: string[] = [];
	for (const row of rows) {
		// A listed site needs a hosts row, as in querySatelliteSessions.
		const isListed = row.host_name != null && listed.has(row.site_id);
		if (row.site_id !== localSiteId && !isListed) {
			const tsRaw = row.modified_at ?? row.online_at;
			if (!tsRaw || !(new Date(tsRaw).getTime() >= cutoff)) continue;
		}
		out.push(row.client_tools);
	}
	return out;
}

/** Parsed `client_sessions.satellite_meta` descriptor (#547). */
export interface SatelliteMeta {
	cwd?: string;
	os?: string;
	/** Shell kind the satellite runs `boundless_shell` with (`posix` / `powershell` / `cmd`). */
	shell?: string;
	/** Client features the satellite advertised (e.g. `copy-transfer`, #637). */
	features?: string[];
}

/**
 * The satellite ref and directory a connection's session declared (#1085 R-ET78),
 * from its freshest `client_sessions` row on any thread, deleted rows included: a
 * run keeps the frozen prompt its session sent after the satellite disconnects, and
 * an auxiliary run inherits its parent's connection. Null when the connection left no
 * row with both a satellite ref and a `cwd`.
 */
export function findClientSessionOriginByConnectionId(
	db: Database,
	connectionId: string,
): { satellite: string; directory: string } | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("client_sessions")
			.select(["satellite_ref", "satellite_meta"])
			.where("connection_id", "=", connectionId)
			.where("satellite_ref", "is not", null)
			.orderBy("deleted", "asc")
			.orderBy("modified_at", "desc")
			.limit(1),
	);
	const directory = parseSatelliteMeta(row?.satellite_meta).cwd;
	if (!row?.satellite_ref || !directory) return null;
	return { satellite: row.satellite_ref, directory };
}

/** Parse a synced satellite descriptor; malformed or non-string fields are dropped. */
export function parseSatelliteMeta(raw: string | null | undefined): SatelliteMeta {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object") return {};
		const out: SatelliteMeta = {};
		if (typeof parsed.cwd === "string") out.cwd = parsed.cwd;
		if (typeof parsed.os === "string") out.os = parsed.os;
		const shell = normalizeShellKind(parsed.shell);
		if (shell) out.shell = shell;
		if (Array.isArray(parsed.features)) {
			const features = parsed.features.filter((f): f is string => typeof f === "string");
			if (features.length > 0) out.features = features;
		}
		return out;
	} catch {
		return {};
	}
}

/** One live satellite (`name@host` client session) on a thread (#547). */
export interface ThreadSatelliteSession {
	ref: string;
	threadId: string;
	siteId: string;
	connectionId: string;
	hostName: string;
	meta: SatelliteMeta;
	/** Holding host's heartbeat is within `staleMs`, or the hub lists it (#1045). */
	live: boolean;
	/** Epoch ms of the holding host's heartbeat, NaN when unknown. */
	heartbeatMs: number;
}

/**
 * Satellite-tagged client sessions on any of `threadIds`, one per
 * (satellite ref, host), freshest host first. Legacy rows without a
 * `satellite_ref` are omitted: they cannot be targeted.
 */
export function listSatelliteSessionsForThreads(
	db: Database,
	threadIds: string[],
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): ThreadSatelliteSession[] {
	if (threadIds.length === 0) return [];
	return querySatelliteSessions(db, { threadIds }, staleMs, now);
}

/**
 * Every satellite-tagged client session in the cluster, whatever thread it is
 * bound to (#673): a `target` names a satellite, not a thread binding. One
 * entry per (satellite ref, host), freshest host first.
 */
export function listClusterSatelliteSessions(
	db: Database,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): ThreadSatelliteSession[] {
	return querySatelliteSessions(db, null, staleMs, now);
}

/**
 * Satellite-tagged client sessions bound to threads owned by `userId` (#805):
 * the roster of a thread with no satellite of its own, which reaches only
 * the satellites its user runs. One entry per (satellite ref, host), freshest
 * host first.
 */
export function listSatelliteSessionsForUser(
	db: Database,
	userId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): ThreadSatelliteSession[] {
	return querySatelliteSessions(db, { userId }, staleMs, now);
}

function querySatelliteSessions(
	db: Database,
	scope: { threadIds: string[] } | { userId: string } | null,
	staleMs: number,
	now: number,
): ThreadSatelliteSession[] {
	let query = queryBuilder
		.selectFrom("client_sessions as cs")
		.leftJoin("hosts as h", (join) =>
			join.onRef("h.site_id", "=", "cs.site_id").on("h.deleted", "=", 0),
		)
		.select([
			"cs.thread_id as thread_id",
			"cs.site_id as site_id",
			"cs.connection_id as connection_id",
			"cs.satellite_ref as satellite_ref",
			"cs.satellite_meta as satellite_meta",
			"h.host_name as host_name",
			"h.modified_at as modified_at",
			"h.online_at as online_at",
		])
		.where("cs.deleted", "=", 0)
		.where("cs.satellite_ref", "is not", null);
	if (scope && "threadIds" in scope) query = query.where("cs.thread_id", "in", scope.threadIds);
	if (scope && "userId" in scope) {
		query = query.where(
			"cs.thread_id",
			"in",
			queryBuilder
				.selectFrom("threads")
				.select("id")
				.where("user_id", "=", scope.userId)
				.where("deleted", "=", 0),
		);
	}
	const rows = getAll(
		db,
		query.orderBy("cs.modified_at", "desc").$narrowType<{ satellite_ref: NotNull }>(),
	);
	const cutoff = now - staleMs;
	const listed = listHubConnectedPeers(db, now, staleMs);
	const seen = new Set<string>();
	const out: ThreadSatelliteSession[] = [];
	for (const row of rows) {
		const key = `${row.satellite_ref}::${row.site_id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const tsRaw = row.modified_at ?? row.online_at;
		const heartbeatMs = tsRaw ? new Date(tsRaw).getTime() : Number.NaN;
		out.push({
			ref: row.satellite_ref,
			threadId: row.thread_id,
			siteId: row.site_id,
			connectionId: row.connection_id,
			hostName: row.host_name ?? row.site_id,
			meta: parseSatelliteMeta(row.satellite_meta),
			live: heartbeatMs >= cutoff || (row.host_name != null && listed.has(row.site_id)),
			heartbeatMs,
		});
	}
	return out.sort(
		(a, b) =>
			Number(b.live) - Number(a.live) ||
			(Number.isNaN(b.heartbeatMs) ? 0 : b.heartbeatMs) -
				(Number.isNaN(a.heartbeatMs) ? 0 : a.heartbeatMs) ||
			a.ref.localeCompare(b.ref),
	);
}
