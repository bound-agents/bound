import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, getOne, queryBuilder } from "../../query-builder";

/**
 * Reads behind the built-in memory consolidation task
 * (`packages/agent/src/consolidation-context.ts`). Every finder is scoped to the
 * main-agent namespace (`agent_id IS NULL`) and live rows (`deleted = 0`);
 * aux-agent namespaces are consolidated by nobody here and only surface as a
 * count in the stats line.
 */

/** Characters of `value` carried as a candidate snippet. */
const SNIPPET_CHARS = 120;

/** System keys the consolidation pass must never treat as candidates. */
const CONSOLIDATION_EXCLUDED_KEYS = ["_heartbeat_instructions", "_consolidation_instructions"];

/** A consolidation candidate: key, leading snippet of its value, modified_at. */
export interface ConsolidationMemoryRow {
	key: string;
	snippet: string;
	modified_at: string;
}

/**
 * Live main-namespace `default`-tier entries that no live main-namespace
 * `summarizes` edge points at yet, excluding `_internal.*` bookkeeping and the
 * two standing-instruction keys. Ordered by `key`.
 */
export function listUncoveredDefaultMemoryForConsolidation(db: Database): ConsolidationMemoryRow[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory as m")
			.select([
				"m.key as key",
				sql<string>`substr(m.value, 1, ${sql.lit(SNIPPET_CHARS)})`.as("snippet"),
				"m.modified_at as modified_at",
			])
			.where("m.tier", "=", "default")
			.where("m.deleted", "=", 0)
			.where("m.agent_id", "is", null)
			// substr instead of LIKE: `_` is a LIKE wildcard.
			.where(sql<boolean>`substr(m.key, 1, 10) != '_internal.'`)
			.where("m.key", "not in", CONSOLIDATION_EXCLUDED_KEYS)
			.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("memory_edges as e")
							.select("e.id")
							.whereRef("e.target_key", "=", "m.key")
							.where("e.relation", "=", "summarizes")
							.where("e.deleted", "=", 0)
							.where("e.agent_id", "is", null),
					),
				),
			)
			.orderBy("m.key", "asc"),
	);
}

/** A summary with the number of its `summarizes` children modified after it. */
export interface StaleSummaryRow {
	key: string;
	stale_children: number;
}

/**
 * Live main-namespace `summary`-tier entries with at least one live
 * `summarizes` child (same namespace) modified after the summary. Ordered by
 * stale-child count descending, then key.
 */
export function listStaleSummariesForConsolidation(db: Database): StaleSummaryRow[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory as s")
			.innerJoin("memory_edges as e", (join) =>
				join
					.onRef("e.source_key", "=", "s.key")
					.on("e.relation", "=", "summarizes")
					.on("e.deleted", "=", 0)
					.on("e.agent_id", "is", null),
			)
			.innerJoin("semantic_memory as c", (join) =>
				join
					.onRef("c.key", "=", "e.target_key")
					.on("c.deleted", "=", 0)
					.on("c.agent_id", "is", null),
			)
			.select(["s.key as key", (eb) => eb.fn.countAll<number>().as("stale_children")])
			.where("s.tier", "=", "summary")
			.where("s.deleted", "=", 0)
			.where("s.agent_id", "is", null)
			.whereRef("c.modified_at", ">", "s.modified_at")
			.groupBy("s.key")
			.orderBy("stale_children", "desc")
			.orderBy("s.key", "asc"),
	);
}

/**
 * Live main-namespace `summary`-tier entries, oldest `modified_at` first (ties
 * by key) — the order demotion/roll-up candidates are surfaced in.
 */
export function listSummaryTierEntriesForConsolidation(db: Database): ConsolidationMemoryRow[] {
	return getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select([
				"key",
				sql<string>`substr(value, 1, ${sql.lit(SNIPPET_CHARS)})`.as("snippet"),
				"modified_at",
			])
			.where("tier", "=", "summary")
			.where("deleted", "=", 0)
			.where("agent_id", "is", null)
			.orderBy("modified_at", "asc")
			.orderBy("key", "asc"),
	);
}

/** Live entry count for one tier. */
export interface MemoryTierCountRow {
	tier: string;
	n: number;
}

/** Main-namespace per-tier counts plus the aux-namespace total. */
export interface MemoryTierCountsForConsolidation {
	/** Live main-namespace (`agent_id IS NULL`) counts per tier, ordered by tier. */
	main: MemoryTierCountRow[];
	/** Live entries across every aux namespace (`agent_id IS NOT NULL`). */
	auxActive: number;
}

export function listMemoryTierCountsForConsolidation(
	db: Database,
): MemoryTierCountsForConsolidation {
	const main = getAll(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select(["tier", (eb) => eb.fn.countAll<number>().as("n")])
			.where("deleted", "=", 0)
			.where("agent_id", "is", null)
			.groupBy("tier")
			.orderBy("tier", "asc")
			.$narrowType<{ tier: string }>(),
	);
	const aux = getOne(
		db,
		queryBuilder
			.selectFrom("semantic_memory")
			.select((eb) => eb.fn.countAll<number>().as("n"))
			.where("deleted", "=", 0)
			.where("agent_id", "is not", null),
	);
	return { main, auxActive: aux?.n ?? 0 };
}
