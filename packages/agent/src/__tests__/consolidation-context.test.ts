/**
 * Date-suffix grouping in buildConsolidationContext: keys whose trailing
 * segment is date-shaped (any year) cluster on their shared prefix; keys
 * whose trailing segment is not a date are not merged at the exact-key level.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import { buildConsolidationContext } from "../consolidation-context";

const SITE = "00000000-0000-0000-0000-00000000c0df";

function addMemory(db: Database, key: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"semantic_memory",
		{
			id: randomUUID(),
			key,
			value: `value for ${key}`,
			source: "test",
			created_at: now,
			modified_at: now,
			last_accessed_at: now,
			deleted: 0,
			tier: "default",
			agent_id: null,
		},
		SITE,
	);
}

describe("buildConsolidationContext date-suffix grouping", () => {
	let db: Database;

	beforeAll(() => {
		db = createDatabase(":memory:");
		applySchema(db);
	});

	beforeEach(() => {
		db.run("DELETE FROM semantic_memory");
	});

	afterAll(() => {
		db.close();
	});

	it("clusters 2027+ dated keys across dates", () => {
		addMemory(db, "curiosity:topic-a:2027-01-15");
		addMemory(db, "curiosity:topic-a:2027-03-02");
		addMemory(db, "curiosity:topic-a:2031-12-31");
		const out = buildConsolidationContext(db);
		expect(out).toContain("### curiosity:topic-a (3 entries)");
	});

	it("clusters compact, quarter, month, and timestamped date shapes", () => {
		addMemory(db, "research:topic-b:20270115");
		addMemory(db, "research:topic-b:2027-Q1");
		addMemory(db, "research:topic-b:2028-02");
		addMemory(db, "research:topic-b:2029-05-06T0930");
		const out = buildConsolidationContext(db);
		expect(out).toContain("### research:topic-b (4 entries)");
	});

	it("does not strip non-date trailing segments", () => {
		// Two dated keys strip to curiosity:topic-c; 2027-plan is not a date, so
		// the exact-key level sees only 2 entries and no topic-c cluster forms.
		// All three fall through to the top-level namespace instead.
		addMemory(db, "curiosity:topic-c:2027-01-01");
		addMemory(db, "curiosity:topic-c:2027-02-01");
		addMemory(db, "curiosity:topic-c:2027-plan");
		const out = buildConsolidationContext(db);
		expect(out).not.toContain("### curiosity:topic-c (");
		expect(out).toContain("### curiosity (3 entries)");
	});
});
