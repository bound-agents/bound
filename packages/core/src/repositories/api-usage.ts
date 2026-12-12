import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, queryBuilder } from "../query-builder";

/**
 * One `(endpoint, source, model_id)` bucket of Responses-API usage (#615),
 * summed over non-deleted `api_usage` rows in a time range.
 */
export interface ApiUsageBucket {
	endpoint: string;
	source: string;
	model_id: string;
	tokens_in: number;
	tokens_out: number;
	cache_read: number;
	cache_write: number;
	cost_usd: number;
	request_count: number;
	error_count: number;
}

/**
 * Responses-API usage between `fromISO` and `toISO` (inclusive), grouped by
 * endpoint, source (`http` / `bms`), and model, busiest bucket first.
 */
export function summarizeApiUsage(db: Database, fromISO: string, toISO: string): ApiUsageBucket[] {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("api_usage")
			.select([
				"endpoint",
				"source",
				"model_id",
				sql<number>`SUM(tokens_in)`.as("tokens_in"),
				sql<number>`SUM(tokens_out)`.as("tokens_out"),
				sql<number>`SUM(COALESCE(tokens_cache_read, 0))`.as("cache_read"),
				sql<number>`SUM(COALESCE(tokens_cache_write, 0))`.as("cache_write"),
				sql<number>`SUM(COALESCE(cost_usd, 0))`.as("cost_usd"),
				sql<number>`COUNT(*)`.as("request_count"),
				sql<number>`SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END)`.as("error_count"),
			])
			.where("created_at", ">=", fromISO)
			.where("created_at", "<=", toISO)
			.where("deleted", "=", 0)
			.groupBy(["endpoint", "source", "model_id"])
			.orderBy(sql`COUNT(*)`, "desc")
			.orderBy("endpoint")
			.orderBy("source")
			.orderBy("model_id"),
	);
	return rows as ApiUsageBucket[];
}
