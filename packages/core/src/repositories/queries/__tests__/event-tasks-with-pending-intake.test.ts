import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { insertDurableWork } from "../../../durable-work";
import { applySchema } from "../../../schema";
import { listEventTaskIdsWithPendingIntake } from "../event-tasks-with-pending-intake";

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

function seed(id: string, over: { type?: string; status?: string; deleted?: number } = {}): void {
	const now = "2026-01-01T00:00:00.000Z";
	db.run(
		"INSERT INTO tasks (id, type, status, trigger_spec, thread_id, created_at, modified_at, deleted) VALUES (?, ?, ?, 'e', ?, ?, ?, ?)",
		[id, over.type ?? "event", over.status ?? "pending", `t-${id}`, now, now, over.deleted ?? 0],
	);
}

function intake(task: string, receivedAt: string, kind = "webhook_intake"): void {
	insertDurableWork(db, {
		id: crypto.randomUUID(),
		target_site_id: "here",
		kind,
		payload: "{}",
		idempotency_key: crypto.randomUUID(),
		ref_id: `t-${task}`,
		received_at: receivedAt,
	});
}

it("lists live event tasks with pending intake once each, oldest intake first", () => {
	for (const id of ["late", "early", "empty", "other-kind", "consumed"]) seed(id);
	seed("cancelled", { status: "cancelled" });
	seed("deleted", { deleted: 1 });
	seed("cron", { type: "cron" });
	intake("late", "2026-01-03T00:00:00.000Z");
	intake("early", "2026-01-02T00:00:00.000Z");
	intake("early", "2026-01-04T00:00:00.000Z", "rss_intake");
	intake("other-kind", "2026-01-01T00:00:00.000Z", "task_fire");
	intake("consumed", "2026-01-01T00:00:00.000Z");
	db.run("UPDATE durable_work SET claim_state = 'consumed' WHERE ref_id = 't-consumed'");
	for (const id of ["cancelled", "deleted", "cron"]) intake(id, "2026-01-01T00:00:00.000Z");

	expect(listEventTaskIdsWithPendingIntake(db)).toEqual(["early", "late"]);
});
