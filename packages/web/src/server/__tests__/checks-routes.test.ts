import type { Database } from "bun:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema } from "@bound/core";
import { createChecksRoutes, type RunCheck } from "../routes/checks";

let db: Database;

beforeEach(() => {
	db = new BunDatabase(":memory:");
	applySchema(db);
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run(
		"site_id",
		`test-site-${randomBytes(4).toString("hex")}`,
	);
});

function post(app: ReturnType<typeof createChecksRoutes>, body: Record<string, unknown>) {
	return app.fetch(
		new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) }),
	);
}

describe("checks routes", () => {
	it.each([
		["POST", "/"],
		["PATCH", "/check-id"],
		["POST", "/check-id/run"],
	])("%s %s rejects non-object JSON before performing the operation", async (method, path) => {
		let runs = 0;
		const app = createChecksRoutes(db, async () => {
			runs++;
			return {};
		});
		for (const body of ["{", "null", "42", "true", '"text"', "[]"]) {
			const res = await app.request(path, { method, body });
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: "Invalid JSON body" });
		}
		expect(runs).toBe(0);
	});
	it("POST creates the consist; GET lists and fetches it", async () => {
		const app = createChecksRoutes(db);
		const created = await post(app, {
			name: "health",
			command: "curl -fsS https://example.com/health",
			trigger_mode: "on_nonzero",
			interval_seconds: 120,
			prompt: "Diagnose the outage",
			no_history: true,
		});
		expect(created.status).toBe(201);
		const json = (await created.json()) as Record<string, unknown>;
		expect(json).toMatchObject({
			name: "health",
			trigger_mode: "on_nonzero",
			interval_seconds: 120,
			timeout_seconds: 60,
			prompt: "Diagnose the outage",
			no_history: true,
			last_run_at: null,
		});
		expect(json).not.toHaveProperty("last_output_hash");
		const task = db
			.prepare("SELECT trigger_spec FROM tasks WHERE id = ?")
			.get(json.task_id as string) as { trigger_spec: string };
		expect(task.trigger_spec).toBe("check:health");

		const list = (await (await app.fetch(new Request("http://localhost/"))).json()) as unknown[];
		expect(list.length).toBe(1);
		const one = await app.fetch(new Request(`http://localhost/${json.id}`));
		expect(one.status).toBe(200);
		expect((await app.fetch(new Request("http://localhost/missing"))).status).toBe(404);
	});

	it("POST returns 400 on validation failures and duplicates", async () => {
		const app = createChecksRoutes(db);
		for (const body of [
			{ name: "Bad!", command: "true" },
			{ name: "ok" },
			{ name: "ok", command: "true", interval_seconds: 5 },
			{ name: "ok", command: "true", trigger_mode: "sometimes" },
		]) {
			const res = await post(app, body);
			expect(res.status).toBe(400);
		}
		expect((await post(app, { name: "ok", command: "true" })).status).toBe(201);
		const dup = await post(app, { name: "ok", command: "true" });
		expect(dup.status).toBe(400);
		expect(((await dup.json()) as { error: string }).error).toContain("already exists");
	});

	it("PATCH updates fields and the linked task; 404/400 on bad input", async () => {
		const app = createChecksRoutes(db);
		const { id, task_id } = (await (
			await post(app, { name: "page", command: "cat a", trigger_mode: "on_change" })
		).json()) as { id: string; task_id: string };
		db.prepare("UPDATE checks SET last_output_hash = 'h' WHERE id = ?").run(id);

		const res = await app.fetch(
			new Request(`http://localhost/${id}`, {
				method: "PATCH",
				body: JSON.stringify({ command: "cat b", model_hint: "haiku", timeout_seconds: 30 }),
			}),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ command: "cat b", timeout_seconds: 30 });
		const row = db.prepare("SELECT last_output_hash FROM checks WHERE id = ?").get(id) as {
			last_output_hash: string | null;
		};
		expect(row.last_output_hash).toBeNull();
		const task = db.prepare("SELECT model_hint FROM tasks WHERE id = ?").get(task_id) as {
			model_hint: string;
		};
		expect(task.model_hint).toBe("haiku");

		const bad = await app.fetch(
			new Request(`http://localhost/${id}`, {
				method: "PATCH",
				body: JSON.stringify({ interval_seconds: 1 }),
			}),
		);
		expect(bad.status).toBe(400);
		const missing = await app.fetch(
			new Request("http://localhost/nope", { method: "PATCH", body: "{}" }),
		);
		expect(missing.status).toBe(404);
	});

	it("DELETE soft-deletes and cancels the task", async () => {
		const app = createChecksRoutes(db);
		const { id, task_id } = (await (await post(app, { name: "x", command: "true" })).json()) as {
			id: string;
			task_id: string;
		};
		expect(
			(await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }))).status,
		).toBe(204);
		const task = db.prepare("SELECT status FROM tasks WHERE id = ?").get(task_id) as {
			status: string;
		};
		expect(task.status).toBe("cancelled");
		expect(
			(await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }))).status,
		).toBe(404);
	});

	it("POST /:id/run dry-runs by default and forwards fire: true", async () => {
		const calls: Array<{ id: string; dryRun: boolean }> = [];
		const runCheck: RunCheck = async (id, options) => {
			calls.push({ id, ...options });
			return id === "missing" ? null : { check: "x", fired: false };
		};
		const app = createChecksRoutes(db, runCheck);
		const dry = await app.fetch(new Request("http://localhost/abc/run", { method: "POST" }));
		expect(dry.status).toBe(200);
		expect(await dry.json()).toEqual({ check: "x", fired: false });
		await app.fetch(
			new Request("http://localhost/abc/run", { method: "POST", body: '{"fire":true}' }),
		);
		expect(calls).toEqual([
			{ id: "abc", dryRun: true },
			{ id: "abc", dryRun: false },
		]);
		const bad = await app.fetch(
			new Request("http://localhost/abc/run", { method: "POST", body: '{"fire":"yes"}' }),
		);
		expect(bad.status).toBe(400);
		const missing = await app.fetch(
			new Request("http://localhost/missing/run", { method: "POST" }),
		);
		expect(missing.status).toBe(404);
	});

	it("POST /:id/run is 503 without a runner", async () => {
		const app = createChecksRoutes(db);
		const res = await app.fetch(new Request("http://localhost/abc/run", { method: "POST" }));
		expect(res.status).toBe(503);
	});

	it("surfaces 500 when the DB is unavailable", async () => {
		const app = createChecksRoutes(db);
		db.close();
		expect((await app.fetch(new Request("http://localhost/"))).status).toBe(500);
		expect((await post(app, { name: "ok", command: "true" })).status).toBe(500);
	});

	it("POST/PATCH carry workspace and paused (#491)", async () => {
		const app = createChecksRoutes(db);
		const res = await post(app, {
			name: "ws",
			command: "true",
			workspace: "bound@laptop",
			paused: true,
		});
		expect(res.status).toBe(201);
		const created = (await res.json()) as Record<string, unknown>;
		expect(created.workspace).toBe("bound@laptop");
		expect(created.paused).toBe(true);

		const patch = (body: Record<string, unknown>) =>
			app.fetch(
				new Request(`http://localhost/${created.id}`, {
					method: "PATCH",
					body: JSON.stringify(body),
				}),
			);
		const resumed = (await (await patch({ paused: false, workspace: null })).json()) as Record<
			string,
			unknown
		>;
		expect(resumed.paused).toBe(false);
		expect(resumed.workspace).toBeNull();
		expect((await patch({ workspace: "bad ref" })).status).toBe(400);
		expect((await patch({ paused: "no" })).status).toBe(400);
	});
});
