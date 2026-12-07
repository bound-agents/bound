import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import {
	connectCuratedMemory,
	disconnectCuratedMemory,
	forgetCuratedMemory,
	forgetCuratedMemoryByPrefix,
	getCuratedMemory,
	getMemoryCurationMeta,
	listCuratedMemory,
	setCuratedMemory,
} from "../memory-curation";

const SITE = "site-a";

function changeLogCount(db: Database, table: string): number {
	return (
		db.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = ?").get(table) as {
			n: number;
		}
	).n;
}

function seedAgent(db: Database, id: string, name: string): void {
	const now = "2026-01-01T00:00:00.000Z";
	insertRow(
		db,
		"agents",
		{
			id,
			name,
			persona: "p",
			tools: null,
			model_hint: null,
			retired_at: null,
			created_by_thread: null,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

function store(
	db: Database,
	key: string,
	value: string,
	tier?: "pinned" | "summary" | "default" | "detail",
) {
	const result = setCuratedMemory(db, SITE, { key, value, tier });
	if (!result.ok) throw new Error(result.error.message);
	return result.value;
}

describe("memory curation service (#469)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	afterEach(() => db.close());

	it("creates, updates value, and changes tier through the outbox", () => {
		const created = store(db, "a:one", "first");
		expect(created.created).toBe(true);
		expect(created.entry).toMatchObject({
			key: "a:one",
			value: "first",
			tier: "default",
			source: "operator",
			agent: null,
		});

		const updated = store(db, "a:one", "second");
		expect(updated.created).toBe(false);
		expect(updated.entry.value).toBe("second");

		const tiered = setCuratedMemory(db, SITE, { key: "a:one", tier: "summary" });
		expect(tiered.ok && tiered.value.entry).toMatchObject({ tier: "summary", value: "second" });
		expect(changeLogCount(db, "semantic_memory")).toBe(3);
	});

	it("rejects tier-only changes on missing keys and invalid input", () => {
		const missing = setCuratedMemory(db, SITE, { key: "nope", tier: "pinned" });
		expect(!missing.ok && missing.error.status).toBe(404);
		const noop = setCuratedMemory(db, SITE, { key: "k" });
		expect(!noop.ok && noop.error.status).toBe(400);
		const empty = setCuratedMemory(db, SITE, { key: "  ", value: "v" });
		expect(!empty.ok && empty.error.status).toBe(400);
		const badTier = setCuratedMemory(db, SITE, { key: "k", value: "v", tier: "bogus" as never });
		expect(!badTier.ok && badTier.error.status).toBe(400);
	});

	it("enforces pinned count and size caps on promotion but always allows demotion", () => {
		const limits = { pinnedCountCap: 1, pinnedSizeCap: 10 };
		expect(
			setCuratedMemory(db, SITE, { key: "p1", value: "short", tier: "pinned" }, limits).ok,
		).toBe(true);
		store(db, "p2", "short");
		const over = setCuratedMemory(db, SITE, { key: "p2", tier: "pinned" }, limits);
		expect(!over.ok && over.error.status).toBe(409);
		expect(!over.ok && over.error.message).toContain("count cap reached (1/1)");

		const tooBig = setCuratedMemory(db, SITE, { key: "p1", value: "x".repeat(11) }, limits);
		expect(!tooBig.ok && tooBig.error.message).toContain("over the per-entry cap of 10");

		// Demoting the pinned entry is allowed even with an oversized value.
		const demote = setCuratedMemory(
			db,
			SITE,
			{ key: "p1", value: "x".repeat(50), tier: "default" },
			limits,
		);
		expect(demote.ok).toBe(true);
	});

	it("restores a soft-deleted entry instead of colliding on the key", () => {
		store(db, "gone", "v1");
		expect(forgetCuratedMemory(db, SITE, "gone").ok).toBe(true);
		const again = store(db, "gone", "v2");
		expect(again.created).toBe(true);
		expect(again.entry.value).toBe("v2");
	});

	it("lists with tier, literal prefix, and substring filters plus pagination", () => {
		store(db, "proj_a:1", "alpha body", "pinned");
		store(db, "proj_a:2", "beta body");
		store(db, "projXa:3", "gamma");
		store(db, "other", "mentions ALPHA");

		const byPrefix = listCuratedMemory(db, { prefix: "proj_a:" });
		expect(byPrefix.ok && byPrefix.value.entries.map((e) => e.key).sort()).toEqual([
			"proj_a:1",
			"proj_a:2",
		]);

		const byTier = listCuratedMemory(db, { tier: "pinned" });
		expect(byTier.ok && byTier.value.entries.map((e) => e.key)).toEqual(["proj_a:1"]);

		const bySearch = listCuratedMemory(db, { query: "alpha" });
		expect(bySearch.ok && bySearch.value.entries.map((e) => e.key).sort()).toEqual([
			"other",
			"proj_a:1",
		]);

		const page = listCuratedMemory(db, { limit: 2, offset: 0 });
		expect(page.ok && page.value.entries.length).toBe(2);
		expect(page.ok && page.value.total).toBe(4);

		const bad = listCuratedMemory(db, { tier: "nope" });
		expect(!bad.ok && bad.error.status).toBe(400);
	});

	it("scopes every operation to an aux namespace by name", () => {
		seedAgent(db, "agent-1", "scout");
		const set = setCuratedMemory(db, SITE, { key: "k", value: "aux", agent: "scout" });
		expect(set.ok && set.value.entry.agent).toBe("scout");
		store(db, "k", "main");

		const aux = getCuratedMemory(db, "k", "scout");
		expect(aux.ok && aux.value.entry.value).toBe("aux");
		const main = getCuratedMemory(db, "k");
		expect(main.ok && main.value.entry.value).toBe("main");

		const unknown = listCuratedMemory(db, { agent: "ghost" });
		expect(!unknown.ok && unknown.error.status).toBe(404);

		const meta = getMemoryCurationMeta(db, "scout");
		expect(meta.ok && meta.value.agents).toEqual(["scout"]);
	});

	it("connects with canonical relations only and reports edges on get", () => {
		store(db, "s", "summary", "summary");
		store(db, "d", "detail body");
		const bad = connectCuratedMemory(db, SITE, {
			source_key: "s",
			target_key: "d",
			relation: "loves",
		});
		expect(!bad.ok && bad.error.status).toBe(400);
		const missing = connectCuratedMemory(db, SITE, {
			source_key: "s",
			target_key: "x",
			relation: "informs",
		});
		expect(!missing.ok && missing.error.status).toBe(404);

		expect(
			connectCuratedMemory(db, SITE, { source_key: "s", target_key: "d", relation: "summarizes" })
				.ok,
		).toBe(true);
		const child = getCuratedMemory(db, "d");
		expect(child.ok && child.value.entry.tier).toBe("detail");
		expect(child.ok && child.value.edges).toEqual([
			expect.objectContaining({
				source_key: "s",
				target_key: "d",
				relation: "summarizes",
				direction: "in",
			}),
		]);

		expect(
			disconnectCuratedMemory(db, SITE, {
				source_key: "s",
				target_key: "d",
				relation: "summarizes",
			}).ok,
		).toBe(true);
		const released = getCuratedMemory(db, "d");
		expect(released.ok && released.value.entry.tier).toBe("default");
		expect(released.ok && released.value.edges).toEqual([]);

		const none = disconnectCuratedMemory(db, SITE, { source_key: "s", target_key: "d" });
		expect(!none.ok && none.error.status).toBe(404);
	});

	it("forgets one entry (cascading edges, releasing detail children) and prunes a prefix", () => {
		store(db, "s", "summary", "summary");
		store(db, "d", "detail");
		connectCuratedMemory(db, SITE, { source_key: "s", target_key: "d", relation: "summarizes" });

		const forgot = forgetCuratedMemory(db, SITE, "s");
		expect(forgot.ok && forgot.value).toEqual({ deleted: 1, edges_removed: 1, keys: ["s"] });
		const d = getCuratedMemory(db, "d");
		expect(d.ok && d.value.entry.tier).toBe("default");
		const gone = getCuratedMemory(db, "s");
		expect(!gone.ok && gone.error.status).toBe(404);
		// Soft delete: the row survives as a tombstone.
		expect(db.query("SELECT deleted FROM semantic_memory WHERE key = 's'").get()).toEqual({
			deleted: 1,
		});

		store(db, "tmp:1", "a");
		store(db, "tmp:2", "b");
		store(db, "keep", "c");
		const pruned = forgetCuratedMemoryByPrefix(db, SITE, "tmp:");
		expect(pruned.ok && pruned.value.deleted).toBe(2);
		const left = listCuratedMemory(db, {});
		expect(left.ok && left.value.entries.map((e) => e.key).sort()).toEqual(["d", "keep"]);

		const empty = forgetCuratedMemoryByPrefix(db, SITE, "");
		expect(!empty.ok && empty.error.status).toBe(400);
	});

	it("reports pinned budget excluding system keys", () => {
		store(db, "_heartbeat_instructions", "hb", "pinned");
		store(db, "rule", "r", "pinned");
		const meta = getMemoryCurationMeta(db, undefined, { pinnedCountCap: 5, pinnedSizeCap: 100 });
		expect(meta.ok && meta.value.pinned).toEqual({ count: 1, count_cap: 5, size_cap: 100 });
		expect(meta.ok && meta.value.relations).toContain("summarizes");
	});
});
