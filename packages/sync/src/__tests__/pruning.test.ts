import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyDurableWorkSchema, insertDurableWork } from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import { determinePruningMode, pruneChangeLog, startPruningLoop } from "../pruning.js";
import { addRecoveryFixtureSchema } from "./recovery-fixture.js";

describe("pruning", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		db.run("PRAGMA journal_mode = WAL");

		db.run(`
			CREATE TABLE change_log (
				hlc TEXT PRIMARY KEY,
				table_name TEXT NOT NULL,
				row_id TEXT NOT NULL,
				site_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				row_data TEXT NOT NULL
			)
		`);

		db.run(`
			CREATE TABLE sync_state (
				peer_site_id TEXT PRIMARY KEY,
				last_received TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sent TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_confirmed TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sync_at TEXT,
				sync_errors INTEGER NOT NULL DEFAULT 0
			)
		`);
		addRecoveryFixtureSchema(db);

		applyDurableWorkSchema(db);
		// The consumed-row prune keeps intake a held event task's run consumed (#943).
		db.run(`CREATE TABLE tasks (
			id TEXT PRIMARY KEY, thread_id TEXT, claimed_by TEXT, claimed_at TEXT, status TEXT NOT NULL,
			deleted INTEGER NOT NULL DEFAULT 0
		)`);
		db.exec(`
			CREATE TABLE relay_cycles (
				id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT NOT NULL, peer_site_id TEXT NOT NULL,
				kind TEXT NOT NULL, delivery_method TEXT NOT NULL, latency_ms INTEGER,
				expired INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
			) STRICT;

		`);
	});

	afterEach(() => {
		db.close();
	});

	describe("determinePruningMode", () => {
		it("returns single-host when sync_state is empty", () => {
			const mode = determinePruningMode(db);
			expect(mode).toBe("single-host");
		});

		it("returns multi-host when sync_state has entries", () => {
			db.query("INSERT INTO sync_state (peer_site_id, last_received) VALUES (?, ?)").run(
				"peer-1",
				"2026-04-01T00:00:00.000Z_0005_testsite",
			);

			const mode = determinePruningMode(db);
			expect(mode).toBe("multi-host");
		});
	});

	describe("pruneChangeLog", () => {
		it("retains all events in single-host mode for future sync enablement", () => {
			// Insert test events
			for (let i = 1; i <= 10; i++) {
				const counter = i.toString(16).padStart(4, "0");
				const hlc = `2026-03-22T10:00:00.000Z_${counter}_site-a`;
				db.query(
					"INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(hlc, "semantic_memory", `row-${i}`, "site-a", "2026-03-22T10:00:00Z", "{}");
			}

			const result = pruneChangeLog(db, "single-host");
			expect(result.deleted).toBe(0);

			// Verify all events are retained
			const count = db.query("SELECT COUNT(*) as count FROM change_log").get() as {
				count: number;
			};
			expect(count.count).toBe(10);
		});

		it("deletes confirmed events in multi-host mode", () => {
			// Insert test events
			for (let i = 1; i <= 10; i++) {
				const counter = i.toString(16).padStart(4, "0");
				const hlc = `2026-03-22T10:00:00.000Z_${counter}_site-a`;
				db.query(
					"INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(hlc, "semantic_memory", `row-${i}`, "site-a", "2026-03-22T10:00:00Z", "{}");
			}

			// Set up peer acknowledgements through HLC 5
			db.query("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES (?, ?)").run(
				"peer-1",
				"2026-03-22T10:00:00.000Z_0005_site-a",
			);
			db.query("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES (?, ?)").run(
				"peer-2",
				"2026-03-22T10:00:00.000Z_000a_site-a",
			);

			// Min confirmed HLC is 0005 (minimum of 0005 and 000a)
			const result = pruneChangeLog(db, "multi-host");

			// Should delete events 1-5
			expect(result.deleted).toBe(5);

			// Verify events 1-5 are deleted and 6-10 remain
			const remaining = db.query("SELECT COUNT(*) as count FROM change_log").get() as {
				count: number;
			};
			expect(remaining.count).toBe(5);

			const remainingHlcs = db.query("SELECT hlc FROM change_log ORDER BY hlc").all() as Array<{
				hlc: string;
			}>;
			expect(remainingHlcs.map((r) => r.hlc)).toEqual([
				"2026-03-22T10:00:00.000Z_0006_site-a",
				"2026-03-22T10:00:00.000Z_0007_site-a",
				"2026-03-22T10:00:00.000Z_0008_site-a",
				"2026-03-22T10:00:00.000Z_0009_site-a",
				"2026-03-22T10:00:00.000Z_000a_site-a",
			]);
		});

		it("retains a local entry when the peer has sent newer changes but never acknowledged it", () => {
			const ownHlc = "2026-03-22T10:00:00.000Z_0001_site-a";
			const inboundHlc = "2026-03-22T10:00:00.000Z_0002_site-b";
			db.run("INSERT INTO change_log VALUES (?, ?, ?, ?, ?, ?)", [
				ownHlc,
				"semantic_memory",
				"row-1",
				"site-a",
				"2026-03-22T10:00:00Z",
				"{}",
			]);
			db.run("INSERT INTO sync_state (peer_site_id, last_received) VALUES (?, ?)", [
				"site-b",
				inboundHlc,
			]);
			expect(pruneChangeLog(db, "multi-host")).toEqual({ deleted: 0 });
			expect(db.query("SELECT hlc FROM change_log").values()).toEqual([[ownHlc]]);
		});

		it("returns 0 deleted when no events to prune in multi-host", () => {
			// Set up peer cursors at HLC_ZERO
			db.query("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES (?, ?)").run(
				"peer-1",
				HLC_ZERO,
			);

			const result = pruneChangeLog(db, "multi-host");
			expect(result.deleted).toBe(0);
		});

		it("preserves new events after pruning", () => {
			// Insert initial events
			for (let i = 1; i <= 5; i++) {
				const counter = i.toString(16).padStart(4, "0");
				const hlc = `2026-03-22T10:00:00.000Z_${counter}_site-a`;
				db.query(
					"INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(hlc, "semantic_memory", `row-${i}`, "site-a", "2026-03-22T10:00:00Z", "{}");
			}

			// Set up peer confirming through HLC 3
			db.query("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES (?, ?)").run(
				"peer-1",
				"2026-03-22T10:00:00.000Z_0003_site-a",
			);

			pruneChangeLog(db, "multi-host");

			// Add new events after pruning
			for (let i = 6; i <= 8; i++) {
				const counter = i.toString(16).padStart(4, "0");
				const hlc = `2026-03-22T11:00:00.000Z_${counter}_site-a`;
				db.query(
					"INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, ?, ?, ?)",
				).run(hlc, "semantic_memory", `row-${i}`, "site-a", "2026-03-22T11:00:00Z", "{}");
			}

			// Verify we have the expected events
			const hlcs = db.query("SELECT hlc FROM change_log ORDER BY hlc").all() as Array<{
				hlc: string;
			}>;
			expect(hlcs.length).toBeGreaterThanOrEqual(5);

			// Events 4, 5 should remain from original set, plus new events 6, 7, 8
			const allHlcs = hlcs.map((h) => h.hlc);
			expect(allHlcs).toContain("2026-03-22T10:00:00.000Z_0004_site-a");
			expect(allHlcs).toContain("2026-03-22T10:00:00.000Z_0005_site-a");
			expect(allHlcs).toContain("2026-03-22T11:00:00.000Z_0006_site-a");
			expect(allHlcs).toContain("2026-03-22T11:00:00.000Z_0007_site-a");
			expect(allHlcs).toContain("2026-03-22T11:00:00.000Z_0008_site-a");
		});

		it("deletes at most 1,000 confirmed entries per call", () => {
			db.run(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n < 2601)
				INSERT INTO change_log SELECT printf('2026-03-22T10:00:00.000Z_%04x_site-a', n),
				'semantic_memory', 'row', 'site-a', '2026-03-22T10:00:00Z', '{}' FROM seq`);
			db.run("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES (?, ?)", [
				"peer-1",
				"2026-03-22T10:00:00.000Z_ffff_site-a",
			]);
			expect(pruneChangeLog(db, "multi-host")).toEqual({ deleted: 1000 });
			expect(pruneChangeLog(db, "multi-host")).toEqual({ deleted: 1000 });
			expect(pruneChangeLog(db, "multi-host")).toEqual({ deleted: 601 });
		});

		it("keeps an offline legacy peer's unacknowledged writes past the single-host bound", () => {
			db.run(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n < 100003)
				INSERT INTO change_log SELECT printf('2026-03-22T10:00:00.000Z_%08x_hub', n),
				'semantic_memory', 'row', 'hub', '2026-03-22T10:00:00Z', '{}' FROM seq`);
			const first = "2026-03-22T10:00:00.000Z_00000001_hub";
			db.run("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES (?, ?)", [
				"offline-legacy-spoke",
				first,
			]);

			expect(pruneChangeLog(db, determinePruningMode(db))).toEqual({ deleted: 1 });
			expect(pruneChangeLog(db, determinePruningMode(db))).toEqual({ deleted: 0 });
			expect(db.query("SELECT COUNT(*) FROM change_log").values()).toEqual([[100002]]);
		});
	});

	describe("startPruningLoop dead-letter retention sweep", () => {
		function seedDeadLetter(id: string, expiresAt: string): void {
			insertDurableWork(db, {
				id,
				target_site_id: "local",
				kind: "dispatch_message",
				payload: JSON.stringify({ id }),
				idempotency_key: `dl-${id}`,
				expires_at: expiresAt,
			});
			db.run(
				"UPDATE durable_work SET claim_state = 'dead_letter', dead_lettered_at = ? WHERE id = ?",
				[new Date().toISOString(), id],
			);
		}

		it("deletes dead-letter rows past their retention deadline and leaves live rows alone", async () => {
			const past = new Date(Date.now() - 60_000).toISOString();
			const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

			seedDeadLetter("dl-expired-1", past);
			seedDeadLetter("dl-expired-2", past);
			seedDeadLetter("dl-live", future);
			insertDurableWork(db, {
				id: "pending-null-ttl",
				target_site_id: "local",
				kind: "dispatch_message",
				payload: JSON.stringify({ id: "pending-null-ttl" }),
				idempotency_key: "pending-null-ttl",
				expires_at: null,
			});

			const handle = startPruningLoop(db, 20);
			try {
				await new Promise((resolve) => setTimeout(resolve, 80));
			} finally {
				handle.stop();
			}

			const survivors = (
				db.query("SELECT id FROM durable_work ORDER BY id").all() as Array<{ id: string }>
			).map((r) => r.id);
			expect(survivors).toEqual(["dl-live", "pending-null-ttl"]);
		});

		it("sheds consumed rows the pre-#453 expiry sweep mis-filed as dead letters", async () => {
			const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
			seedDeadLetter("dl-misfiled", future);
			seedDeadLetter("dl-genuine", future);
			db.run(
				"UPDATE durable_work SET consumed_at = ?, last_error = 'expired' WHERE id = 'dl-misfiled'",
				[new Date().toISOString()],
			);
			db.run("UPDATE durable_work SET last_error = 'expired' WHERE id = 'dl-genuine'");

			const handle = startPruningLoop(db, 20);
			try {
				await new Promise((resolve) => setTimeout(resolve, 80));
			} finally {
				handle.stop();
			}

			const survivors = (
				db.query("SELECT id FROM durable_work ORDER BY id").all() as Array<{ id: string }>
			).map((r) => r.id);
			expect(survivors).toEqual(["dl-genuine"]);
		});
	});
});
