import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { insertRow, softDelete, updateRow } from "../change-log";
import { eraseExternalWakes } from "../dispatch";
import {
	acknowledgeDurableWorkTransfer,
	beginDurableWorkTransfer,
	insertDurableWork,
} from "../durable-work";
import { drainExternalWakeErasures } from "../external-wake-erasures";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { getDurableWork } from "../repositories/durable-work";
import { applySchema } from "../schema";

// Step 4, hub decision (D7): the hub never replies for an erased wake, so the
// starting host settles its own record when the same erasure is applied here,
// including a wake the next hop already acknowledged (its durable_work row is gone).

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
	for (const id of ["m-1", "m-2"])
		insertRow(
			db,
			"messages",
			{
				id,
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
	for (const id of ["mem-1", "mem-2"])
		insertRow(
			db,
			"semantic_memory",
			{
				id,
				key: id,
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

/** Queue, send and have the next hop acknowledge: the row is gone, the entry `accepted`. */
function accepted(db: Database): void {
	expect(
		queueExternalWake(
			db,
			{
				id: "wake-1",
				target_site_id: "route",
				kind: "notify_wakeup",
				payload: JSON.stringify({
					thread_id: "t-1",
					route_id: "route:agy:m",
					triggers: [{ message_id: "m-1" }],
					trigger_count: 1,
					repeated: { known: true, keys: ["memory:mem-1", "thread:t-other"] },
					context: { history_sources: [{ id: "m-1", content_hash: "h" }] },
				}),
				idempotency_key: "notify:wake-1",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	const token = beginDurableWorkTransfer(db, "wake-1");
	expect(token).not.toBeNull();
	expect(acknowledgeDurableWorkTransfer(db, "wake-1", token ?? "")).toBe(true);
	expect(getDurableWork(db, "wake-1")).toBeNull();
	expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
}

const alerts = (db: Database) =>
	(
		db
			.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert' AND thread_id = 't-1'")
			.get() as { n: number }
	).n;
const keyRows = (db: Database) =>
	(db.query("SELECT COUNT(*) AS n FROM external_wake_send_keys").get() as { n: number }).n;

describe("an acknowledged external wake erased on the starting host", () => {
	it("stores the erasure keys (IDs only) with the record, in its transaction", () => {
		const db = setup();
		accepted(db);
		expect(
			db
				.query("SELECT kind, source_id FROM external_wake_send_keys ORDER BY kind, source_id")
				.all(),
		).toEqual([
			{ kind: "memory", source_id: "mem-1" },
			{ kind: "message", source_id: "m-1" },
			{ kind: "thread_deleted", source_id: "t-1" },
			{ kind: "thread_deleted", source_id: "t-other" },
			{ kind: "thread_text", source_id: "t-other" },
		]);
	});

	it.each([
		[
			"a redacted message",
			(db: Database) => updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A"),
		],
		["a forgotten memory", (db: Database) => softDelete(db, "semantic_memory", "mem-1", "A")],
		[
			"a cleared title it repeats",
			(db: Database) => updateRow(db, "threads", "t-other", { title: null }, "A"),
		],
		["a deleted thread it repeats", (db: Database) => softDelete(db, "threads", "t-other", "A")],
	])("%s settles it erased with one alert", (_name, erase) => {
		const db = setup();
		accepted(db);
		erase(db);
		drainExternalWakeErasures(db, "A");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
		expect(alerts(db)).toBe(1);
		// Draining again (or a later erasure of another key) adds nothing.
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		drainExternalWakeErasures(db, "A");
		drainExternalWakeErasures(db, "A");
		expect(alerts(db)).toBe(1);
	});

	it("an uncertain record settles erased too", () => {
		const db = setup();
		accepted(db);
		db.run("UPDATE external_wake_sends SET state = 'uncertain'");
		softDelete(db, "semantic_memory", "mem-1", "A");
		drainExternalWakeErasures(db, "A");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("deleting its own thread removes the record and its keys, with no alert", () => {
		const db = setup();
		accepted(db);
		softDelete(db, "threads", "t-1", "A");
		drainExternalWakeErasures(db, "A");
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
		expect(keyRows(db)).toBe(0);
		expect(alerts(db)).toBe(0);
	});

	it("an unrelated erasure changes nothing", () => {
		const db = setup();
		accepted(db);
		updateRow(db, "messages", "m-2", { content: "[redacted]" }, "A");
		softDelete(db, "semantic_memory", "mem-2", "A");
		updateRow(db, "messages", "m-1", { content: "edited" }, "A");
		expect(db.query("SELECT COUNT(*) AS n FROM external_wake_erasures").get()).toEqual({ n: 0 });
		drainExternalWakeErasures(db, "A");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
		expect(alerts(db)).toBe(0);
	});

	it("a settled record is left as it is", () => {
		const db = setup();
		accepted(db);
		db.run("UPDATE external_wake_sends SET state = 'result_received'");
		softDelete(db, "semantic_memory", "mem-1", "A");
		drainExternalWakeErasures(db, "A");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
		expect(alerts(db)).toBe(0);
	});

	it("the key rows go when their record goes", () => {
		const db = setup();
		accepted(db);
		db.run("DELETE FROM external_wake_sends WHERE wake_id = 'wake-1'");
		expect(keyRows(db)).toBe(0);
	});
});

describe("the hub's forwarded copy", () => {
	it("deleting a transferring copy writes no reply, and a late acknowledgement is harmless", () => {
		const db = setup();
		insertDurableWork(db, {
			id: "wake-1",
			target_site_id: "route",
			kind: "notify_wakeup",
			payload: JSON.stringify({
				thread_id: "t-1",
				route_id: "route:agy:m",
				triggers: [{ message_id: "m-1" }],
				trigger_count: 1,
				repeated: { known: true, keys: [] },
				context: { history_sources: [] },
			}),
			idempotency_key: "notify:wake-1",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
			source_site: "A",
		});
		const token = beginDurableWorkTransfer(db, "wake-1");
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("transferring");
		expect(eraseExternalWakes(db, { messageIds: ["m-1"] }, { siteId: "HUB" })).toBe(1);
		expect(db.query("SELECT COUNT(*) AS n FROM durable_work").get()).toEqual({ n: 0 });
		expect(acknowledgeDurableWorkTransfer(db, "wake-1", token ?? "")).toBe(false);
		expect(db.query("SELECT COUNT(*) AS n FROM durable_work").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM external_wake_sends").get()).toEqual({ n: 0 });
	});
});
