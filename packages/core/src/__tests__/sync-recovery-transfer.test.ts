import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	clearSyncRecoveryTransfer,
	clearSyncRecoveryTransferOnReplay,
	listSyncRecoveryTransferLines,
	reconcileSyncRecoveryLocalState,
	recordSyncRecoveryTransfer,
	transferLabels,
} from "../repositories/sync-recovery-transfer";
import {
	clearSyncRecoveryPeer,
	clearSyncRecoverySourceSizeFailure,
	getSyncRecoveryAttemptRevision,
	listSyncRecoveryConflictLines,
	recordSyncRecoveryConflict,
	resetSyncRecoveryTimeout,
	setSyncRecoveryVerificationFailure,
} from "../repositories/sync-state";
import { applySchema } from "../schema";

const gap = { first_missed_hlc: "first", pruned_through_hlc: "last" };
function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

test("transfer status is local, bounded per peer, sanitized, and unchanged retries do not write", () => {
	using db = fixture();
	const outbox = db.query("SELECT * FROM change_log").all();
	recordSyncRecoveryTransfer(db, "hub", gap, "waiting");
	const changes = db.query("SELECT total_changes() AS n").get();
	for (let i = 0; i < 10; i++) recordSyncRecoveryTransfer(db, "hub", gap, "waiting");
	expect(db.query("SELECT total_changes() AS n").get()).toEqual(changes);
	recordSyncRecoveryTransfer(db, "hub", { ...gap, pruned_through_hlc: "new" }, "complete");
	expect(db.query("SELECT * FROM sync_recovery_transfer").all()).toEqual([
		{
			peer_site_id: "hub",
			first_missed_hlc: "first",
			pruned_through_hlc: "new",
			status: "complete",
		},
	]);
	expect(db.query("SELECT * FROM change_log").all()).toEqual(outbox);
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("not proof of convergence");
	clearSyncRecoveryTransfer(db, "hub");
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
});

test("startup interrupts active passes, preserves terminal reasons, and removes absent peers", () => {
	using db = fixture();
	recordSyncRecoveryTransfer(db, "active", gap, "waiting");
	recordSyncRecoveryTransfer(db, "done", gap, "complete");
	recordSyncRecoveryTransfer(db, "gone", gap, "apply-failed");
	db.run("INSERT INTO sync_recovery_timeout_epochs VALUES ('gone', 3), ('done', 2)");
	reconcileSyncRecoveryLocalState(db, new Set(["active", "done"]));
	expect(db.query("SELECT * FROM sync_recovery_timeout_epochs").all()).toEqual([
		{ peer_site_id: "done", epoch: 2 },
	]);
	expect([...listSyncRecoveryTransferLines(db).keys()]).toEqual(["active", "done"]);
	expect(listSyncRecoveryTransferLines(db).get("active")).toContain("interrupted");
	expect(listSyncRecoveryTransferLines(db).get("done")).toContain("complete");
});

test("startup turns only waiting and transferring into interrupted", () => {
	using db = fixture();
	const statuses = Object.keys(transferLabels) as (keyof typeof transferLabels)[];
	for (const status of statuses) recordSyncRecoveryTransfer(db, status, gap, status);
	reconcileSyncRecoveryLocalState(db, new Set(statuses));
	const saved = db
		.query<{ peer_site_id: string; status: string }, []>(
			"SELECT peer_site_id, status FROM sync_recovery_transfer",
		)
		.all();
	expect(Object.fromEntries(saved.map((row) => [row.peer_site_id, row.status]))).toEqual(
		Object.fromEntries(
			statuses.map((status) => [
				status,
				status === "waiting" || status === "transferring" ? "interrupted" : status,
			]),
		),
	);
});

test("obligations live on the hub, not alongside the spoke's transfer observations", () => {
	using hub = fixture();
	using spoke = fixture();
	hub.run("INSERT INTO sync_recovery_obligations VALUES ('spoke', 'first', 'last')");
	recordSyncRecoveryTransfer(spoke, "hub", gap, "complete");
	hub.run("DELETE FROM sync_recovery_obligations WHERE peer_site_id = 'spoke'");
	expect(listSyncRecoveryTransferLines(spoke).get("hub")).toContain("complete");
});

test("an advertised gap clears only transfer observations for an obsolete gap", () => {
	using db = fixture();
	recordSyncRecoveryTransfer(db, "hub", gap, "complete");
	clearSyncRecoveryTransfer(db, "hub", gap);
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("complete");
	clearSyncRecoveryTransfer(db, "hub", { ...gap, pruned_through_hlc: "new" });
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
});

test("status reads tolerate an unmigrated database", () => {
	using db = new Database(":memory:");
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
});

test("a timeout reset preview cannot clear a removed and re-added identity's new timeout", () => {
	using db = fixture();
	setSyncRecoveryVerificationFailure(db, "peer", "deadline-exceeded");
	expect(() =>
		resetSyncRecoveryTimeout(db, "peer", () => {
			clearSyncRecoveryPeer(db, "peer");
			setSyncRecoveryVerificationFailure(db, "peer", "deadline-exceeded");
		}),
	).toThrow("changed");
	expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toEqual({
		reason: "deadline-exceeded",
	});
});

test("removal deletes epochs and the membership fence remains one row across many former peers", () => {
	using db = fixture();
	const initial = getSyncRecoveryAttemptRevision(db, "kept");
	db.run("INSERT INTO sync_recovery_timeout_epochs VALUES ('kept', 5)");
	for (let i = 0; i < 20; i++) {
		const peer = `gone-${i}`;
		db.run("INSERT INTO sync_recovery_timeout_epochs VALUES (?, 2)", [peer]);
		clearSyncRecoveryPeer(db, peer);
	}
	expect(db.query("SELECT * FROM sync_recovery_timeout_epochs").all()).toEqual([
		{ peer_site_id: "kept", epoch: 5 },
	]);
	expect(
		db
			.query("SELECT count(*) AS n FROM host_meta WHERE key = 'recovery_membership_revision'")
			.get(),
	).toEqual({ n: 1 });
	expect(getSyncRecoveryAttemptRevision(db, "kept")).not.toBe(initial);
});

for (const table of [
	"sync_recovery_verification_failures",
	"sync_recovery_retry",
	"sync_recovery_conflicts",
	"sync_recovery_conflict_overflow",
] as const) {
	test(`startup removes former peers known only through ${table}`, () => {
		using db = fixture();
		if (table === "sync_recovery_verification_failures") {
			setSyncRecoveryVerificationFailure(db, "gone", "deadline-exceeded");
		} else if (table === "sync_recovery_conflicts") {
			recordSyncRecoveryConflict(db, "gone", "users", null, "source-row-too-large");
			recordSyncRecoveryConflict(db, "kept", "users", null, "source-row-too-large");
		} else if (table === "sync_recovery_conflict_overflow") {
			db.run(
				"INSERT INTO sync_recovery_conflict_overflow VALUES ('gone', 'users', 'invalid-row-image', 'a', 'z', 0, 'first')",
			);
		} else {
			db.run(
				"INSERT INTO sync_recovery_retry VALUES ('gone', 'first', 'last', 'cancelled', 1, 100, NULL)",
			);
		}
		expect(db.query("SELECT * FROM sync_recovery_timeout_epochs").all()).toEqual([]);
		reconcileSyncRecoveryLocalState(db, new Set(["kept"]));
		expect(db.query(`SELECT * FROM ${table} WHERE peer_site_id = 'gone'`).all()).toEqual([]);
		if (table === "sync_recovery_conflicts")
			expect([...listSyncRecoveryConflictLines(db).keys()]).toEqual(["kept"]);
	});
}

test("waiting is finite and proof-timeout names queue wait rather than hub availability", () => {
	expect(transferLabels.waiting).toContain("waiting eventually stops");
	expect(transferLabels.waiting).toContain("reconnect");
	expect(transferLabels["proof-timeout"]).toContain("queue wait");
	expect(transferLabels["proof-timeout"]).not.toContain("hub availability");
	expect(transferLabels.timeout).toContain("work budget");
});

test("restartable terminal labels name sync-reconnect, waiting does not require it yet", () => {
	using db = fixture();
	for (const status of [
		"timeout",
		"apply-failed",
		"read-failed",
		"invalid-sequence",
		"interrupted",
		"resident-row-too-large",
		"resident-read-budget",
	] as const) {
		recordSyncRecoveryTransfer(db, "hub", gap, status);
		expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("boundctl sync-reconnect");
	}
	recordSyncRecoveryTransfer(db, "hub", gap, "waiting");
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("retries automatically");
});

test("only replay beyond the exact observed gap clears the matching peer's hint", () => {
	using db = fixture();
	recordSyncRecoveryTransfer(db, "hub", gap, "complete");
	recordSyncRecoveryTransfer(db, "other", gap, "timeout");
	const outbox = db.query("SELECT * FROM change_log").all();
	clearSyncRecoveryTransferOnReplay(db, "hub", "first");
	clearSyncRecoveryTransferOnReplay(db, "hub", "last");
	expect(listSyncRecoveryTransferLines(db).size).toBe(2);
	clearSyncRecoveryTransferOnReplay(db, "hub", "new");
	expect([...listSyncRecoveryTransferLines(db).keys()]).toEqual(["other"]);
	expect(db.query("SELECT * FROM sync_state").all()).toEqual([]);
	expect(db.query("SELECT * FROM sync_recovery_obligations").all()).toEqual([]);
	expect(db.query("SELECT * FROM change_log").all()).toEqual(outbox);
});

test.each([false, true])(
	"diagnostic reason migration preserves records (resident reasons installed=%s)",
	(resident) => {
		using db = fixture();
		db.run(
			"INSERT INTO sync_recovery_conflicts VALUES ('hub', 'users', 'key', 'invalid-row-image', 'first'), ('hub', 'users', NULL, 'schema-mismatch', 'first')",
		);
		db.run(
			"INSERT INTO sync_recovery_conflict_overflow VALUES ('hub', 'users', 'invalid-row-image', 'a', 'z', 0, 'first')",
		);
		// Rebuild a legacy constraint around the retained records to exercise upgrade,
		// including the named unique index belonging to the old table.
		for (const table of ["sync_recovery_conflicts", "sync_recovery_conflict_overflow"]) {
			const { sql } = db
				.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_schema WHERE name = ?")
				.get(table)!;
			db.run(`ALTER TABLE ${table} RENAME TO ${table}_legacy`);
			const legacy = sql.replace(", 'source-row-too-large'", "");
			db.run(
				resident
					? legacy
					: legacy.replace(", 'resident-row-too-large', 'resident-read-budget'", ""),
			);
			db.run(`INSERT INTO ${table} SELECT * FROM ${table}_legacy`);
			db.run(`DROP TABLE ${table}_legacy`);
		}
		db.run(
			"CREATE UNIQUE INDEX idx_sync_recovery_conflicts_keyless ON sync_recovery_conflicts (peer_site_id, table_name, reason) WHERE row_key IS NULL",
		);
		db.run(
			"CREATE TRIGGER clear_recovery_transfer_on_gap_update AFTER UPDATE ON sync_recovery_obligations BEGIN DELETE FROM sync_recovery_transfer WHERE peer_site_id = OLD.peer_site_id; END",
		);
		db.run(
			"CREATE TRIGGER clear_recovery_transfer_on_gap_delete AFTER DELETE ON sync_recovery_obligations BEGIN DELETE FROM sync_recovery_transfer WHERE peer_site_id = OLD.peer_site_id; END",
		);
		const details = db.query("SELECT * FROM sync_recovery_conflicts").all();
		const overflow = db.query("SELECT * FROM sync_recovery_conflict_overflow").all();
		applySchema(db);
		applySchema(db);
		expect(db.query("SELECT * FROM sync_recovery_conflicts").all()).toEqual(details);
		expect(db.query("SELECT * FROM sync_recovery_conflict_overflow").all()).toEqual(overflow);
		recordSyncRecoveryConflict(db, "hub", "users", null, "source-row-too-large");
		applySchema(db);
		expect(listSyncRecoveryConflictLines(db).get("hub")?.join("\n")).toContain(
			"source-row-too-large",
		);
		db.run(
			"INSERT INTO sync_recovery_conflicts VALUES ('hub', 'users', 'resident', 'resident-row-too-large', 'first')",
		);
		db.run(
			"INSERT INTO sync_recovery_conflict_overflow VALUES ('hub', 'users', 'resident-read-budget', 'r', 's', 0, 'first')",
		);
		expect(() =>
			db.run(
				"INSERT INTO sync_recovery_conflicts VALUES ('hub', 'users', NULL, 'schema-mismatch', 'first')",
			),
		).toThrow();
		expect(
			db
				.query(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'clear_recovery_transfer_on_gap_%'",
				)
				.all(),
		).toEqual([]);
	},
);

test("startup retains transfer observations only for the configured hub", () => {
	using db = fixture();
	recordSyncRecoveryTransfer(db, "hub", gap, "waiting");
	recordSyncRecoveryTransfer(db, "other", gap, "complete");
	reconcileSyncRecoveryLocalState(db, new Set(["hub", "other"]), "hub");
	expect([...listSyncRecoveryTransferLines(db).keys()]).toEqual(["hub"]);
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("interrupted");
	reconcileSyncRecoveryLocalState(db, new Set(["hub", "other"]), null);
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
});

test("source size diagnostics deduplicate, overflow, and clear without touching other reasons or peers", () => {
	using db = fixture();
	const outbox = db.query("SELECT * FROM change_log").all();
	recordSyncRecoveryConflict(db, "spoke", "users", null, "source-row-too-large");
	const changes = db.query("SELECT total_changes() AS n").get();
	for (let i = 0; i < 10; i++)
		recordSyncRecoveryConflict(db, "spoke", "users", null, "source-row-too-large");
	expect(db.query("SELECT total_changes() AS n").get()).toEqual(changes);
	recordSyncRecoveryConflict(db, "spoke", "users", "kept", "invalid-row-image");
	recordSyncRecoveryConflict(db, "other", "users", null, "source-row-too-large");
	for (let i = 0; i < 64; i++)
		recordSyncRecoveryConflict(db, "full", "users", `key-${i}`, "invalid-row-image");
	recordSyncRecoveryConflict(db, "full", "users", null, "source-row-too-large");
	expect(listSyncRecoveryConflictLines(db).get("full")?.join("\n")).toContain(
		"additional conflict details omitted: source-row-too-large",
	);
	clearSyncRecoverySourceSizeFailure(db, "spoke", "users");
	clearSyncRecoverySourceSizeFailure(db, "full", "users");
	expect(listSyncRecoveryConflictLines(db).get("spoke")?.join("\n")).toContain("invalid-row-image");
	expect(listSyncRecoveryConflictLines(db).get("other")?.join("\n")).toContain(
		"source-row-too-large",
	);
	expect(db.query("SELECT * FROM sync_recovery_conflict_overflow").all()).toEqual([]);
	expect(db.query("SELECT * FROM change_log").all()).toEqual(outbox);
});

for (const upgraded of [false, true]) {
	test(`every transfer label persists (upgraded=${upgraded})`, () => {
		using db = fixture();
		if (upgraded) installLegacyTransfer(db);
		applySchema(db);
		applySchema(db);
		for (const status of Object.keys(transferLabels) as (keyof typeof transferLabels)[]) {
			recordSyncRecoveryTransfer(db, "hub", gap, status);
			expect(
				db.query("SELECT status FROM sync_recovery_transfer WHERE peer_site_id = 'hub'").get(),
			).toEqual({ status });
			expect(listSyncRecoveryTransferLines(db).get("hub")).toBe(
				`recovery transfer ${transferLabels[status]}`,
			);
		}
	});
}

function installLegacyTransfer(db: Database) {
	db.run("DROP TABLE sync_recovery_transfer");
	db.run(`CREATE TABLE sync_recovery_transfer (
		peer_site_id TEXT PRIMARY KEY, first_missed_hlc TEXT NOT NULL,
		pruned_through_hlc TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN (
		'waiting', 'transferring', 'complete', 'stale-gap', 'invalid-sequence',
		'not-admitted', 'row-too-large', 'invalid-row-image', 'schema-mismatch',
		'read-failed', 'apply-failed', 'resident-row-too-large', 'resident-read-budget',
		'timeout', 'send-refused', 'credentials-changed', 'disconnected', 'interrupted'
		))) STRICT`);
	recordSyncRecoveryTransfer(db, "kept", gap, "complete");
	db.run("CREATE INDEX transfer_status_fixture ON sync_recovery_transfer(status)");
}

test("transfer migration rolls back interrupted rebuild, retains rows and indexes, and retries", () => {
	using db = fixture();
	installLegacyTransfer(db);
	const rows = db.query("SELECT * FROM sync_recovery_transfer").all();
	const originalRun = db.run;
	db.run = ((sql: string, ...args: unknown[]) => {
		if (sql === "DROP TABLE sync_recovery_transfer_old") throw new Error("interrupted rebuild");
		return originalRun.call(db, sql, ...(args as never[]));
	}) as typeof db.run;
	try {
		expect(() => applySchema(db)).toThrow("interrupted rebuild");
	} finally {
		db.run = originalRun;
	}
	expect(db.query("SELECT * FROM sync_recovery_transfer").all()).toEqual(rows);
	expect(
		db.query("SELECT name FROM sqlite_schema WHERE name = 'sync_recovery_transfer_old'").get(),
	).toBeNull();
	applySchema(db);
	applySchema(db);
	expect(db.query("SELECT * FROM sync_recovery_transfer").all()).toEqual(rows);
	expect(
		db
			.query(
				"SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'transfer_status_fixture'",
			)
			.get(),
	).toEqual({ name: "transfer_status_fixture" });
	recordSyncRecoveryTransfer(db, "kept", gap, "accepted");
	expect(() =>
		db.run("INSERT INTO sync_recovery_transfer VALUES ('kept', 'a', 'z', 'waiting')"),
	).toThrow();
});
