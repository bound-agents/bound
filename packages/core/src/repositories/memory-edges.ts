import type { Database } from "bun:sqlite";
import { chunkKeys, getAll, getAllUncached, getOne, queryBuilder } from "../query-builder";

/** Includes soft-deleted tombstones. */
export function findEdgeDeletedStateById(
	db: Database,
	id: string,
): { id: string; deleted: number } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select(["id", "deleted"])
			.where("id", "=", id)
			.$narrowType<{ deleted: number }>(),
	);
}

export function findEdgeIdentityById(db: Database, id: string) {
	return getOne(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select(["source_key", "target_key", "relation", "agent_id"])
			.where("id", "=", id),
	);
}

export function findActiveEdgeIdById(db: Database, id: string): { id: string } | null {
	return getOne(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select("id")
			.where("id", "=", id)
			.where("deleted", "=", 0),
	);
}

export function listActiveEdgeIdsBySourceAndTarget(
	db: Database,
	sourceKey: string,
	targetKey: string,
	agentId: string | null = null,
): Array<{ id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select("id")
			.where("source_key", "=", sourceKey)
			.where("target_key", "=", targetKey)
			.where("deleted", "=", 0)
			.where("agent_id", agentId === null ? "is" : "=", agentId),
	);
}

/** Active edge ids referencing a key as either source or target. */
export function listActiveEdgeIdsReferencingKey(
	db: Database,
	memoryKey: string,
	agentId: string | null = null,
): Array<{ id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select("id")
			.where((eb) => eb.or([eb("source_key", "=", memoryKey), eb("target_key", "=", memoryKey)]))
			.where("deleted", "=", 0)
			.where("agent_id", agentId === null ? "is" : "=", agentId),
	);
}

/** (child -> parent) pairs for the given detail keys via incoming active `summarizes` edges. */
export function listSummarizesParentsByChildKeys(
	db: Database,
	targetKeys: readonly string[],
): Array<{ child: string; parent: string }> {
	const rows: Array<{ child: string; parent: string }> = [];
	for (const chunk of chunkKeys(targetKeys)) {
		rows.push(
			...getAllUncached(
				db,
				queryBuilder
					.selectFrom("memory_edges as e")
					.select(["e.target_key as child", "e.source_key as parent"])
					.where("e.relation", "=", "summarizes")
					.where("e.deleted", "=", 0)
					.where("e.target_key", "in", chunk),
			),
		);
	}
	return rows;
}

/** Full live edge rows touching a key (either endpoint) in one namespace. */
export function listActiveEdgesForKey(
	db: Database,
	memoryKey: string,
	agentId: string | null = null,
): Array<{
	id: string;
	source_key: string;
	target_key: string;
	relation: string;
	weight: number | null;
	context: string | null;
	modified_at: string;
}> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select(["id", "source_key", "target_key", "relation", "weight", "context", "modified_at"])
			.where((eb) => eb.or([eb("source_key", "=", memoryKey), eb("target_key", "=", memoryKey)]))
			.where("deleted", "=", 0)
			.where("agent_id", agentId === null ? "is" : "=", agentId)
			.orderBy("relation", "asc")
			.orderBy("source_key", "asc")
			.orderBy("target_key", "asc"),
	);
}

/** Live `summarizes` children (target keys) of a summary key in one namespace. */
export function listSummarizesChildKeys(
	db: Database,
	sourceKey: string,
	agentId: string | null = null,
): Array<{ target_key: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("memory_edges")
			.select("target_key")
			.where("source_key", "=", sourceKey)
			.where("relation", "=", "summarizes")
			.where("deleted", "=", 0)
			.where("agent_id", agentId === null ? "is" : "=", agentId),
	);
}

/** Count of live incoming `summarizes` edges to a key in one namespace. */
export function countIncomingSummarizesEdges(
	db: Database,
	targetKey: string,
	agentId: string | null = null,
): number {
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("memory_edges")
				.select((eb) => eb.fn.countAll<number>().as("n"))
				.where("target_key", "=", targetKey)
				.where("relation", "=", "summarizes")
				.where("deleted", "=", 0)
				.where("agent_id", agentId === null ? "is" : "=", agentId),
		)?.n ?? 0
	);
}
