import { Database } from "bun:sqlite";
import { beforeEach, expect, spyOn, test } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, updateRow } from "@bound/core";
import { type ChangeLogEntry, HLC_ZERO } from "@bound/shared";
import { getPeerCursor } from "../peer-cursor.js";
import { mergeRecoveryPage } from "../recovery-merge.js";
import { readRecoveryState } from "../recovery-state.js";
import { applySnapshotRowsWithCounts, clearColumnCache, replayEvents } from "../reducers.js";
import { createWsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-01T00:00:01.000Z";

function schema(db: Database) {
	applySchema(db);
	applyMetricsSchema(db);
}

function file(id: string, path = `${id}.txt`, modified_at = OLD) {
	return {
		id,
		path,
		content: "fixture",
		is_binary: 0,
		size_bytes: 7,
		created_at: OLD,
		modified_at,
		deleted: 0,
		created_by: null,
		host_origin: "source",
	};
}

function putFixture(db: Database, row: ReturnType<typeof file>) {
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		Object.values(row),
	);
}

function seed(db: Database, ...ids: string[]) {
	for (const id of ids) insertRow(db, "files", file(id), "source");
}

function events(db: Database) {
	return db
		.query<ChangeLogEntry, []>("SELECT * FROM change_log WHERE table_name = 'files' ORDER BY hlc")
		.all();
}

beforeEach(clearColumnCache);

test("#933 real WS keeps the socket open, stores siblings and later writes, and holds the ACK until the conflict clears", async () => {
	const cluster = await createWsTestCluster({
		spokeCount: 1,
		basePort: 0,
		testRunId: `unique-${crypto.randomUUID()}`,
		inMemoryDb: true,
		initializeDb: schema,
	});
	const {
		hub,
		spokes: [spoke],
	} = cluster;
	const received = spyOn(hub.wsTransport, "handleChangelogPush");
	const confirmed = () => getPeerCursor(spoke.db, hub.siteId)?.last_confirmed ?? HLC_ZERO;
	const stored = (id: string) =>
		hub.db.query("SELECT path, content FROM files WHERE id = ?").get(id) as {
			path: string;
			content: string;
		} | null;
	try {
		// Raw fixtures avoid sharing fixture writes through the harness event bus.
		for (const id of ["a", "b", "c"]) {
			const row = file(id);
			putFixture(hub.db, row);
			insertRow(spoke.db, "files", row, spoke.siteId);
		}
		putFixture(hub.db, file("owner", "occupied.txt"));
		updateRow(spoke.db, "files", "a", { content: "before" }, spoke.siteId, { modifiedAt: NEW });
		updateRow(spoke.db, "files", "b", { path: "occupied.txt" }, spoke.siteId, { modifiedAt: NEW });
		updateRow(spoke.db, "files", "c", { content: "after" }, spoke.siteId, { modifiedAt: NEW });
		const [before, held] = events(spoke.db).slice(-3);
		spoke.wsTransport.drainChangelog(hub.siteId);
		await waitFor({
			description: "siblings stored and the prefix before the conflict acknowledged",
			observe: () => ({ c: stored("c")?.content, ack: confirmed() }),
			isReady: (state) => state.c === "after" && state.ack >= before.hlc,
			timeoutMs: 10_000,
		});
		expect(confirmed() < held.hlc).toBe(true);
		expect(stored("b")?.path).toBe("b.txt");

		insertRow(spoke.db, "files", file("later"), spoke.siteId);
		spoke.wsTransport.drainChangelog(hub.siteId);
		await waitFor({
			description: "later write stored behind the held change",
			observe: () => stored("later"),
			isReady: (row) => row !== null,
			timeoutMs: 10_000,
		});
		expect(hub.wsTransport.hasPeer(spoke.siteId)).toBe(true);

		// A new socket replays the suffix and still cannot acknowledge it.
		const pushes = received.mock.calls.length;
		spoke.wsClient.forceReconnect("#933 held across reconnect");
		await waitFor({
			description: "suffix replayed on a new socket",
			observe: () => received.mock.calls.length,
			isReady: (n) => n > pushes,
			timeoutMs: 10_000,
		});
		expect(confirmed() < held.hlc).toBe(true);
		expect((getPeerCursor(hub.db, spoke.siteId)?.last_received ?? HLC_ZERO) < held.hlc).toBe(true);

		// Only the local owner changes. The bounded retry resolves it on the open socket.
		hub.db.run("UPDATE files SET path = 'released.txt' WHERE id = 'owner'");
		const start = 1_000_000;
		const beforeRetry = received.mock.calls.length;
		spoke.wsTransport.retryUnacknowledgedChangelog(start);
		spoke.wsTransport.retryUnacknowledgedChangelog(start + 299_999);
		await Bun.sleep(0);
		expect(received.mock.calls.length).toBe(beforeRetry);
		spoke.wsTransport.retryUnacknowledgedChangelog(start + 300_000);
		await waitFor({
			description: "retry stored the held change and released the ACK",
			observe: () => ({ path: stored("b")?.path, ack: confirmed() }),
			isReady: (state) => state.path === "occupied.txt" && state.ack > held.hlc,
			timeoutMs: 10_000,
		});
		expect(hub.db.query("SELECT * FROM sync_replay_holes").all()).toEqual([]);
	} finally {
		received.mockRestore();
		await cluster.cleanup();
	}
}, 40_000);

test("#933 snapshot and row-pull reducer already isolates UNIQUE rows, including repeated delivery and resolution", () => {
	using db = new Database(":memory:");
	schema(db);
	seed(db, "a", "b", "c", "d");
	db.run("UPDATE files SET path = 'occupied.txt' WHERE id = 'a'");
	const rows = [
		file("a", "occupied.txt", NEW),
		file("b", "occupied.txt", NEW),
		file("c", "c-new.txt", NEW),
		file("d", "occupied.txt", NEW),
	];
	expect(applySnapshotRowsWithCounts(db, "files", rows)).toEqual({
		applied: 2,
		skipped: 0,
		failed: 2,
	});
	expect(applySnapshotRowsWithCounts(db, "files", rows)).toEqual({
		applied: 2,
		skipped: 0,
		failed: 2,
	});
	db.run("UPDATE files SET path = 'released.txt' WHERE id = 'a'");
	expect(applySnapshotRowsWithCounts(db, "files", [rows[1]])).toEqual({
		applied: 1,
		skipped: 0,
		failed: 0,
	});
	expect(db.query("SELECT path FROM files WHERE id = 'b'").get()).toEqual({ path: "occupied.txt" });
});

test("#933 recovery page fails atomically and records a contents-free uniqueness diagnostic", async () => {
	using source = new Database(":memory:");
	using receiver = new Database(":memory:");
	schema(source);
	schema(receiver);
	seed(source, "a", "b", "c");
	seed(receiver, "a", "b", "c");
	updateRow(source, "files", "a", { content: "before" }, "source", { modifiedAt: NEW });
	updateRow(source, "files", "b", { path: "occupied.txt" }, "source", { modifiedAt: NEW });
	updateRow(source, "files", "c", { content: "after" }, "source", { modifiedAt: NEW });
	insertRow(receiver, "files", file("owner", "occupied.txt"), "receiver");
	for await (const page of readRecoveryState(source)) {
		if (page.table !== "files") continue;
		for (let delivery = 0; delivery < 2; delivery++) {
			expect(() => mergeRecoveryPage(receiver, page, { role: "hub", siteId: "source" })).toThrow(
				"secondary-unique-conflict",
			);
			expect(receiver.query("SELECT content FROM files WHERE id = 'c'").get()).toEqual({
				content: "fixture",
			});
			expect(
				receiver.query("SELECT table_name, row_key, reason FROM sync_recovery_conflicts").all(),
			).toEqual([{ table_name: "files", row_key: "b", reason: "secondary-unique-conflict" }]);
		}
		receiver.run("UPDATE files SET path = 'released.txt' WHERE id = 'owner'");
		mergeRecoveryPage(receiver, page, { role: "hub", siteId: "source" });
		expect(receiver.query("SELECT content FROM files WHERE id = 'c'").get()).toEqual({
			content: "after",
		});
		expect(receiver.query("SELECT * FROM sync_recovery_conflicts").all()).toEqual([]);
	}
});

test("#933 without a sending peer there is no journal, so UNIQUE conflicts still fail the batch", () => {
	using source = new Database(":memory:");
	using receiver = new Database(":memory:");
	schema(source);
	schema(receiver);
	seed(source, "a", "b", "c", "d");
	seed(receiver, "a", "b", "c", "d");
	receiver.run("UPDATE files SET path = 'occupied.txt' WHERE id = 'a'");
	const batch = events(source).map((event, i) => ({
		...event,
		row_data: JSON.stringify(
			file(event.row_id, i === 1 || i === 3 ? "occupied.txt" : `${event.row_id}-new.txt`, NEW),
		),
	}));
	// Keep the local owner at its existing path so both b and d conflict.
	batch[0].row_data = JSON.stringify({ ...file("a", "occupied.txt", NEW), content: "before" });
	for (let delivery = 0; delivery < 2; delivery++) {
		expect(() => replayEvents(receiver, batch)).toThrow("UNIQUE constraint failed");
		expect(receiver.query("SELECT path FROM files WHERE id = 'c'").get()).toEqual({
			path: "c.txt",
		});
	}
	batch[0].row_data = JSON.stringify(file("a", "a-new.txt", NEW));
	batch[3].row_data = JSON.stringify(file("d", "d-new.txt", NEW));
	expect(replayEvents(receiver, batch)).toEqual({ applied: 4, skipped: 0 });
	expect(replayEvents(receiver, batch)).toEqual({ applied: 0, skipped: 4 });
});

test("#933 real WS row pull reports a rejected row without dropping its siblings", async () => {
	const cluster = await createWsTestCluster({
		spokeCount: 1,
		basePort: 0,
		testRunId: `unique-pull-${crypto.randomUUID()}`,
		inMemoryDb: true,
		initializeDb: schema,
	});
	const {
		hub,
		spokes: [spoke],
	} = cluster;
	try {
		for (const id of ["a", "b", "c"]) {
			putFixture(hub.db, file(id, id === "b" ? "occupied.txt" : `${id}-new.txt`, NEW));
			putFixture(spoke.db, file(id));
		}
		putFixture(spoke.db, file("owner", "occupied.txt"));
		const result = await spoke.wsTransport.requestRowPull([
			{ table: "files", pks: ["a", "b", "c"] },
		]);
		expect(result).toMatchObject({ applied: 2, failed: 1, skipped: 0 });
		expect(spoke.db.query("SELECT path FROM files WHERE id = 'c'").get()).toEqual({
			path: "c-new.txt",
		});
		spoke.db.run("UPDATE files SET path = 'released.txt' WHERE id = 'owner'");
		expect(await spoke.wsTransport.requestRowPull([{ table: "files", pks: ["b"] }])).toMatchObject({
			applied: 1,
			failed: 0,
		});
	} finally {
		await cluster.cleanup();
	}
}, 20_000);
