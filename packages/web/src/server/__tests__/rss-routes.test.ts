import type { Database } from "bun:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema } from "@bound/core";
import { createRssFeedsRoutes } from "../routes/rss";

let db: Database;
let siteId: string;

beforeEach(() => {
	db = new BunDatabase(":memory:");
	applySchema(db);
	siteId = `test-site-${randomBytes(4).toString("hex")}`;
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
});

function createBody(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		name: "test-feed",
		url: "https://example.com/feed.xml",
		...overrides,
	});
}

describe("rss-feeds routes", () => {
	describe("POST / creates feed, thread, and event task", () => {
		it("creates the three-row binding", async () => {
			const app = createRssFeedsRoutes(db);
			const response = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);

			expect(response.status).toBe(201);
			const json = (await response.json()) as Record<string, unknown>;
			expect(json.name).toBe("test-feed");
			expect(json.url).toBe("https://example.com/feed.xml");
			expect(json.poll_interval_seconds).toBe(900);
			// seen_guids is poller-internal and must not leak into the response.
			expect(json).not.toHaveProperty("seen_guids");

			const task = db
				.prepare("SELECT type, trigger_spec, thread_id FROM tasks WHERE id = ?")
				.get(json.task_id as string) as {
				type: string;
				trigger_spec: string;
				thread_id: string;
			};
			expect(task.type).toBe("event");
			expect(task.trigger_spec).toBe("rss:test-feed");
			expect(task.thread_id).toBe(json.thread_id);

			const thread = db
				.prepare("SELECT interface, title FROM threads WHERE id = ?")
				.get(json.thread_id as string) as { interface: string; title: string };
			expect(thread.interface).toBe("rss");
			expect(thread.title).toBe("RSS: test-feed");
		});

		it("rejects invalid names", async () => {
			const app = createRssFeedsRoutes(db);
			const response = await app.fetch(
				new Request("http://localhost/", {
					method: "POST",
					body: createBody({ name: "Bad Name!" }),
				}),
			);
			expect(response.status).toBe(400);
		});

		it("rejects non-http(s) URLs", async () => {
			const app = createRssFeedsRoutes(db);
			for (const url of ["file:///etc/passwd", "not a url", ""]) {
				const response = await app.fetch(
					new Request("http://localhost/", { method: "POST", body: createBody({ url }) }),
				);
				expect(response.status).toBe(400);
			}
		});

		it("rejects poll intervals under the floor", async () => {
			const app = createRssFeedsRoutes(db);
			const response = await app.fetch(
				new Request("http://localhost/", {
					method: "POST",
					body: createBody({ poll_interval_seconds: 5 }),
				}),
			);
			expect(response.status).toBe(400);
		});

		it("rejects duplicate names", async () => {
			const app = createRssFeedsRoutes(db);
			await app.fetch(new Request("http://localhost/", { method: "POST", body: createBody() }));
			const response = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			expect(response.status).toBe(400);
		});

		it("restores a soft-deleted feed in place (deterministic id)", async () => {
			const app = createRssFeedsRoutes(db);
			const first = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const firstJson = (await first.json()) as Record<string, unknown>;

			await app.fetch(new Request(`http://localhost/${firstJson.id}`, { method: "DELETE" }));

			const second = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			expect(second.status).toBe(201);
			const secondJson = (await second.json()) as Record<string, unknown>;
			expect(secondJson.id).toBe(firstJson.id);
		});
	});

	describe("GET / and GET /:id", () => {
		it("lists feeds with task-derived fields", async () => {
			const app = createRssFeedsRoutes(db);
			await app.fetch(
				new Request("http://localhost/", {
					method: "POST",
					body: createBody({ prompt: "Summarize new items", no_history: true }),
				}),
			);

			const response = await app.fetch(new Request("http://localhost/"));
			expect(response.status).toBe(200);
			const list = (await response.json()) as Array<Record<string, unknown>>;
			expect(list.length).toBe(1);
			expect(list[0].prompt).toBe("Summarize new items");
			expect(list[0].no_history).toBe(true);
			// Poll status (#1120): null until the poller runs, then surfaced as-is.
			expect(list[0].last_polled_at).toBeNull();
			expect(list[0].last_error).toBeNull();

			db.run("UPDATE rss_feeds SET last_polled_at = ?, last_error = ? WHERE id = ?", [
				"2026-03-01T00:00:00.000Z",
				"HTTP 500 Internal Server Error",
				list[0].id as string,
			]);
			const detail = (await (
				await app.fetch(new Request(`http://localhost/${list[0].id}`))
			).json()) as Record<string, unknown>;
			expect(detail.last_polled_at).toBe("2026-03-01T00:00:00.000Z");
			expect(detail.last_error).toBe("HTTP 500 Internal Server Error");
		});

		it("404s for a missing feed", async () => {
			const app = createRssFeedsRoutes(db);
			const response = await app.fetch(new Request("http://localhost/nonexistent-id"));
			expect(response.status).toBe(404);
		});
	});

	describe("PATCH /:id", () => {
		it("updates url and resets the dedup cursor", async () => {
			const app = createRssFeedsRoutes(db);
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const { id } = (await created.json()) as { id: string };

			// Simulate poller-advanced cursor.
			db.prepare("UPDATE rss_feeds SET seen_guids = ? WHERE id = ?").run('["a","b"]', id);

			const response = await app.fetch(
				new Request(`http://localhost/${id}`, {
					method: "PATCH",
					body: JSON.stringify({ url: "https://other.example.com/feed.xml" }),
				}),
			);
			expect(response.status).toBe(200);

			const row = db.prepare("SELECT url, seen_guids FROM rss_feeds WHERE id = ?").get(id) as {
				url: string;
				seen_guids: string | null;
			};
			expect(row.url).toBe("https://other.example.com/feed.xml");
			expect(row.seen_guids).toBeNull();
		});

		it("updates prompt/model_hint/no_history on the linked task", async () => {
			const app = createRssFeedsRoutes(db);
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const { id, task_id } = (await created.json()) as { id: string; task_id: string };

			const response = await app.fetch(
				new Request(`http://localhost/${id}`, {
					method: "PATCH",
					body: JSON.stringify({ prompt: "New prompt", model_hint: "haiku", no_history: true }),
				}),
			);
			expect(response.status).toBe(200);

			const task = db
				.prepare("SELECT system_prompt_addition, model_hint, no_history FROM tasks WHERE id = ?")
				.get(task_id) as {
				system_prompt_addition: string;
				model_hint: string;
				no_history: number;
			};
			expect(task.system_prompt_addition).toBe("New prompt");
			expect(task.model_hint).toBe("haiku");
			expect(task.no_history).toBe(1);
		});

		it("rejects an invalid poll interval", async () => {
			const app = createRssFeedsRoutes(db);
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const { id } = (await created.json()) as { id: string };

			const response = await app.fetch(
				new Request(`http://localhost/${id}`, {
					method: "PATCH",
					body: JSON.stringify({ poll_interval_seconds: 1 }),
				}),
			);
			expect(response.status).toBe(400);
		});
	});

	describe("DELETE /:id", () => {
		it("soft-deletes the feed and cancels the task", async () => {
			const app = createRssFeedsRoutes(db);
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const { id, task_id } = (await created.json()) as { id: string; task_id: string };

			const response = await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }));
			expect(response.status).toBe(204);

			const feed = db.prepare("SELECT deleted FROM rss_feeds WHERE id = ?").get(id) as {
				deleted: number;
			};
			expect(feed.deleted).toBe(1);

			const task = db.prepare("SELECT status FROM tasks WHERE id = ?").get(task_id) as {
				status: string;
			};
			expect(task.status).toBe("cancelled");
		});

		it("404s when deleting a feed that does not exist", async () => {
			const app = createRssFeedsRoutes(db);
			const response = await app.fetch(
				new Request("http://localhost/no-such-feed", { method: "DELETE" }),
			);
			expect(response.status).toBe(404);
		});
	});

	describe("POST / validation edge cases", () => {
		it("rejects a missing name with 400", async () => {
			const app = createRssFeedsRoutes(db);
			// Body omits `name` entirely, so the `!name` guard fires before the
			// regex check — a distinct branch from the "invalid name" case.
			const response = await app.fetch(
				new Request("http://localhost/", {
					method: "POST",
					body: JSON.stringify({ url: "https://example.com/feed.xml" }),
				}),
			);
			expect(response.status).toBe(400);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("name is required");
		});

		it("rejects a non-integer poll interval with 400", async () => {
			const app = createRssFeedsRoutes(db);
			// A number that fails the Number.isInteger half of validatePollInterval
			// (floor check is exercised elsewhere); reaches the create-side 400.
			const response = await app.fetch(
				new Request("http://localhost/", {
					method: "POST",
					body: createBody({ poll_interval_seconds: 90.5 }),
				}),
			);
			expect(response.status).toBe(400);
		});
	});

	describe("PATCH /:id validation edge cases", () => {
		it("404s when patching a feed that does not exist", async () => {
			const app = createRssFeedsRoutes(db);
			const response = await app.fetch(
				new Request("http://localhost/no-such-feed", {
					method: "PATCH",
					body: JSON.stringify({ description: "x" }),
				}),
			);
			expect(response.status).toBe(404);
		});

		it("rejects a non-boolean no_history with 400", async () => {
			const app = createRssFeedsRoutes(db);
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const { id } = (await created.json()) as { id: string };

			const response = await app.fetch(
				new Request(`http://localhost/${id}`, {
					method: "PATCH",
					body: JSON.stringify({ no_history: "yes" }),
				}),
			);
			expect(response.status).toBe(400);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("no_history must be a boolean");
		});

		it("rejects a non-http(s) url with 400", async () => {
			const app = createRssFeedsRoutes(db);
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			const { id } = (await created.json()) as { id: string };

			const response = await app.fetch(
				new Request(`http://localhost/${id}`, {
					method: "PATCH",
					body: JSON.stringify({ url: "file:///etc/passwd" }),
				}),
			);
			expect(response.status).toBe(400);
		});
	});

	describe("error handling — surfaces a 500 with details when a query fails", () => {
		it("GET / (list) returns 500 when the DB is unavailable", async () => {
			const app = createRssFeedsRoutes(db);
			db.close();
			const response = await app.fetch(new Request("http://localhost/"));
			expect(response.status).toBe(500);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("Failed to list RSS feeds");
		});

		it("GET /:id returns 500 when the DB is unavailable", async () => {
			const app = createRssFeedsRoutes(db);
			db.close();
			const response = await app.fetch(new Request("http://localhost/some-id"));
			expect(response.status).toBe(500);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("Failed to get RSS feed");
		});

		it("POST / returns 500 when a write fails mid-create", async () => {
			const app = createRssFeedsRoutes(db);
			db.close();
			const response = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: createBody() }),
			);
			expect(response.status).toBe(500);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("Failed to create RSS feed");
		});

		it("PATCH /:id returns 500 when a lookup fails", async () => {
			const app = createRssFeedsRoutes(db);
			db.close();
			const response = await app.fetch(
				new Request("http://localhost/some-id", {
					method: "PATCH",
					body: JSON.stringify({ description: "x" }),
				}),
			);
			expect(response.status).toBe(500);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("Failed to update RSS feed");
		});

		it("DELETE /:id returns 500 when a lookup fails", async () => {
			const app = createRssFeedsRoutes(db);
			db.close();
			const response = await app.fetch(
				new Request("http://localhost/some-id", { method: "DELETE" }),
			);
			expect(response.status).toBe(500);
			const json = (await response.json()) as { error: string };
			expect(json.error).toBe("Failed to delete RSS feed");
		});
	});
});
