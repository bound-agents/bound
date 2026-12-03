import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { CANONICAL_RELATIONS } from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID } from "@bound/shared";
import { SEED_PERF_DEFAULTS, seedPerfDb } from "../seed-perf-db";

const SMALL = { threadCount: 20, memoryCount: 50, edgeCount: 25 };

let db: Database | null = null;

afterEach(() => {
	db?.close();
	db = null;
});

function open(): Database {
	db = new Database(":memory:");
	return db;
}

function count(d: Database, sql: string): number {
	return (d.query(sql).get() as { n: number }).n;
}

describe("seedPerfDb", () => {
	it("exposes the issue's default counts", () => {
		expect(SEED_PERF_DEFAULTS.threadCount).toBe(2000);
		expect(SEED_PERF_DEFAULTS.memoryCount).toBe(5000);
		expect(SEED_PERF_DEFAULTS.edgeCount).toBe(2500);
	});

	it("seeds exactly the requested counts into the real schema", () => {
		const d = open();
		const result = seedPerfDb(d, SMALL);
		expect(result.threads).toBe(20);
		expect(result.memories).toBe(50);
		expect(result.edges).toBe(25);
		expect(count(d, "SELECT COUNT(*) AS n FROM threads WHERE deleted = 0")).toBe(20);
		expect(count(d, "SELECT COUNT(*) AS n FROM semantic_memory WHERE deleted = 0")).toBe(50);
		expect(count(d, "SELECT COUNT(*) AS n FROM memory_edges WHERE deleted = 0")).toBe(25);
		// One user message per thread keeps every thread in the default directory.
		expect(count(d, "SELECT COUNT(*) AS n FROM messages WHERE role = 'user'")).toBe(20);
		expect(count(d, "SELECT COUNT(*) AS n FROM users")).toBe(1);
		// Writes went through the outbox, so the change_log carries every row.
		expect(count(d, "SELECT COUNT(*) AS n FROM change_log")).toBe(20 + 20 + 50 + 25 + 1);
	});

	it("produces schema-valid rows: integrity, owner, tiers, sources, edges", () => {
		const d = open();
		const result = seedPerfDb(d, SMALL);
		expect(
			(d.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
		).toBe("ok");
		expect(result.userId).toBe(deterministicUUID(BOUND_NAMESPACE, "test-user"));
		expect(count(d, `SELECT COUNT(*) AS n FROM threads WHERE user_id = '${result.userId}'`)).toBe(
			20,
		);

		const tiers = d
			.query("SELECT tier, COUNT(*) AS n FROM semantic_memory GROUP BY tier")
			.all() as Array<{ tier: string; n: number }>;
		for (const t of tiers) expect(["pinned", "summary", "default", "detail"]).toContain(t.tier);
		const total = Object.values(result.tiers).reduce((a, b) => a + b, 0);
		expect(total).toBe(50);
		for (const t of tiers) expect(result.tiers[t.tier as keyof typeof result.tiers]).toBe(t.n);

		// Unique memory keys; every non-null source points at a seeded thread.
		expect(count(d, "SELECT COUNT(DISTINCT key) AS n FROM semantic_memory")).toBe(50);
		expect(
			count(
				d,
				"SELECT COUNT(*) AS n FROM semantic_memory m WHERE m.source IS NOT NULL AND m.source NOT IN (SELECT id FROM threads)",
			),
		).toBe(0);

		// Edges: canonical relations, both endpoints exist, no self-loops, no duplicates.
		const relations = d.query("SELECT DISTINCT relation FROM memory_edges").all() as Array<{
			relation: string;
		}>;
		for (const r of relations)
			expect(CANONICAL_RELATIONS as readonly string[]).toContain(r.relation);
		expect(
			count(
				d,
				`SELECT COUNT(*) AS n FROM memory_edges e
				 WHERE e.source_key NOT IN (SELECT key FROM semantic_memory)
				    OR e.target_key NOT IN (SELECT key FROM semantic_memory)
				    OR e.source_key = e.target_key`,
			),
		).toBe(0);
		expect(
			count(d, "SELECT COUNT(DISTINCT source_key || '>' || target_key) AS n FROM memory_edges"),
		).toBe(25);

		// Timestamps are ISO 8601 and parse.
		const ts = d.query("SELECT last_message_at FROM threads").all() as Array<{
			last_message_at: string;
		}>;
		for (const r of ts) expect(Number.isNaN(Date.parse(r.last_message_at))).toBe(false);
	});

	it("is deterministic for the same seed and differs across seeds", () => {
		const dump = (seed: number) => {
			const d = new Database(":memory:");
			seedPerfDb(d, { ...SMALL, seed });
			const rows = [
				d.query("SELECT id, title, last_message_at FROM threads ORDER BY id").all(),
				d.query("SELECT id, key, value, tier, source FROM semantic_memory ORDER BY id").all(),
				d
					.query(
						"SELECT id, source_key, target_key, relation, weight FROM memory_edges ORDER BY id",
					)
					.all(),
			];
			d.close();
			return JSON.stringify(rows);
		};
		expect(dump(1)).toBe(dump(1));
		expect(dump(1)).not.toBe(dump(2));
	});

	it("handles zero counts and rejects impossible edge requests", () => {
		const d = open();
		const result = seedPerfDb(d, { threadCount: 0, memoryCount: 0, edgeCount: 0 });
		expect(result.threads + result.memories + result.edges).toBe(0);
		expect(() => seedPerfDb(open(), { threadCount: 1, memoryCount: 1, edgeCount: 1 })).toThrow();
		expect(() => seedPerfDb(open(), { threadCount: 1, memoryCount: 3, edgeCount: 7 })).toThrow(
			/exceeds/,
		);
		expect(() => seedPerfDb(open(), { threadCount: -1 })).toThrow(/non-negative/);
	});
});
