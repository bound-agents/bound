import type { Database } from "bun:sqlite";
import { findLatestTurnCacheStateByThread } from "@bound/core";

export type CacheState = "warm" | "cold";

/**
 * Predicts whether the LLM prompt cache is warm or cold for a given thread.
 *
 * Uses the most recent turn's cache metrics and timestamp:
 * - "warm": last turn had cache activity (read or write > 0) AND is within TTL
 * - "cold": no recent turn, beyond TTL, or no cache activity
 *
 * @param ttlMs Cache TTL in milliseconds (e.g., 300_000 for 5m, 3_600_000 for 1h)
 * @param nowMs Current time in epoch ms. Defaults to `Date.now()`. Injectable so
 *   tests pin the clock instead of racing the wall clock against a seeded
 *   `created_at` — a turn timestamped relative to `Date.now()` and then compared
 *   against a later `Date.now()` can cross the TTL boundary under a slow run.
 */
export function predictCacheState(
	db: Database,
	threadId: string,
	ttlMs: number,
	nowMs: number = Date.now(),
): CacheState {
	let row: ReturnType<typeof findLatestTurnCacheStateByThread>;
	try {
		row = findLatestTurnCacheStateByThread(db, threadId);
	} catch {
		// turns table may not exist (e.g., test environments without metrics schema)
		return "cold";
	}

	if (!row) return "cold";

	const cacheRead = row.tokens_cache_read ?? 0;
	const cacheWrite = row.tokens_cache_write ?? 0;
	const hadCacheActivity = cacheRead > 0 || cacheWrite > 0;

	if (!hadCacheActivity) return "cold";

	const msSinceTurn = nowMs - new Date(row.created_at).getTime();
	return msSinceTurn < ttlMs ? "warm" : "cold";
}

/** TTL durations in milliseconds, keyed by the API TTL string. */
export const CACHE_TTL_MS: Record<"5m" | "1h", number> = {
	"5m": 5 * 60_000,
	"1h": 60 * 60_000,
};

/**
 * Cache TTL for warm/cold path prediction, uniform across interfaces. Agent
 * tool-use turns routinely take 30-130+ seconds, so a 5m TTL between user
 * messages would force cold reassembly and provider-side cache misses.
 */
export const CACHE_TTL = "1h" as const;
