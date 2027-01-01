import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertRow, tombstoneRestoredRow, updateRow, writeRestoredRow } from "../change-log";
import { createDatabase } from "../database";
import { applySchema } from "../schema";
import { mergeTaskRows, TASK_RUN_COLUMNS, TASK_RUN_KEY_COLUMNS } from "../task-row-merge";

// #1112 slice 3: `boundctl restore` rewrites task rows without losing their ordering keys.

let db: Database;
const SITE = "site-a";
const T0 = "2027-01-01T00:00:00.000Z";
const LATER = "2027-01-02T00:00:00.000Z";

const row = (id = "t1") =>
	db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown>;

const lastLogged = (id = "t1") =>
	JSON.parse(
		(
			db
				.query("SELECT row_data FROM change_log WHERE row_id = ? ORDER BY hlc DESC LIMIT 1")
				.get(id) as { row_data: string }
		).row_data,
	) as Record<string, unknown>;

const firstLogged = (id = "t1") =>
	JSON.parse(
		(
			db
				.query("SELECT row_data FROM change_log WHERE row_id = ? ORDER BY hlc ASC LIMIT 1")
				.get(id) as { row_data: string }
		).row_data,
	) as Record<string, unknown>;

function insertTask(id = "t1"): void {
	insertRow(
		db,
		"tasks",
		{
			id,
			type: "cron",
			status: "pending",
			trigger_spec: "0 * * * *",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		SITE,
	);
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});

describe("restored task rows keep their ordering keys", () => {
	it("keeps a cancelled task's whole run group and restores only its settings", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { status: "cancelled" }, SITE);
		updateRow(db, "tasks", "t1", { model_hint: "x" }, SITE);
		const cancelled = row();
		expect(cancelled.run_epoch).toBe(1);

		const out = writeRestoredRow(db, "tasks", "t1", SITE, {
			...snapshot,
			model_hint: null,
			modified_at: LATER,
		});

		const restored = row();
		expect(out.keptRun).toBe(true);
		expect(restored.status).toBe("cancelled");
		expect(restored.model_hint).toBeNull();
		for (const c of [...TASK_RUN_COLUMNS, ...TASK_RUN_KEY_COLUMNS])
			expect(restored[c]).toEqual(cancelled[c]);
		expect(
			(restored.settings_modified_at as string) > (cancelled.settings_modified_at as string),
		).toBe(true);
		expect(lastLogged()).toEqual(restored);
	});

	it("keeps a deleted task's run group", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { deleted: 1 } as never, SITE);
		const deleted = row();
		const out = writeRestoredRow(db, "tasks", "t1", SITE, { ...snapshot, modified_at: LATER });
		expect(out.keptRun).toBe(true);
		for (const c of [...TASK_RUN_COLUMNS, ...TASK_RUN_KEY_COLUMNS])
			expect(row()[c]).toEqual(deleted[c]);
	});

	it("stays cancelled when the restore ties with a peer cancel on run_epoch", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { status: "cancelled" }, SITE);
		const peerCancel = { ...row(), run_gen_key: "peer" };

		writeRestoredRow(db, "tasks", "t1", SITE, { ...snapshot, modified_at: LATER });
		const restored = row();

		expect(restored.run_epoch).toBe(peerCancel.run_epoch);
		expect(restored.status).toBe("cancelled");
		expect(mergeTaskRows(restored, peerCancel).status).toBe("cancelled");
		expect(mergeTaskRows(peerCancel, restored).status).toBe("cancelled");
	});

	it("keeps the stored keys of a live task, and raises both stamps", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { model_hint: "x", run_count: 3 }, SITE);
		const stored = row();
		const out = writeRestoredRow(db, "tasks", "t1", SITE, {
			...snapshot,
			run_count: 0,
			modified_at: LATER,
		});
		const restored = row();
		expect(out.keptRun).toBe(false);
		expect(restored.run_count).toBe(0);
		expect(restored.run_epoch).toBe(stored.run_epoch);
		expect(restored.run_gen).toBe(stored.run_gen);
		expect(restored.run_gen_key).toBe(stored.run_gen_key);
		expect((restored.run_modified_at as string) > (stored.run_modified_at as string)).toBe(true);
		expect(lastLogged()).toEqual(restored);
	});

	it("raises run_gen with a fresh key when the restore moves the claim", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { status: "running", claimed_by: "host-b", lease_id: "L" }, SITE, {
			taskWrite: "claim",
		});
		const claimed = row();
		writeRestoredRow(db, "tasks", "t1", SITE, {
			...snapshot,
			status: "pending",
			claimed_by: null,
			lease_id: null,
			modified_at: LATER,
		});
		const restored = row();
		expect(restored.claimed_by).toBeNull();
		expect(restored.run_gen).toBe(Number(claimed.run_gen) + 1);
		expect(restored.run_gen_key).not.toBe(claimed.run_gen_key);
		expect(restored.run_epoch).toBe(claimed.run_epoch);
	});

	it("gives a restored missing row a fresh run_gen_key", () => {
		insertTask();
		const snapshot = { ...firstLogged(), id: "t9", modified_at: LATER };
		writeRestoredRow(db, "tasks", "t9", SITE, snapshot);
		const restored = row("t9");
		expect(restored.run_epoch).toBe(0);
		expect(restored.run_gen).toBe(0);
		expect(typeof restored.run_gen_key).toBe("string");
		expect(restored.run_gen_key).not.toBe("");
		expect(restored.run_gen_key).not.toBe(snapshot.run_gen_key);
	});

	it("raises the stamps even when the restore's modified_at is not later than them", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { model_hint: "x" }, SITE, { modifiedAt: LATER });
		updateRow(db, "tasks", "t1", { heartbeat_at: "h" }, SITE, { modifiedAt: LATER });
		const stored = row();
		writeRestoredRow(db, "tasks", "t1", SITE, { ...snapshot, modified_at: T0 });
		const restored = row();
		expect(
			(restored.settings_modified_at as string) > (stored.settings_modified_at as string),
		).toBe(true);
		expect((restored.run_modified_at as string) > (stored.run_modified_at as string)).toBe(true);
	});

	it("loses to a higher-epoch cancel from a peer", () => {
		insertTask();
		const snapshot = firstLogged();
		updateRow(db, "tasks", "t1", { status: "cancelled" }, SITE);
		const peerCancel = { ...row(), run_epoch: 2, run_gen: 2, run_gen_key: "peer" };

		writeRestoredRow(db, "tasks", "t1", SITE, { ...snapshot, modified_at: LATER });
		const restored = row();

		expect(mergeTaskRows(restored, peerCancel).status).toBe("cancelled");
		expect(mergeTaskRows(peerCancel, restored).status).toBe("cancelled");
		expect(mergeTaskRows(restored, peerCancel).run_epoch).toBe(2);
	});

	it("reads a stored row from before the keys as epoch 0, generation 0, key ''", () => {
		insertTask();
		const snapshot = firstLogged();
		db.run(
			"UPDATE tasks SET settings_modified_at = NULL, run_epoch = NULL, run_gen = NULL, run_gen_key = NULL, run_modified_at = NULL WHERE id = 't1'",
		);
		const legacySnapshot = { ...snapshot };
		for (const c of [
			"settings_modified_at",
			"run_epoch",
			"run_gen",
			"run_gen_key",
			"run_modified_at",
		])
			delete legacySnapshot[c];

		writeRestoredRow(db, "tasks", "t1", SITE, { ...legacySnapshot, modified_at: LATER });

		const restored = row();
		expect(restored.run_epoch).toBe(0);
		expect(restored.run_gen).toBe(0);
		expect(restored.run_gen_key).toBe("");
		expect((restored.settings_modified_at as string) > T0).toBe(true);
		expect((restored.run_modified_at as string) > T0).toBe(true);
		// A full keyed copy: mergeTaskRows accepts it.
		expect(() => mergeTaskRows(restored, restored)).not.toThrow();
	});

	it("does not take the keys a snapshot carries over the stored ones", () => {
		insertTask();
		updateRow(db, "tasks", "t1", { status: "cancelled" }, SITE);
		const stored = row();
		writeRestoredRow(db, "tasks", "t1", SITE, {
			...firstLogged(),
			run_epoch: 0,
			run_gen: 0,
			run_gen_key: "stale",
			modified_at: LATER,
		});
		expect(row().run_epoch).toBe(stored.run_epoch);
		expect(row().run_gen_key).toBe(stored.run_gen_key);
	});

	it("tombstones a task as a delete: epoch and generation raised, full row logged", () => {
		insertTask();
		const before = row();
		tombstoneRestoredRow(db, "tasks", "t1", SITE);
		const after = row();
		expect(after.deleted).toBe(1);
		expect(after.run_epoch).toBe(Number(before.run_epoch) + 1);
		expect(after.run_gen).toBe(Number(before.run_gen) + 1);
		expect(after.run_gen_key).not.toBe(before.run_gen_key);
		expect(after.settings_modified_at).toBe(before.settings_modified_at);
		expect(lastLogged()).toEqual(after);
	});

	it("writes and tombstones other tables as given", () => {
		insertRow(
			db,
			"users",
			{ id: "u1", display_name: "a", first_seen_at: T0, modified_at: T0, deleted: 0 } as never,
			SITE,
		);
		writeRestoredRow(db, "users", "u1", SITE, {
			id: "u1",
			display_name: "b",
			first_seen_at: T0,
			modified_at: LATER,
			deleted: 0,
		});
		const user = db.query("SELECT * FROM users WHERE id = 'u1'").get() as Record<string, unknown>;
		expect(user.display_name).toBe("b");
		expect(user.modified_at).toBe(LATER);
		tombstoneRestoredRow(db, "users", "u1", SITE);
		expect(lastLogged("u1").deleted).toBe(1);
	});
});
