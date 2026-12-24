import type { Database } from "bun:sqlite";
import { getAll, getOne, queryBuilder } from "../../query-builder";

/** Main-namespace overview and totals for the live graph (excluding dangling edges). */
export function readMemoryGraphOverview(
	db: Database,
	{
		nodeLimit,
		edgeLimit,
		previewChars,
	}: { nodeLimit: number; edgeLimit: number; previewChars: number },
) {
	const live = queryBuilder
		.selectFrom("semantic_memory as m")
		.where("m.deleted", "=", 0)
		.where("m.agent_id", "is", null);
	const selected = live
		.select("m.key")
		.orderBy((eb) => eb.case("m.tier").when("pinned").then(0).when("summary").then(1).else(2).end())
		.orderBy("m.modified_at", "desc")
		.orderBy("m.key", "asc")
		.limit(nodeLimit);
	const liveEdges = queryBuilder
		.selectFrom("memory_edges as e")
		.where("e.deleted", "=", 0)
		.where("e.agent_id", "is", null);

	const nodes = getAll(
		db,
		selected
			.leftJoin("threads as t", (join) =>
				join.onRef("m.source", "=", "t.id").on("t.deleted", "=", 0),
			)
			.select([
				"m.tier",
				"m.source",
				"m.modified_at",
				"t.title as source_thread_title",
				"t.color as source_color",
			])
			.select((eb) =>
				eb.fn<string>("substr", ["m.value", eb.val(1), eb.val(previewChars)]).as("value"),
			),
	);
	const edges = getAll(
		db,
		liveEdges
			.where("e.source_key", "in", selected)
			.where("e.target_key", "in", selected)
			.select(["e.source_key", "e.target_key", "e.relation", "e.modified_at"])
			.orderBy("e.modified_at", "desc")
			.orderBy("e.source_key", "asc")
			.orderBy("e.target_key", "asc")
			.orderBy("e.relation", "asc")
			.limit(edgeLimit),
	);
	const totalNodes =
		getOne(
			db,
			live.select((eb) => eb.fn.countAll<number>().as("n")),
		)?.n ?? 0;
	const totalEdges =
		getOne(
			db,
			liveEdges
				.innerJoin("semantic_memory as source", (join) =>
					join
						.onRef("source.key", "=", "e.source_key")
						.on("source.deleted", "=", 0)
						.on("source.agent_id", "is", null),
				)
				.innerJoin("semantic_memory as target", (join) =>
					join
						.onRef("target.key", "=", "e.target_key")
						.on("target.deleted", "=", 0)
						.on("target.agent_id", "is", null),
				)
				.select((eb) => eb.fn.countAll<number>().as("n")),
		)?.n ?? 0;
	return { nodes, edges, totalNodes, totalEdges };
}
