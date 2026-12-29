/**
 * #1044: deleting a webhook, RSS feed or check cancels its event task the way
 * every other cancel does (#1032): the claim is cleared, a run on this host is
 * stopped at once, and a later write from the running host is overturned.
 * #1048: a connector binding delete does the same and keeps its task deleted.
 * #1049: the binding delete and the cancel commit together or not at all.
 */

import type { Database } from "bun:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { reassertCancels, registerTaskRunAborter } from "@bound/agent/src/task-cancel";
import { applySchema, insertRow, updateRow } from "@bound/core";
import { createChecksRoutes } from "../routes/checks";
import { createConnectorsRoutes } from "../routes/connectors";
import { createRssFeedsRoutes } from "../routes/rss";
import { createWebhooksRoutes } from "../routes/webhooks";

let db: Database;
let siteId: string;
let aborted: string[];
let unregister: () => void;

beforeEach(() => {
	db = new BunDatabase(":memory:");
	applySchema(db);
	siteId = `test-site-${randomUUID()}`;
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
	aborted = [];
	unregister = registerTaskRunAborter(siteId, (taskId) => {
		aborted.push(taskId);
		return true;
	});
});

afterEach(() => {
	unregister();
	db.close();
});

interface App {
	fetch(request: Request): Response | Promise<Response>;
}

const bindings: Array<[string, () => App, Record<string, unknown>, string]> = [
	["webhook", () => createWebhooksRoutes(db), { name: "hook" }, "webhooks"],
	[
		"RSS feed",
		() => createRssFeedsRoutes(db),
		{ name: "feed", url: "https://example.com/f.xml" },
		"rss_feeds",
	],
	["check", () => createChecksRoutes(db), { name: "probe", command: "true" }, "checks"],
];

function markRunning(taskId: string): void {
	const now = new Date().toISOString();
	db.run(
		"UPDATE tasks SET status = 'running', claimed_by = ?, claimed_at = ?, heartbeat_at = ?, lease_id = 'lease-1' WHERE id = ?",
		[siteId, now, now, taskId],
	);
}

function isDeleted(table: string, id: string): number {
	return (db.query(`SELECT deleted FROM ${table} WHERE id = ?`).get(id) as { deleted: number })
		.deleted;
}

/** Any failure while the task is cancelled: every write to `tasks` aborts. */
function failTaskWrites(): void {
	db.run(
		"CREATE TRIGGER fail_task_writes BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END",
	);
}

function taskRow(id: string) {
	return db
		.query("SELECT status, lease_id, claimed_by, next_run_at FROM tasks WHERE id = ?")
		.get(id) as {
		status: string;
		lease_id: string | null;
		claimed_by: string | null;
		next_run_at: string | null;
	};
}

for (const [label, makeApp, body, table] of bindings) {
	describe(`deleting a ${label} while its task runs`, () => {
		async function createRunning(app: App): Promise<{ id: string; taskId: string }> {
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) }),
			);
			expect(created.status).toBe(201);
			const json = (await created.json()) as { id: string; task_id: string };
			markRunning(json.task_id);
			return { id: json.id, taskId: json.task_id };
		}

		it("keeps the binding and the run when the cancel fails, so a retry can delete it (#1049)", async () => {
			const app = makeApp();
			const { id, taskId } = await createRunning(app);
			failTaskWrites();
			const res = await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }));
			expect(res.status).toBe(500);
			expect(isDeleted(table, id)).toBe(0);
			expect(taskRow(taskId).status).toBe("running");
			expect(aborted).toEqual([]);

			db.run("DROP TRIGGER fail_task_writes");
			const retry = await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }));
			expect(retry.status).toBe(204);
			expect(isDeleted(table, id)).toBe(1);
			expect(taskRow(taskId).status).toBe("cancelled");
		});

		it("clears the claim and stops the run on this host", async () => {
			const app = makeApp();
			const { id, taskId } = await createRunning(app);
			const res = await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }));
			expect(res.status).toBe(204);

			expect(taskRow(taskId)).toEqual({
				status: "cancelled",
				lease_id: null,
				claimed_by: null,
				next_run_at: null,
			});
			expect(aborted).toEqual([taskId]);
		});

		it("restores the cancel when a later write from the running host overturns it", async () => {
			const app = makeApp();
			const { id, taskId } = await createRunning(app);
			await app.fetch(new Request(`http://localhost/${id}`, { method: "DELETE" }));

			// A refresh the running peer wrote before it saw the cancel wins LWW.
			updateRow(db, "tasks", taskId, { status: "running", lease_id: "lease-1" }, "site-peer", {
				modifiedAt: new Date(Date.now() + 60_000).toISOString(),
			});
			expect(taskRow(taskId).status).toBe("running");

			expect(reassertCancels(db, siteId)).toBe(1);
			expect(taskRow(taskId).status).toBe("cancelled");
			expect(taskRow(taskId).lease_id).toBeNull();
		});
	});
}

describe("deleting a connector binding while its task runs (#1048)", () => {
	function seedConnector(): { id: string; taskId: string } {
		const id = `handle-${randomUUID()}`;
		const taskId = `task-${id}`;
		const now = new Date().toISOString();
		insertRow(
			db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "pending",
				trigger_spec: `connector:event:${id}`,
				payload: null,
				created_at: now,
				created_by: "system",
				thread_id: null,
				origin_thread_id: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: null,
				last_run_at: null,
				run_count: 0,
				max_runs: null,
				requires: null,
				model_hint: null,
				no_history: 0,
				inject_mode: "results",
				depends_on: null,
				require_success: 0,
				alert_threshold: 5,
				consecutive_failures: 0,
				event_depth: 0,
				no_quiescence: 0,
				heartbeat_at: null,
				result: null,
				error: null,
				system_prompt_addition: null,
				modified_at: now,
				deleted: 0,
			} as never,
			siteId,
		);
		insertRow(
			db,
			"connector_handles",
			{
				id,
				server_name: "discord",
				event_name: "message.received",
				event_args: "{}",
				delivery_mode: "push",
				cursor: null,
				task_id: taskId,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			siteId,
		);
		markRunning(taskId);
		return { id, taskId };
	}

	function del(id: string) {
		return createConnectorsRoutes(db).request(`/bindings/${id}`, { method: "DELETE" });
	}

	it("stops the run on this host and leaves the task deleted", async () => {
		const { id, taskId } = seedConnector();
		expect((await del(id)).status).toBe(204);
		expect(taskRow(taskId)).toEqual({
			status: "cancelled",
			lease_id: null,
			claimed_by: null,
			next_run_at: null,
		});
		expect(isDeleted("tasks", taskId)).toBe(1);
		expect(isDeleted("connector_handles", id)).toBe(1);
		expect(aborted).toEqual([taskId]);
	});

	it("puts the task back to deleted when a later write from the running host revives it", async () => {
		const { id, taskId } = seedConnector();
		await del(id);

		// The running host wrote the whole row before it saw the delete; LWW keeps it.
		updateRow(
			db,
			"tasks",
			taskId,
			{ status: "running", lease_id: "lease-1", deleted: 0 },
			"site-peer",
			{ modifiedAt: new Date(Date.now() + 60_000).toISOString() },
		);
		expect(isDeleted("tasks", taskId)).toBe(0);

		expect(reassertCancels(db, siteId)).toBe(1);
		expect(isDeleted("tasks", taskId)).toBe(1);
		expect(taskRow(taskId).status).toBe("cancelled");
		expect(taskRow(taskId).lease_id).toBeNull();
		expect(reassertCancels(db, siteId)).toBe(0);
	});

	it("keeps the binding and the run when the cancel fails (#1049)", async () => {
		const { id, taskId } = seedConnector();
		failTaskWrites();
		expect((await del(id)).status).toBe(500);
		expect(isDeleted("connector_handles", id)).toBe(0);
		expect(taskRow(taskId).status).toBe("running");
		expect(aborted).toEqual([]);
	});
});
