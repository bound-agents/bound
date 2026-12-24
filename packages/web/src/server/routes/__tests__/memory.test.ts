import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import { createMemoryRoutes } from "../memory";

// createMemoryRoutes serves the memory-graph view: non-deleted semantic_memory
// rows as nodes (joined to their source thread's title/color) and non-deleted
// memory_edges as edges. These tests seed both tables and assert the mapped
// response shape, the soft-delete filtering, the thread-title join, and the
// 500 fallback.

const SITE = "test-site";

function seedMemory(
	db: Database,
	row: { key: string; value: string; tier?: string; source?: string | null; deleted?: number },
): void {
	const now = "2026-07-04T00:00:00.000Z";
	insertRow(
		db,
		"semantic_memory",
		{
			id: `mem-${row.key}`,
			key: row.key,
			value: row.value,
			source: row.source ?? null,
			tier: row.tier ?? "default",
			created_at: now,
			modified_at: now,
			last_accessed_at: null,
			agent_id: null,
			deleted: row.deleted ?? 0,
		},
		SITE,
	);
}

function seedThread(db: Database, id: string, title: string, color: number): void {
	const now = "2026-07-04T00:00:00.000Z";
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "system",
			interface: "web",
			host_origin: SITE,
			color,
			title,
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			model_hint: null,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

function seedEdge(
	db: Database,
	row: { source: string; target: string; relation: string; deleted?: number },
): void {
	const now = "2026-07-04T00:00:00.000Z";
	insertRow(
		db,
		"memory_edges",
		{
			id: `edge-${row.source}-${row.target}`,
			source_key: row.source,
			target_key: row.target,
			relation: row.relation,
			weight: 1.0,
			context: null,
			agent_id: null,
			created_at: now,
			modified_at: now,
			deleted: row.deleted ?? 0,
		},
		SITE,
	);
}

describe("memory routes — GET /graph", () => {
	let db: Database;
	let app: ReturnType<typeof createMemoryRoutes>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		app = createMemoryRoutes(db);
	});

	afterEach(() => {
		db.close();
	});

	it("returns an empty graph when there are no memories", async () => {
		const res = await app.request("/graph");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ nodes: [], edges: [], totalNodes: 0, totalEdges: 0 });
	});

	it("maps non-deleted memories to nodes and edges", async () => {
		seedMemory(db, { key: "alpha", value: "first", tier: "pinned" });
		seedMemory(db, { key: "beta", value: "second", tier: "summary" });
		seedEdge(db, { source: "alpha", target: "beta", relation: "related_to" });

		const res = await app.request("/graph");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			nodes: Array<{ key: string; value: string; tier: string }>;
			edges: Array<{ sourceKey: string; targetKey: string; relation: string }>;
		};
		expect(body.nodes.map((n) => n.key).sort()).toEqual(["alpha", "beta"]);
		const alpha = body.nodes.find((n) => n.key === "alpha");
		expect(alpha).toMatchObject({ value: "first", tier: "pinned" });
		expect(body.edges).toEqual([
			expect.objectContaining({
				sourceKey: "alpha",
				targetKey: "beta",
				relation: "related_to",
			}),
		]);
	});

	it("excludes soft-deleted memories and edges", async () => {
		seedMemory(db, { key: "live", value: "keep" });
		seedMemory(db, { key: "gone", value: "drop", deleted: 1 });
		seedEdge(db, { source: "live", target: "gone", relation: "related_to", deleted: 1 });

		const body = (await (await app.request("/graph")).json()) as {
			nodes: Array<{ key: string }>;
			edges: unknown[];
		};
		expect(body.nodes.map((n) => n.key)).toEqual(["live"]);
		expect(body.edges).toEqual([]);
	});

	it("joins a memory's source thread title and color (as lineIndex)", async () => {
		seedThread(db, "thread-x", "Investigation X", 4);
		seedMemory(db, { key: "sourced", value: "v", source: "thread-x" });

		const body = (await (await app.request("/graph")).json()) as {
			nodes: Array<{
				key: string;
				source: string | null;
				sourceThreadTitle: string | null;
				lineIndex: number | null;
			}>;
		};
		const node = body.nodes.find((n) => n.key === "sourced");
		expect(node?.source).toBe("thread-x");
		expect(node?.sourceThreadTitle).toBe("Investigation X");
		expect(node?.lineIndex).toBe(4);
	});

	it("leaves source metadata null when the source thread is deleted", async () => {
		// A thread referenced as a source but soft-deleted: the LEFT JOIN drops it.
		seedThread(db, "thread-dead", "Dead Thread", 2);
		db.query("UPDATE threads SET deleted = 1 WHERE id = ?").run("thread-dead");
		seedMemory(db, { key: "orphan", value: "v", source: "thread-dead" });

		const body = (await (await app.request("/graph")).json()) as {
			nodes: Array<{ key: string; sourceThreadTitle: string | null }>;
		};
		const node = body.nodes.find((n) => n.key === "orphan");
		expect(node?.sourceThreadTitle).toBeNull();
	});

	it("returns 500 when the query throws", async () => {
		db.close();
		const res = await app.request("/graph");
		expect(res.status).toBe(500);
		expect((await res.json()).error).toBe("Failed to get memory graph");
	});
});

describe("memory routes — operator curation (#469)", () => {
	let db: Database;
	let app: ReturnType<typeof createMemoryRoutes>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		app = createMemoryRoutes(db, {
			siteId: SITE,
			memoryLimits: () => ({ pinnedCountCap: 1, pinnedSizeCap: 50 }),
		});
	});

	afterEach(() => {
		db.close();
	});

	const put = (body: unknown) =>
		app.request("/entry", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	it("creates (201) then updates (200) an entry and reads it back with edges", async () => {
		const created = await put({ key: "ops:a", value: "hello", tier: "summary" });
		expect(created.status).toBe(201);
		expect((await created.json()).entry).toMatchObject({ key: "ops:a", tier: "summary" });

		const updated = await put({ key: "ops:a", value: "hello again" });
		expect(updated.status).toBe(200);

		seedMemory(db, { key: "ops:b", value: "other" });
		const edge = await app.request("/edges", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ source_key: "ops:a", target_key: "ops:b", relation: "informs" }),
		});
		expect(edge.status).toBe(201);

		const got = await app.request(`/entry?key=${encodeURIComponent("ops:a")}`);
		expect(got.status).toBe(200);
		const body = (await got.json()) as {
			entry: { value: string; source: string };
			edges: Array<{ target_key: string; direction: string }>;
		};
		expect(body.entry).toMatchObject({ value: "hello again", source: "operator" });
		expect(body.edges).toEqual([
			expect.objectContaining({ target_key: "ops:b", direction: "out" }),
		]);
	});

	it("lists with filters and paginates", async () => {
		seedMemory(db, { key: "x:1", value: "needle", tier: "pinned" });
		seedMemory(db, { key: "x:2", value: "hay" });
		seedMemory(db, { key: "y:1", value: "hay" });
		const byPrefix = (await (await app.request("/entries?prefix=x:")).json()) as {
			entries: Array<{ key: string }>;
			total: number;
		};
		expect(byPrefix.total).toBe(2);
		const bySearch = (await (await app.request("/entries?q=NEEDLE")).json()) as {
			entries: Array<{ key: string }>;
		};
		expect(bySearch.entries.map((e) => e.key)).toEqual(["x:1"]);
		const page = (await (await app.request("/entries?limit=1&offset=1")).json()) as {
			entries: unknown[];
			total: number;
			offset: number;
		};
		expect(page).toMatchObject({ total: 3, offset: 1 });
		expect(page.entries).toHaveLength(1);
		expect((await app.request("/entries?tier=bogus")).status).toBe(400);
		expect((await app.request("/entries?agent=ghost")).status).toBe(404);
	});

	it("enforces the configured pinned caps with 409", async () => {
		expect((await put({ key: "p1", value: "v", tier: "pinned" })).status).toBe(201);
		const second = await put({ key: "p2", value: "v", tier: "pinned" });
		expect(second.status).toBe(409);
		expect((await second.json()).error).toContain("count cap reached (1/1)");
		const meta = (await (await app.request("/meta")).json()) as {
			pinned: { count: number; count_cap: number; size_cap: number };
			relations: string[];
		};
		expect(meta.pinned).toEqual({ count: 1, count_cap: 1, size_cap: 50 });
		expect(meta.relations).toContain("related_to");
	});

	it("validates request bodies", async () => {
		expect((await put({ key: "k", tier: "bogus", value: "v" })).status).toBe(400);
		expect((await put({ key: "k", value: 3 })).status).toBe(400);
		expect((await put({ key: "missing", tier: "pinned" })).status).toBe(404);
		const bad = await app.request("/entry", { method: "PUT", body: "not json" });
		expect(bad.status).toBe(400);
		const badRel = await app.request("/edges", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ source_key: "a", target_key: "b", relation: "loves" }),
		});
		expect(badRel.status).toBe(400);
	});

	it("soft-deletes one entry and prunes a prefix through the outbox", async () => {
		seedMemory(db, { key: "t:1", value: "a" });
		seedMemory(db, { key: "t:2", value: "b" });
		seedMemory(db, { key: "keep", value: "c" });
		seedEdge(db, { source: "keep", target: "t:1", relation: "related_to" });

		const del = await app.request("/entry?key=keep", { method: "DELETE" });
		expect(del.status).toBe(200);
		expect(await del.json()).toEqual({ deleted: 1, edges_removed: 1, keys: ["keep"] });
		expect((await app.request("/entry?key=keep", { method: "DELETE" })).status).toBe(404);

		const prune = await app.request("/forget", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ prefix: "t:" }),
		});
		expect((await prune.json()).deleted).toBe(2);
		const rows = db.query("SELECT key, deleted FROM semantic_memory ORDER BY key").all();
		expect(rows).toEqual([
			{ key: "keep", deleted: 1 },
			{ key: "t:1", deleted: 1 },
			{ key: "t:2", deleted: 1 },
		]);
		const logged = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'semantic_memory'")
			.get() as { n: number };
		expect(logged.n).toBeGreaterThanOrEqual(6);
	});

	it("disconnects an edge", async () => {
		seedMemory(db, { key: "a", value: "a" });
		seedMemory(db, { key: "b", value: "b" });
		await app.request("/edges", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ source_key: "a", target_key: "b", relation: "cites" }),
		});
		const res = await app.request("/edges?source_key=a&target_key=b&relation=cites", {
			method: "DELETE",
		});
		expect(await res.json()).toEqual({ removed: 1 });
		const again = await app.request("/edges?source_key=a&target_key=b", { method: "DELETE" });
		expect(again.status).toBe(404);
	});
});
