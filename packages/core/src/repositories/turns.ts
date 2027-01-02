import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * SQL condition that keeps only finished turns. An external turn writes its
 * row with status `open` when it starts and updates it when it ends
 * (2026-12-29-antigravity-external-turns.md R-ET143, R-ET146); until then it
 * has zero usage and must not count as a completed turn in route selection,
 * cache measurement, notifications, metrics, or labels (R-ET150). Legacy rows
 * with a NULL status are finished.
 */
export const FINISHED_TURN_SQL = "(status IS NULL OR status <> 'open')";

const finishedTurn = sql<boolean>`(status IS NULL OR status <> 'open')`;

/**
 * Latest OK turn for a thread, projecting the columns thread-sticky routing
 * needs (2026-11-21-model-routing.md §5.3). "OK" follows the turns status
 * convention where legacy `NULL` means ok (`status IS NULL OR status = 'ok'`),
 * so a failed/aborted turn never pins a thread to a dead route. Returns null
 * when the thread has no prior ok turn (first turn, or every prior turn errored).
 */
export function findLatestOkTurnRouteByThread(
	db: Database,
	threadId: string,
): {
	model_id: string;
	route_id: string | null;
	substituted_from: string | null;
	created_at: string;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("turns")
			.select(["model_id", "route_id", "substituted_from", "created_at"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where((eb) => eb.or([eb("status", "is", null), eb("status", "=", "ok")]))
			.orderBy("created_at", "desc")
			.orderBy(sql`rowid`, "desc")
			.limit(1),
	);
}

/** A turn row projected to the columns the per-turn provenance footer needs. */
export interface TurnProvenanceRow {
	id: string;
	created_at: string;
	model_id: string;
	route_id: string | null;
	substituted_from: string | null;
	status: string | null;
	cost_usd: number | null;
	/** Remote inference telemetry, when recorded; null does not prove local execution. */
	relay_target: string | null;
	/** JSON `TurnCostBreakdownWithAttempts`; the `attempts` array drives the expanded footer. */
	cost_breakdown: string | null;
}

/**
 * How far a turn's `route_id` can be trusted (#736).
 *
 * - `verified`: `cost_breakdown.route_source` is `"delivered"` (the writer
 *   observed output from that route).
 * - `uncertain`: a route was recorded without execution evidence. It may
 *   name the first advertised candidate rather than the route that served.
 *   Missing relay telemetry does not distinguish local calls from failed relays.
 * - `none`: no route recorded.
 */
export type TurnRouteAttribution = "verified" | "uncertain" | "none";

export function classifyTurnRouteAttribution(turn: {
	route_id: string | null;
	relay_target: string | null;
	cost_breakdown: string | null;
}): TurnRouteAttribution {
	if (turn.route_id === null) return "none";
	if (turn.cost_breakdown) {
		try {
			const parsed = JSON.parse(turn.cost_breakdown) as { route_source?: unknown };
			if (parsed?.route_source === "delivered") return "verified";
		} catch {
			// Malformed breakdown carries no evidence.
		}
	}
	return "uncertain";
}

/**
 * Every non-deleted turn for a thread, oldest-first, projecting the provenance
 * columns the web UI's per-turn footer reads (2026-11-21-model-routing.md §9.1).
 * The `cost_breakdown` JSON carries an optional per-attempt `attempts` array
 * (§7.4) that the expanded footer renders; a single-attempt turn omits it.
 */
export function listTurnsByThread(db: Database, threadId: string): TurnProvenanceRow[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("turns")
			.select([
				"id",
				"created_at",
				"model_id",
				"route_id",
				"substituted_from",
				"status",
				"cost_usd",
				"relay_target",
				"cost_breakdown",
			])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.orderBy("created_at", "asc")
			.orderBy(sql`rowid`, "asc"),
	);
}

/**
 * Latest live finished turn for a thread, projecting only the cache-state
 * columns needed by the predictor. An open turn has not reported cache usage
 * yet, so it is skipped (R-ET150). Break timestamp ties by insertion order, as
 * for routing.
 */
export function findLatestTurnCacheStateByThread(
	db: Database,
	threadId: string,
): {
	created_at: string;
	tokens_cache_read: number | null;
	tokens_cache_write: number | null;
} | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("turns")
			.select(["created_at", "tokens_cache_read", "tokens_cache_write"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where(finishedTurn)
			.orderBy("created_at", "desc")
			.orderBy(sql`rowid`, "desc")
			.limit(1),
	);
}

/**
 * Measure a route's effective prompt-cache window from history
 * (2026-11-21-model-catalog.md R-MC16, consumed by thread stickiness §5.3).
 *
 * The window is the LONGEST gap between two consecutive turns on the same
 * `route_id` WITHIN one thread where the later turn reported `tokens_cache_read
 * > 0` — i.e. the longest inter-turn delay after which the route's prompt cache
 * was observed still warm. A cache prefix is thread-scoped, so gaps are measured
 * per `(route_id, thread_id)`, never across threads. Returns the gap in
 * milliseconds, or `null` when the route has no two-consecutive-turns-with-a-
 * following-read history (the caller then falls back to the last requested
 * lifetime).
 *
 * Open turns (R-ET150) are left out, so an open turn between two finished
 * ones neither breaks nor shortens the gap between them.
 *
 * Lookback bound: only turns created within the last 24h (`nowIso - 24h`) are
 * considered. 24h is not an invented constant — it is the longest cache
 * retention Bound ever requests (`promptCacheRetention: "24h"`, bedrock-mantle.ts).
 * A warm gap older than that cannot describe a currently-live cache window, so
 * bounding the scan there keeps the query cheap without discarding any
 * measurement that could still matter.
 */
export function computeEffectiveCacheWindowMs(
	db: Database,
	routeId: string,
	opts: { nowIso: string },
): number | null {
	const LOOKBACK_MS = 24 * 60 * 60 * 1000;
	const sinceIso = new Date(new Date(opts.nowIso).getTime() - LOOKBACK_MS).toISOString();
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("turns")
			.select(["thread_id", "created_at", "tokens_cache_read"])
			.where("route_id", "=", routeId)
			.where("deleted", "=", 0)
			.where("created_at", ">=", sinceIso)
			.where(finishedTurn)
			.orderBy("thread_id", "asc")
			.orderBy("created_at", "asc")
			.orderBy(sql`rowid`, "asc"),
	);

	let longest: number | null = null;
	for (let i = 1; i < rows.length; i++) {
		const prev = rows[i - 1];
		const cur = rows[i];
		// Consecutive within the same thread only — a cache prefix never spans
		// threads, so a read on a different thread says nothing about this gap.
		if (cur.thread_id !== prev.thread_id) continue;
		// The later turn must have actually read from cache for the gap to count as
		// a confirmed-warm window.
		if ((cur.tokens_cache_read ?? 0) <= 0) continue;
		const gap = new Date(cur.created_at).getTime() - new Date(prev.created_at).getTime();
		if (gap >= 0 && (longest === null || gap > longest)) longest = gap;
	}
	return longest;
}

/**
 * Per-thread context-debug history (token + cache columns) for turns that
 * recorded a `context_debug` payload, oldest first.
 */
export function listContextDebugTurnsByThread(
	db: Database,
	threadId: string,
): Array<{
	id: string;
	model_id: string;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read: number | null;
	tokens_cache_write: number | null;
	context_debug: string | null;
	created_at: string;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("turns")
			.select([
				"id",
				"model_id",
				"tokens_in",
				"tokens_out",
				"tokens_cache_read",
				"tokens_cache_write",
				"context_debug",
				"created_at",
			])
			.where("thread_id", "=", threadId)
			.where("context_debug", "is not", null)
			.where(finishedTurn)
			.orderBy("created_at", "asc"),
	);
}

/** Timestamp of the latest turn for a thread+task pair. */
export function findMaxTurnCreatedAtByThreadAndTask(
	db: Database,
	threadId: string,
	taskId: string,
): { last_turn_at: string | null } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("turns")
			.select((eb) => eb.fn.max<string | null>("created_at").as("last_turn_at"))
			.where("thread_id", "=", threadId)
			.where("task_id", "=", taskId)
			.where(finishedTurn),
	);
}

/**
 * Site id of the host that recorded the thread's most recent turn. A loop
 * records every turn under its own site id, so this names the host that last
 * ran (or is running) the thread's loop. An open turn counts: it is the turn
 * running now (R-ET149). `null` when the thread has no turn,
 * or when the database has no `turns` table: `turns` comes from
 * `applyMetricsSchema`, which a database set up by `applySchema` alone lacks.
 */
export function findLatestTurnHostForThread(db: Database, threadId: string): string | null {
	try {
		return (
			getOne(
				db,
				queryBuilder
					.selectFrom("turns")
					.select("host_origin")
					.where("thread_id", "=", threadId)
					.where("host_origin", "is not", null)
					.where("deleted", "=", 0)
					.orderBy("created_at", "desc")
					.orderBy(sql`rowid`, "desc")
					.limit(1),
			)?.host_origin ?? null
		);
	} catch (err) {
		if (err instanceof Error && err.message.includes("no such table: turns")) return null;
		throw err;
	}
}

/** The thread's latest turn that names a harness session, finished or open (R-ET105, R-ET107). */
export function findLatestSessionTurnByThread(
	db: Database,
	threadId: string,
): {
	session_id: string;
	status: string | null;
	host_origin: string | null;
	route_id: string | null;
	created_at: string;
	seq: number;
} | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("turns")
			.select([
				"session_id",
				"status",
				"host_origin",
				"route_id",
				"created_at",
				sql<number>`rowid`.as("seq"),
			])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where("session_id", "is not", null)
			.orderBy("created_at", "desc")
			.orderBy(sql`rowid`, "desc")
			.limit(1),
	);
	if (!row?.session_id) return null;
	return { ...row, session_id: row.session_id };
}

/** Threads with a turn on this host that names a harness session (R-ET112): whose layers may hold sessions. */
export function listSessionThreadIdsByHost(db: Database, siteId: string): string[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("turns")
			.select("thread_id")
			.distinct()
			.where("host_origin", "=", siteId)
			.where("session_id", "is not", null)
			.where("thread_id", "is not", null)
			.where("deleted", "=", 0)
			.orderBy("thread_id"),
	)
		.map((r) => r.thread_id)
		.filter((t): t is string => typeof t === "string");
}

/** The harness session IDs that a live turn record of the thread on this host names (R-ET114). */
export function listSessionIdsByThreadAndHost(
	db: Database,
	threadId: string,
	siteId: string,
): string[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("turns")
			.select("session_id")
			.distinct()
			.where("thread_id", "=", threadId)
			.where("host_origin", "=", siteId)
			.where("session_id", "is not", null)
			.where("deleted", "=", 0)
			.orderBy("session_id"),
	)
		.map((r) => r.session_id)
		.filter((s): s is string => typeof s === "string");
}

/**
 * Whether a finished turn of the thread after `after` (by `created_at`, then insertion
 * order) was served by a route other than `routeId`. A turn without a recorded route
 * counts as another route; an open turn counts as none (R-ET107, R-ET150).
 */
export function hasOtherRouteTurnSince(
	db: Database,
	threadId: string,
	routeId: string,
	after: { createdAt: string; seq: number },
): boolean {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("turns")
			.select("id")
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.where(finishedTurn)
			.where(
				sql<boolean>`(created_at > ${after.createdAt} OR (created_at = ${after.createdAt} AND rowid > ${after.seq}))`,
			)
			.where(sql<boolean>`(route_id IS NULL OR route_id <> ${routeId})`)
			.limit(1),
	);
	return row !== null;
}
