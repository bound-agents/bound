import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { Hono } from "hono";
import { createThreadsRoutes } from "../routes/threads";

describe("GET /api/threads/:id/children (#418)", () => {
	let db: Database;
	let app: Hono;

	const insertThread = (
		id: string,
		created: string,
		extra: { parent?: string; agent?: string; deleted?: number } = {},
	) =>
		db
			.prepare(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted, parent_thread_id, agent_id) VALUES (?, 'u', 'aux', 'h', 0, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				id,
				`title ${id}`,
				created,
				created,
				created,
				extra.deleted ?? 0,
				extra.parent ?? null,
				extra.agent ?? null,
			);

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		app = createThreadsRoutes(db, "test-operator");
		insertThread("parent", "2026-12-03T10:00:00.000Z");
		db.prepare(
			"INSERT INTO agents (id, name, persona, created_at, modified_at, deleted) VALUES ('ag', 'skeptic', 'p', 'x', 'x', 0)",
		).run();
		insertThread("kid-2", "2026-12-03T10:02:00.000Z", { parent: "parent", agent: "ag" });
		insertThread("kid-1", "2026-12-03T10:01:00.000Z", { parent: "parent" });
		insertThread("kid-gone", "2026-12-03T10:03:00.000Z", { parent: "parent", deleted: 1 });
	});

	it("lists live children oldest first with the aux identity name", async () => {
		const res = await app.fetch(new Request("http://localhost/parent/children"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { children: Array<Record<string, unknown>> };
		expect(body.children.map((c) => [c.id, c.agent_name])).toEqual([
			["kid-1", null],
			["kid-2", "skeptic"],
		]);
		expect(body.children[1]).toEqual({
			id: "kid-2",
			title: "title kid-2",
			agent_id: "ag",
			agent_name: "skeptic",
			created_at: "2026-12-03T10:02:00.000Z",
			last_message_at: "2026-12-03T10:02:00.000Z",
		});
	});

	it("returns 404 for an unknown thread", async () => {
		const res = await app.fetch(new Request("http://localhost/nope/children"));
		expect(res.status).toBe(404);
	});
});
