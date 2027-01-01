import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	acknowledgeDurableWorkTransfer,
	applySchema,
	beginDurableWorkTransfer,
	drainExternalWakeErasures,
	insertRow,
	queueExternalWake,
	readExternalWakeSend,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applySnapshotRows, replayEvents } from "../reducers.js";

// Step 4 (R-ET113): an erasure that arrives by replay or snapshot is recorded by the
// triggers in the apply's transaction, and the drain removes the queued external wake.

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";

function host(siteId: string): Database {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.391', 'x', 0, 1)",
	);
	insertRow(
		db,
		"threads",
		{
			id: "t-1",
			user_id: "u1",
			interface: "web",
			host_origin: "A",
			color: 0,
			created_at: T0,
			last_message_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		siteId,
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
		siteId,
	);
	return db;
}

function queue(db: Database): void {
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
					repeated: { known: true, keys: [] },
					context: { history_sources: [] },
				}),
				idempotency_key: "notify:wake-1",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
}

const redactedImage = (db: Database) => ({
	...(db.query("SELECT * FROM messages WHERE id = 'm-1'").get() as Record<string, unknown>),
	content: "[redacted]",
	modified_at: T1,
});

describe("external wake erasure arriving by sync", () => {
	it("a replayed redaction from another host removes the queued copy here", () => {
		const other = host("B");
		const here = host("A");
		queue(here);
		const event: ChangeLogEntry = {
			hlc: "2026-01-02T00:00:00.000Z_0000_B",
			table_name: "messages",
			row_id: "m-1",
			site_id: "B",
			timestamp: T1,
			row_data: JSON.stringify(redactedImage(other)),
		} as ChangeLogEntry;
		replayEvents(here, [event]);
		expect(here.query("SELECT kind, source_id FROM external_wake_erasures").all()).toEqual([
			{ kind: "message", source_id: "m-1" },
		]);
		expect(drainExternalWakeErasures(here, "A")).toBe(1);
		expect(readExternalWakeSend(here, "wake-1")?.state).toBe("erased");
	});

	it("a snapshot or row-pull image that is redacted records the erasure", () => {
		const here = host("A");
		queue(here);
		applySnapshotRows(here, "messages", [redactedImage(here)]);
		expect(drainExternalWakeErasures(here, "A")).toBe(1);
	});

	// Hub decision: the next hop already acknowledged, so the durable_work row is gone.
	function acknowledged(db: Database): void {
		queue(db);
		const token = beginDurableWorkTransfer(db, "wake-1");
		expect(acknowledgeDurableWorkTransfer(db, "wake-1", token ?? "")).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
	}

	it("an acknowledged wake is settled erased by a replayed redaction, with one alert", () => {
		const other = host("B");
		const here = host("A");
		acknowledged(here);
		replayEvents(here, [
			{
				hlc: "2026-01-02T00:00:00.000Z_0000_B",
				table_name: "messages",
				row_id: "m-1",
				site_id: "B",
				timestamp: T1,
				row_data: JSON.stringify(redactedImage(other)),
			} as ChangeLogEntry,
		]);
		drainExternalWakeErasures(here, "A");
		drainExternalWakeErasures(here, "A");
		expect(readExternalWakeSend(here, "wake-1")?.state).toBe("erased");
		expect(here.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get()).toEqual({
			n: 1,
		});
	});

	it("an acknowledged wake is settled erased by a redacted snapshot image", () => {
		const here = host("A");
		acknowledged(here);
		applySnapshotRows(here, "messages", [redactedImage(here)]);
		drainExternalWakeErasures(here, "A");
		expect(readExternalWakeSend(here, "wake-1")?.state).toBe("erased");
	});
});
