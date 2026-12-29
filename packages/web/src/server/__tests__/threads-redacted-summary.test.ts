/** #914: thread routes must not return a summary that covers a message redacted since. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema, createDatabase, readRedactionMark } from "@bound/core";
import { createThreadsRoutes } from "../routes/threads";

const USER_ID = "operator";
const THROUGH = "2026-01-05T00:00:00.000Z";

describe("thread routes and a summary that predates a redaction (#914)", () => {
	let db: Database;
	let app: ReturnType<typeof createThreadsRoutes>;

	const seedThread = (id: string, coverage: string | null) =>
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_coverage, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'h', 0, 'A title', 'recap of the secret', ?, ?, ?, ?, ?, 0)",
			[id, USER_ID, THROUGH, coverage, THROUGH, THROUGH, THROUGH],
		);
	const seedMessage = (id: string, threadId: string, content: string) =>
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', ?, ?, ?, 'h', 0)",
			[id, threadId, content, THROUGH, THROUGH],
		);
	const redact = (id: string) =>
		db.run("UPDATE messages SET content = '[redacted]' WHERE id = ?", [id]);
	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		db.run("INSERT INTO host_meta (key, value) VALUES (?, ?)", ["site_id", randomUUID()]);
		app = createThreadsRoutes(db, USER_ID);
		// "stale" was summarized before its message was redacted; "valid" after.
		seedMessage("m-stale", "stale", "the secret");
		seedThread("stale", null);
		redact("m-stale");
		seedMessage("m-valid", "valid", "[redacted]");
		seedThread(
			"valid",
			JSON.stringify({
				throughCreatedAt: THROUGH,
				redactions: readRedactionMark(db, "valid", THROUGH),
			}),
		);
	});

	afterEach(() => db.close());

	it("lists the stale summary as null and keeps the valid one", async () => {
		const response = await app.request("http://localhost/");
		expect(response.status).toBe(200);
		const threads = (await response.json()) as Array<Record<string, unknown>>;
		const byId = new Map(threads.map((thread) => [thread.id, thread]));
		expect(byId.get("stale")).toMatchObject({
			summary: null,
			summary_through: null,
			title: "A title",
		});
		expect(byId.get("valid")).toMatchObject({ summary: "recap of the secret" });
	});

	it("returns the stale summary as null from GET /:id, and the valid one", async () => {
		const stale = await (await app.request("http://localhost/stale")).json();
		expect(stale).toMatchObject({ id: "stale", summary: null, summary_through: null });
		const valid = await (await app.request("http://localhost/valid")).json();
		expect(valid).toMatchObject({ summary: "recap of the secret", summary_through: THROUGH });
	});

	it("returns the stale summary as null after PATCH /:id renames the thread", async () => {
		const rename = (id: string) =>
			app.request(`http://localhost/${id}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "Typed title" }),
			});
		const stale = await (await rename("stale")).json();
		expect(stale).toMatchObject({ title: "Typed title", summary: null });
		const valid = await (await rename("valid")).json();
		expect(valid).toMatchObject({ title: "Typed title", summary: "recap of the secret" });
	});
});
