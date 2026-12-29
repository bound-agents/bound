/**
 * #1044: deleting a webhook, RSS feed or check cancels its event task the way
 * every other cancel does (#1032): the claim is cleared, a run on this host is
 * stopped at once, and a later write from the running host is overturned.
 */

import type { Database } from "bun:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { reassertCancels, registerTaskRunAborter } from "@bound/agent/src/task-cancel";
import { applySchema, updateRow } from "@bound/core";
import { createChecksRoutes } from "../routes/checks";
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

const bindings: Array<[string, () => App, Record<string, unknown>]> = [
	["webhook", () => createWebhooksRoutes(db), { name: "hook" }],
	["RSS feed", () => createRssFeedsRoutes(db), { name: "feed", url: "https://example.com/f.xml" }],
	["check", () => createChecksRoutes(db), { name: "probe", command: "true" }],
];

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

for (const [label, makeApp, body] of bindings) {
	describe(`deleting a ${label} while its task runs`, () => {
		async function createRunning(app: App): Promise<{ id: string; taskId: string }> {
			const created = await app.fetch(
				new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) }),
			);
			expect(created.status).toBe(201);
			const json = (await created.json()) as { id: string; task_id: string };
			const now = new Date().toISOString();
			db.run(
				"UPDATE tasks SET status = 'running', claimed_by = ?, claimed_at = ?, heartbeat_at = ?, lease_id = 'lease-1' WHERE id = ?",
				[siteId, now, now, json.task_id],
			);
			return { id: json.id, taskId: json.task_id };
		}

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
