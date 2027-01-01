import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { insertRow, softDelete, updateRow } from "../change-log";
import { drainExternalWakeErasures } from "../external-wake-erasures";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { getDurableWork } from "../repositories/durable-work";
import { applySchema } from "../schema";

// Step 4 (R-ET113): triggers record erasures from any writer; the drain acts on them.

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

const T0 = "2026-01-01T00:00:00.000Z";

function setup(): Database {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.391', 'x', 0, 1)",
	);
	for (const id of ["t-1", "t-other"])
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "u1",
				interface: "web",
				host_origin: "A",
				color: 0,
				title: "a title",
				summary: "a summary",
				created_at: T0,
				last_message_at: T0,
				modified_at: T0,
				deleted: 0,
			} as never,
			"A",
		);
	insertRow(
		db,
		"messages",
		{
			id: "m-1",
			thread_id: "t-1",
			role: "user",
			content: "secret",
			created_at: T0,
			modified_at: T0,
			host_origin: "A",
			deleted: 0,
		} as never,
		"A",
	);
	insertRow(
		db,
		"semantic_memory",
		{
			id: "mem-1",
			key: "k",
			value: "secret",
			source: "t-other",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		"A",
	);
	return db;
}

function queue(db: Database, payload: Record<string, unknown>): void {
	const queued = queueExternalWake(
		db,
		{
			id: "wake-1",
			target_site_id: "route",
			kind: "notify_wakeup",
			payload: JSON.stringify({
				thread_id: "t-1",
				route_id: "route:agy:m",
				triggers: [],
				trigger_count: 0,
				repeated: { known: true, keys: [] },
				context: { history_sources: [] },
				...payload,
			}),
			idempotency_key: "notify:wake-1",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		},
		{ thread_id: "t-1", turn_kind: "message", owner_id: null },
		{ hubSiteId: null, minVersion: "0.0.391" },
	);
	expect(queued).toBe(true);
}

const records = (db: Database) =>
	db.query("SELECT kind, source_id FROM external_wake_erasures ORDER BY kind").all();

describe("external wake erasure records", () => {
	it("records nothing while no external wake is queued", () => {
		const db = setup();
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		softDelete(db, "threads", "t-other", "A");
		expect(records(db)).toEqual([]);
	});

	it("a plain memory forget erases a wake that repeats the memory", () => {
		const db = setup();
		queue(db, { repeated: { known: true, keys: ["memory:mem-1"] } });
		softDelete(db, "semantic_memory", "mem-1", "A");
		expect(records(db)).toEqual([{ kind: "memory", source_id: "mem-1" }]);
		expect(drainExternalWakeErasures(db, "A")).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
		expect(records(db)).toEqual([]);
	});

	it("a thread soft deletion erases a wake for that thread", () => {
		const db = setup();
		queue(db, {});
		softDelete(db, "threads", "t-1", "A");
		expect(drainExternalWakeErasures(db, "A")).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
	});

	it("a cleared title erases a wake that repeats the thread's text", () => {
		const db = setup();
		queue(db, { repeated: { known: true, keys: ["thread:t-other"] } });
		updateRow(db, "threads", "t-other", { title: null }, "A");
		expect(drainExternalWakeErasures(db, "A")).toBe(1);
	});

	it("a redacted message erases a wake naming it in its history", () => {
		const db = setup();
		queue(db, { context: { history_sources: [{ id: "m-1", content_hash: "h" }] } });
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		expect(drainExternalWakeErasures(db, "A")).toBe(1);
	});

	it("an ordinary edit or a regenerated summary is not an erasure", () => {
		const db = setup();
		queue(db, { repeated: { known: true, keys: ["thread:t-1", "memory:mem-1"] } });
		updateRow(db, "messages", "m-1", { content: "edited" }, "A");
		updateRow(db, "threads", "t-1", { summary: "a newer summary", title: "new" }, "A");
		updateRow(db, "semantic_memory", "mem-1", { value: "updated" }, "A");
		expect(records(db)).toEqual([]);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("queued");
	});

	it("a hard delete (reseed) records nothing", () => {
		const db = setup();
		queue(db, {});
		db.run("DELETE FROM messages");
		db.run("DELETE FROM semantic_memory");
		db.run("DELETE FROM threads");
		expect(records(db)).toEqual([]);
	});

	it("a record written in a rolled-back transaction is gone with it", () => {
		const db = setup();
		queue(db, {});
		expect(() =>
			db.transaction(() => {
				softDelete(db, "threads", "t-1", "A");
				throw new Error("abort");
			})(),
		).toThrow("abort");
		expect(records(db)).toEqual([]);
	});

	it("draining twice erases once", () => {
		const db = setup();
		queue(db, {});
		softDelete(db, "threads", "t-1", "A");
		expect(drainExternalWakeErasures(db, "A")).toBe(1);
		expect(drainExternalWakeErasures(db, "A")).toBe(0);
	});

	it("a record erased after its thread was deleted is removed, with no alert", () => {
		const db = setup();
		queue(db, {});
		softDelete(db, "threads", "t-1", "A");
		// The wake was still queued, so retention kept its record.
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("queued");
		expect(drainExternalWakeErasures(db, "A")).toBe(1);
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
		expect(db.query("SELECT COUNT(*) AS n FROM external_wake_send_keys").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get()).toEqual({
			n: 0,
		});
	});
});
