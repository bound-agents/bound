import { expect, test } from "bun:test";
import { createDatabase } from "../../database";
import { applySchema } from "../../schema";
import { readMemoryGraphOverview } from "../queries/memory-graph-overview";

test("memory overview prioritizes tiers and recency, counts the live graph, and returns only visible edges", () => {
	using db = createDatabase(":memory:");
	applySchema(db);
	const old = "2026-01-01T00:00:00.000Z";
	const recent = "2026-01-02T00:00:00.000Z";
	const insert = db.prepare(
		"INSERT INTO semantic_memory (id, key, value, tier, created_at, modified_at, deleted, agent_id) VALUES (?, ?, 'preview body', ?, ?, ?, ?, ?)",
	);
	insert.run("1", "pinned", "pinned", old, old, 0, null);
	insert.run("2", "summary", "summary", old, old, 0, null);
	insert.run("3", "a-recent", "detail", old, recent, 0, null);
	insert.run("4", "b-recent", "default", old, recent, 0, null);
	insert.run("5", "default-old", "default", old, old, 0, null);
	insert.run("6", "aux", "pinned", old, recent, 0, "aux-1");
	insert.run("7", "deleted", "pinned", old, recent, 1, null);
	const edge = db.prepare(
		"INSERT INTO memory_edges (id, source_key, target_key, relation, created_at, modified_at, deleted, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	edge.run("1", "pinned", "summary", "summarizes", old, old, 0, null);
	edge.run("2", "pinned", "a-recent", "related_to", old, recent, 0, null);
	edge.run("3", "pinned", "b-recent", "related_to", old, recent, 0, null);
	edge.run("4", "pinned", "deleted", "related_to", old, recent, 0, null);
	edge.run("5", "aux", "pinned", "related_to", old, recent, 0, null);
	edge.run("6", "pinned", "summary", "related_to", old, recent, 0, "aux-1");
	edge.run("7", "pinned", "summary", "informs", old, recent, 1, null);

	const graph = readMemoryGraphOverview(db, { nodeLimit: 3, edgeLimit: 10, previewChars: 7 });
	expect(graph.totalNodes).toBe(5);
	expect(graph.totalEdges).toBe(3);
	expect(graph.nodes.map((n) => [n.key, n.value])).toEqual([
		["pinned", "preview"],
		["summary", "preview"],
		["a-recent", "preview"],
	]);
	expect(graph.edges.map((e) => e.target_key)).toEqual(["a-recent", "summary"]);
	const densityBound = readMemoryGraphOverview(db, { nodeLimit: 3, edgeLimit: 1, previewChars: 7 });
	expect(densityBound.edges.map((e) => e.target_key)).toEqual(["a-recent"]);
	expect(densityBound.totalEdges).toBe(3);
});
