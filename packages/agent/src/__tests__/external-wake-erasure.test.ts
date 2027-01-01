import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	acknowledgeDurableWorkTransfer,
	applySchema,
	beginDurableWorkTransfer,
	getDurableWork,
	insertDurableWork,
	insertRow,
	queueExternalWake,
	readExternalWakeSend,
	setDurableWorkEventBus,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { forgetCuratedMemory, forgetCuratedMemoryByPrefix } from "../memory-curation";
import { redactMessage, redactThread } from "../redaction";

// Step 4 (R-ET113, D7): erasing a source on the starting host removes a queued
// external wake that repeats it, by the wake's recorded keys.

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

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
				created_at: "2026-01-01T00:00:00.000Z",
				last_message_at: "2026-01-01T00:00:00.000Z",
				modified_at: "2026-01-01T00:00:00.000Z",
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
			created_at: "2026-01-01T00:00:00.000Z",
			modified_at: "2026-01-01T00:00:00.000Z",
			host_origin: "A",
			deleted: 0,
		} as never,
		"A",
	);
	return db;
}

function memory(db: Database, id: string, key: string): void {
	insertRow(
		db,
		"semantic_memory",
		{
			id,
			key,
			value: "secret",
			source: "t-other",
			created_at: "x",
			modified_at: "x",
			deleted: 0,
		} as never,
		"A",
	);
}

function queue(db: Database, keys: string[], triggers: string[] = []): void {
	const payload = JSON.stringify({
		thread_id: "t-1",
		route_id: "route:agy:m",
		triggers: triggers.map((message_id) => ({ message_id })),
		trigger_count: triggers.length,
		repeated: { known: true, keys },
		context: { history_sources: [] },
	});
	const queued = queueExternalWake(
		db,
		{
			id: "wake-1",
			target_site_id: "route",
			kind: "notify_wakeup",
			payload,
			idempotency_key: "notify:wake-1",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		},
		{ thread_id: "t-1", turn_kind: "message", owner_id: null },
		{ hubSiteId: null, minVersion: "0.0.391" },
	);
	expect(queued).toBe(true);
}

describe("external wake erasure on the starting host", () => {
	it("redacting another thread erases a wake that repeats its summary", () => {
		const db = setup();
		queue(db, ["thread:t-other"]);
		expect(redactThread(db, "t-other", "A").ok).toBe(true);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("redacting a memory erases a wake that repeats it", () => {
		const db = setup();
		insertRow(
			db,
			"semantic_memory",
			{
				id: "mem-1",
				key: "k",
				value: "secret",
				source: "t-other",
				created_at: "x",
				modified_at: "x",
				deleted: 0,
			} as never,
			"A",
		);
		queue(db, ["memory:mem-1"]);
		expect(redactThread(db, "t-other", "A").ok).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("leaves a wake that repeats neither", () => {
		const db = setup();
		queue(db, ["memory:unrelated"]);
		expect(redactThread(db, "t-other", "A").ok).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("queued");
	});
});

/** The next hop acknowledged: the durable_work row is gone, only the record is left. */
function accepted(db: Database): void {
	const token = beginDurableWorkTransfer(db, "wake-1");
	expect(acknowledgeDurableWorkTransfer(db, "wake-1", token ?? "")).toBe(true);
	expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
}

const records = (db: Database) =>
	(db.query("SELECT COUNT(*) AS n FROM external_wake_erasures").get() as { n: number }).n;

describe("local erasures drain the erasure records after commit", () => {
	it("redactMessage settles an acknowledged wake that names the message", () => {
		const db = setup();
		queue(db, [], ["m-1"]);
		accepted(db);
		expect(redactMessage(db, "m-1", "A").ok).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
		expect(records(db)).toBe(0);
	});

	it("redactThread settles an acknowledged wake that repeats the thread's summary", () => {
		const db = setup();
		queue(db, ["thread:t-other"]);
		accepted(db);
		expect(redactThread(db, "t-other", "A").ok).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("web memory forget settles an acknowledged wake that repeats the memory", () => {
		const db = setup();
		memory(db, "mem-1", "k");
		queue(db, ["memory:mem-1"]);
		accepted(db);
		expect(forgetCuratedMemory(db, "A", "k").ok).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("web memory forget by prefix removes a queued wake that repeats a memory", () => {
		const db = setup();
		memory(db, "mem-2", "tmp:a");
		queue(db, ["memory:mem-2"]);
		expect(forgetCuratedMemoryByPrefix(db, "A", "tmp:").ok).toBe(true);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("a failing drain does not fail the redaction; the record waits for the next drain", () => {
		const db = setup();
		queue(db, [], ["m-1"]);
		accepted(db);
		db.run(
			"CREATE TRIGGER boom BEFORE DELETE ON external_wake_erasures BEGIN SELECT RAISE(ABORT, 'boom'); END",
		);
		expect(redactMessage(db, "m-1", "A").ok).toBe(true);
		expect(
			(db.query("SELECT content FROM messages WHERE id = 'm-1'").get() as { content: string })
				.content,
		).toBe("[redacted]");
		expect(records(db)).toBe(1);
		db.run("DROP TRIGGER boom");
		expect(redactMessage(db, "m-1", "A").ok).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
	});

	it("a route-host refusal written by a redaction is announced once, after the commit", () => {
		const db = setup();
		expect(
			insertDurableWork(db, {
				id: "wake-in",
				target_site_id: "A",
				kind: "notify_wakeup",
				payload: JSON.stringify({
					thread_id: "t-1",
					route_id: "route:agy:m",
					triggers: [{ message_id: "m-1" }],
					trigger_count: 1,
					repeated: { known: true, keys: [] },
					context: { history_sources: [] },
				}),
				idempotency_key: "notify:wake-in",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				source_site: "S",
			}),
		).toBe(true);
		const seen: Array<{ id: string; inTransaction: boolean }> = [];
		const bus = new TypedEventEmitter();
		bus.on("durable_work:written", (row) =>
			seen.push({ id: row.id, inTransaction: db.inTransaction }),
		);
		setDurableWorkEventBus(bus);
		try {
			expect(redactMessage(db, "m-1", "A").ok).toBe(true);
		} finally {
			setDurableWorkEventBus(null);
		}
		const reply = db
			.query("SELECT id, target_site_id FROM durable_work WHERE kind = 'error'")
			.get() as { id: string; target_site_id: string };
		expect(reply.target_site_id).toBe("S");
		expect(seen).toEqual([{ id: reply.id, inTransaction: false }]);
	});

	it("a refusal from a rolled-back outer transaction is never announced", () => {
		const db = setup();
		insertRow(
			db,
			"messages",
			{
				id: "m-2",
				thread_id: "t-1",
				role: "user",
				content: "other",
				created_at: "2026-01-01T00:00:00.000Z",
				modified_at: "2026-01-01T00:00:00.000Z",
				host_origin: "A",
				deleted: 0,
			} as never,
			"A",
		);
		expect(
			insertDurableWork(db, {
				id: "wake-in",
				target_site_id: "A",
				kind: "notify_wakeup",
				payload: JSON.stringify({
					thread_id: "t-1",
					route_id: "route:agy:m",
					triggers: [{ message_id: "m-1" }],
					trigger_count: 1,
					repeated: { known: true, keys: [] },
					context: { history_sources: [] },
				}),
				idempotency_key: "notify:wake-in",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				source_site: "S",
			}),
		).toBe(true);
		const seen: string[] = [];
		const bus = new TypedEventEmitter();
		bus.on("durable_work:written", (row) => seen.push(row.id));
		setDurableWorkEventBus(bus);
		try {
			expect(() =>
				db.transaction(() => {
					expect(redactMessage(db, "m-1", "A").ok).toBe(true);
					throw new Error("outer failed");
				})(),
			).toThrow("outer failed");
			expect(redactMessage(db, "m-2", "A").ok).toBe(true);
			const other = setup();
			expect(redactMessage(other, "m-1", "A").ok).toBe(true);
		} finally {
			setDurableWorkEventBus(null);
		}
		expect(db.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'error'").get()).toEqual({
			n: 0,
		});
		expect(seen).toEqual([]);
	});
});
