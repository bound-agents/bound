import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import fc from "fast-check";
import {
	cascadeDeleteEdges,
	getNeighbors,
	removeEdges,
	traverseGraph,
	upsertEdge,
} from "../graph-queries";

const keys = ["0", "1", "-1", "__proto__", "x/0", "x|0", "0|x", "x", "é"] as const;
const keyArb = fc.constantFrom(...keys);
const relationArb = fc.constantFrom("related_to", "informs");
const site = "test";
const at = "2026-01-01T00:00:00.000Z";

function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	for (const key of keys) {
		insertRow(
			db,
			"semantic_memory",
			{ id: key, key, value: `value:${key}`, created_at: at, modified_at: at, deleted: 0 },
			site,
		);
	}
	return db;
}

type Edge = { from: string; to: string; relation: string; weight: number };
function observe(
	db: Database,
	edges: Edge[],
	live: Set<string>,
	start: string,
	depth: number,
	relation?: string,
) {
	// Layers of reachable vertices; endpoints that are tombstoned aren't emitted,
	// but active edges can still bridge them (replicated writes can arrive out of order).
	const distances = new Map<string, number>([[start, 0]]);
	for (let distance = 1; distance <= Math.max(1, Math.min(depth, 3)); distance++) {
		for (const e of edges) {
			if (
				(!relation || e.relation === relation) &&
				distances.get(e.from) === distance - 1 &&
				!distances.has(e.to)
			)
				distances.set(e.to, distance);
		}
	}
	const actual = traverseGraph(db, start, depth, relation);
	const expected = [...distances.entries()].filter(([k, d]) => d > 0 && live.has(k));
	expect(actual.map((r) => [r.key, r.depth]).sort()).toEqual(expected.sort());
	for (const r of actual) {
		expect(r.value).toBe(`value:${r.key}`);
		expect(
			edges.some(
				(e) =>
					e.to === r.key &&
					distances.get(e.from) === r.depth - 1 &&
					(!relation || relation === e.relation) &&
					e.relation === r.viaRelation &&
					e.weight === r.viaWeight,
			),
		).toBe(true);
	}
	for (const direction of ["out", "in", "both"] as const) {
		const neighbors = edges.flatMap((e) => [
			...(direction !== "in" && e.from === start && live.has(e.to)
				? [["out", e.to, e.relation, e.weight]]
				: []),
			...(direction !== "out" && e.to === start && live.has(e.from)
				? [["in", e.from, e.relation, e.weight]]
				: []),
		]);
		expect(
			getNeighbors(db, start, direction)
				.map((r) => [r.direction, r.key, r.relation, r.weight])
				.sort(),
		).toEqual(neighbors.sort());
	}
}

it("refines a directed graph through updates, tombstones, rejected writes and delayed reads", () => {
	const op = fc.record({
		kind: fc.constantFrom("put", "put", "remove", "cascade", "node", "invalid", "query"),
		from: keyArb,
		to: keyArb,
		relation: relationArb,
		weight: fc.integer({ min: 0, max: 10 }),
	});
	fc.assert(
		fc.property(
			fc.array(op, { minLength: 3, maxLength: 12 }),
			fc.boolean(),
			keyArb,
			fc.integer({ min: 0, max: 5 }),
			fc.option(relationArb, { nil: undefined }),
			(ops, eager, start, depth, relation) => {
				using db = fixture();
				const live = new Set<string>(keys);
				const edges = new Map<string, Edge>();
				for (const { kind, from, to, relation: rel, weight } of ops) {
					const id = JSON.stringify([from, to, rel]);
					if (kind === "put") {
						upsertEdge(db, from, to, rel, weight, site);
						edges.set(id, { from, to, relation: rel, weight });
					} else if (kind === "remove") {
						expect(removeEdges(db, from, to, rel, site)).toBe(Number(edges.delete(id)));
					} else if (kind === "cascade") {
						const removed = [...edges].filter(([, e]) => e.from === from || e.to === from);
						expect(cascadeDeleteEdges(db, from, site)).toBe(removed.length);
						for (const [key] of removed) edges.delete(key);
					} else if (kind === "node") {
						if (live.has(from)) live.delete(from);
						else live.add(from);
						updateRow(db, "semantic_memory", from, { deleted: Number(!live.has(from)) }, site);
					} else if (kind === "invalid") {
						expect(() => upsertEdge(db, from, to, "", weight, site)).toThrow();
					}
					if (eager || kind === "query")
						observe(db, [...edges.values()], live, from, depth, relation);
				}
				observe(db, [...edges.values()], live, start, depth, relation);
			},
		),
		{ numRuns: 55 },
	);
});

it("matches shortest paths on relabeled diamonds, self-loops and cycles", () => {
	fc.assert(
		fc.property(
			fc.shuffledSubarray([...keys], { minLength: 4, maxLength: 4 }),
			fc.integer({ min: 0, max: 5 }),
			([a, b, c, d], depth) => {
				using db = fixture();
				const edges = [
					[a, b],
					[a, c],
					[b, d],
					[c, d],
					[d, a],
					[b, b],
				].map(([from, to], weight) => ({ from, to, weight, relation: "related_to" }));
				for (const e of edges) upsertEdge(db, e.from, e.to, e.relation, e.weight, site);
				observe(db, edges, new Set(keys), a, depth);
			},
		),
		{ numRuns: 45 },
	);
});

it("preserves tuples that serialize to the same delimiter-joined edge text", () => {
	fc.assert(
		fc.property(keyArb, keyArb, keyArb, (a, b, c) => {
			using db = fixture();
			const left = upsertEdge(db, `${a}|${b}`, c, "related_to", 1, site);
			const right = upsertEdge(db, a, `${b}|${c}`, "related_to", 2, site);
			expect(left).not.toBe(right);
			expect(removeEdges(db, a, `${b}|${c}`, "related_to", site)).toBe(1);
			expect(removeEdges(db, `${a}|${b}`, c, "related_to", site)).toBe(1);
		}),
		{ numRuns: 15 },
	);
});
