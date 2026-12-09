import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { MemoryEdge, SemanticMemory } from "@bound/shared";
import { createCoreTestDb } from "../../../__tests__/test-database";
import { insertRow, softDelete } from "../../../index";
import {
	listMemoryTierCountsForConsolidation,
	listStaleSummariesForConsolidation,
	listSummaryTierEntriesForConsolidation,
	listUncoveredDefaultMemoryForConsolidation,
} from "../memory-consolidation";

const SITE_ID = "test-site";
const TS = "2026-01-01T00:00:00.000Z";

let db: Database;
let seq = 0;

function seedMemory(overrides: Partial<SemanticMemory> & Pick<SemanticMemory, "key">): string {
	const id = overrides.id ?? `m-${++seq}`;
	const row: SemanticMemory = {
		id,
		key: overrides.key,
		value: overrides.value ?? "v",
		source: overrides.source ?? null,
		created_at: overrides.created_at ?? TS,
		modified_at: overrides.modified_at ?? TS,
		last_accessed_at: overrides.last_accessed_at ?? null,
		tier: overrides.tier ?? "default",
		deleted: overrides.deleted ?? 0,
		agent_id: overrides.agent_id ?? null,
	};
	insertRow(db, "semantic_memory", row, SITE_ID);
	return id;
}

function seedEdge(
	overrides: Partial<MemoryEdge> & Pick<MemoryEdge, "source_key" | "target_key">,
): string {
	const id = overrides.id ?? `e-${++seq}`;
	const row: MemoryEdge = {
		id,
		source_key: overrides.source_key,
		target_key: overrides.target_key,
		relation: overrides.relation ?? "summarizes",
		weight: overrides.weight ?? 1.0,
		created_at: overrides.created_at ?? TS,
		modified_at: overrides.modified_at ?? TS,
		deleted: overrides.deleted ?? 0,
		agent_id: overrides.agent_id ?? null,
	};
	insertRow(db, "memory_edges", row, SITE_ID);
	return id;
}

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("listUncoveredDefaultMemoryForConsolidation", () => {
	it("returns live main-namespace default entries with a 120-char snippet, ordered by key", () => {
		seedMemory({ key: "b:two", value: "x".repeat(300), modified_at: "2026-02-02T00:00:00.000Z" });
		seedMemory({ key: "a:one", value: "short" });
		const rows = listUncoveredDefaultMemoryForConsolidation(db);
		expect(rows.map((r) => r.key)).toEqual(["a:one", "b:two"]);
		expect(rows[0]).toEqual({ key: "a:one", snippet: "short", modified_at: TS });
		expect(rows[1]?.snippet).toHaveLength(120);
	});

	it("excludes other tiers, soft-deleted rows, and aux namespaces", () => {
		seedMemory({ key: "keep:me" });
		seedMemory({ key: "sum:x", tier: "summary" });
		seedMemory({ key: "pin:x", tier: "pinned" });
		seedMemory({ key: "det:x", tier: "detail" });
		seedMemory({ key: "aux:x", agent_id: "aux-1" });
		const dead = seedMemory({ key: "dead:x" });
		softDelete(db, "semantic_memory", dead, SITE_ID);
		expect(listUncoveredDefaultMemoryForConsolidation(db).map((r) => r.key)).toEqual(["keep:me"]);
	});

	it("excludes _internal.* keys and the standing-instruction keys, but not look-alikes", () => {
		seedMemory({ key: "_internal.state" });
		seedMemory({ key: "_heartbeat_instructions" });
		seedMemory({ key: "_consolidation_instructions" });
		// `_` is a LIKE wildcard; a naive LIKE '_internal.%' would also drop this.
		seedMemory({ key: "xinternal.state" });
		expect(listUncoveredDefaultMemoryForConsolidation(db).map((r) => r.key)).toEqual([
			"xinternal.state",
		]);
	});

	it("excludes entries already covered by a live main-namespace summarizes edge", () => {
		seedMemory({ key: "c:covered" });
		seedMemory({ key: "c:dead-edge" });
		seedMemory({ key: "c:other-relation" });
		seedMemory({ key: "c:aux-edge" });
		seedEdge({ source_key: "_summary:c", target_key: "c:covered" });
		const deadEdge = seedEdge({ source_key: "_summary:c", target_key: "c:dead-edge" });
		softDelete(db, "memory_edges", deadEdge, SITE_ID);
		seedEdge({ source_key: "_summary:c", target_key: "c:other-relation", relation: "related_to" });
		seedEdge({ source_key: "_summary:c", target_key: "c:aux-edge", agent_id: "aux-1" });
		expect(listUncoveredDefaultMemoryForConsolidation(db).map((r) => r.key)).toEqual([
			"c:aux-edge",
			"c:dead-edge",
			"c:other-relation",
		]);
	});
});

describe("listStaleSummariesForConsolidation", () => {
	it("counts only children modified after the summary, ordered by count desc", () => {
		seedMemory({ key: "_summary:a", tier: "summary", modified_at: "2026-02-01T00:00:00.000Z" });
		seedMemory({ key: "_summary:b", tier: "summary", modified_at: "2026-02-01T00:00:00.000Z" });
		seedMemory({ key: "_summary:fresh", tier: "summary", modified_at: "2026-02-01T00:00:00.000Z" });
		for (const k of ["a1", "b1", "b2"]) {
			seedMemory({ key: k, tier: "detail", modified_at: "2026-03-01T00:00:00.000Z" });
		}
		seedMemory({ key: "old", tier: "detail", modified_at: "2026-01-01T00:00:00.000Z" });
		seedEdge({ source_key: "_summary:a", target_key: "a1" });
		seedEdge({ source_key: "_summary:a", target_key: "old" });
		seedEdge({ source_key: "_summary:b", target_key: "b1" });
		seedEdge({ source_key: "_summary:b", target_key: "b2" });
		seedEdge({ source_key: "_summary:fresh", target_key: "old" });
		expect(listStaleSummariesForConsolidation(db)).toEqual([
			{ key: "_summary:b", stale_children: 2 },
			{ key: "_summary:a", stale_children: 1 },
		]);
	});

	it("ignores aux-namespace summaries, edges, and children", () => {
		const newer = "2026-03-01T00:00:00.000Z";
		// Aux summary with a stale aux child.
		seedMemory({ key: "_summary:aux", tier: "summary", agent_id: "aux-1" });
		seedMemory({ key: "aux-child", modified_at: newer, agent_id: "aux-1" });
		seedEdge({ source_key: "_summary:aux", target_key: "aux-child", agent_id: "aux-1" });
		// Main summary whose only newer child lives in an aux namespace.
		seedMemory({ key: "_summary:main", tier: "summary" });
		seedMemory({ key: "shared-child", modified_at: newer, agent_id: "aux-1" });
		seedEdge({ source_key: "_summary:main", target_key: "shared-child" });
		expect(listStaleSummariesForConsolidation(db)).toEqual([]);
	});

	it("ignores soft-deleted children and edges", () => {
		const newer = "2026-03-01T00:00:00.000Z";
		seedMemory({ key: "_summary:s", tier: "summary" });
		const child = seedMemory({ key: "gone", modified_at: newer });
		seedEdge({ source_key: "_summary:s", target_key: "gone" });
		seedMemory({ key: "edge-gone", modified_at: newer });
		const edge = seedEdge({ source_key: "_summary:s", target_key: "edge-gone" });
		softDelete(db, "semantic_memory", child, SITE_ID);
		softDelete(db, "memory_edges", edge, SITE_ID);
		expect(listStaleSummariesForConsolidation(db)).toEqual([]);
	});
});

describe("listSummaryTierEntriesForConsolidation", () => {
	it("returns live main-namespace summary entries oldest first", () => {
		seedMemory({ key: "s:new", tier: "summary", modified_at: "2026-05-01T00:00:00.000Z" });
		seedMemory({ key: "s:old", tier: "summary", modified_at: "2026-01-01T00:00:00.000Z" });
		seedMemory({ key: "s:aux", tier: "summary", agent_id: "aux-1" });
		seedMemory({ key: "d:x", tier: "default" });
		const dead = seedMemory({ key: "s:dead", tier: "summary" });
		softDelete(db, "semantic_memory", dead, SITE_ID);
		expect(listSummaryTierEntriesForConsolidation(db)).toEqual([
			{ key: "s:old", snippet: "v", modified_at: "2026-01-01T00:00:00.000Z" },
			{ key: "s:new", snippet: "v", modified_at: "2026-05-01T00:00:00.000Z" },
		]);
	});
});

describe("listMemoryTierCountsForConsolidation", () => {
	it("counts live main-namespace tiers and the aux total separately", () => {
		seedMemory({ key: "p", tier: "pinned" });
		seedMemory({ key: "s", tier: "summary" });
		seedMemory({ key: "d1" });
		seedMemory({ key: "d2" });
		seedMemory({ key: "aux1", agent_id: "aux-1" });
		seedMemory({ key: "aux2", agent_id: "aux-2", tier: "pinned" });
		const dead = seedMemory({ key: "dead" });
		softDelete(db, "semantic_memory", dead, SITE_ID);
		const deadAux = seedMemory({ key: "deadaux", agent_id: "aux-1" });
		softDelete(db, "semantic_memory", deadAux, SITE_ID);
		expect(listMemoryTierCountsForConsolidation(db)).toEqual({
			main: [
				{ tier: "default", n: 2 },
				{ tier: "pinned", n: 1 },
				{ tier: "summary", n: 1 },
			],
			auxActive: 2,
		});
	});

	it("returns empty counts on an empty table", () => {
		expect(listMemoryTierCountsForConsolidation(db)).toEqual({ main: [], auxActive: 0 });
	});
});
