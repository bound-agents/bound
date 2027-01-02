import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { createDatabase } from "../database";
import {
	applyExternalWakeTurnsSchema,
	EXTERNAL_WAKE_VOIDED_REASON,
	linkExternalWakeTurns,
	probeOrVoidExternalWake,
	readExternalWakeTurn,
	reclaimExternalWakeStoppedByOtherHost,
	recordExternalWakeClaim,
	stopExternalWake,
} from "../external-wake-turns";
import { applySchema } from "../schema";

// #1085 R-ET178, R-ET180, R-ET181, R-ET191, R-ET192: the route host's answer to a peer's
// question before it evicts a task whose run sent an external wake.

const SITE = "route";
const STARTER = "starter";
const T0 = "2027-01-01T00:00:00.000Z";
const T1 = "2027-01-01T00:05:00.000Z";
let db: Database;

const wake = (taskId = "task-1") =>
	JSON.stringify({ thread_id: "th", model: "m", task_id: taskId });

function link(wakeId: string, state: string, extra: { turn?: string; outcome?: string } = {}) {
	db.run(
		"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, outcome, claimed_at, settled_at, task_id) VALUES (?, 'th', ?, ?, ?, ?, ?, ?, 'task-1')",
		[
			wakeId,
			STARTER,
			state,
			extra.turn ?? null,
			extra.outcome ?? null,
			T0,
			extra.outcome ? T0 : null,
		],
	);
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});

describe("probeOrVoidExternalWake", () => {
	it("voids a wake never seen here, durably, with its task", () => {
		expect(probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T0 })).toEqual({
			status: "voided",
		});
		const row = readExternalWakeTurn(db, "w1");
		expect(row).toMatchObject({ state: "voided", task_id: "task-1", turn_id: null });
		const body = JSON.parse(row?.outcome ?? "{}").body;
		expect(body).toMatchObject({
			code: "external_wake_refused",
			reason: EXTERNAL_WAKE_VOIDED_REASON,
			retriable: false,
		});
	});

	it("a repeat probe of a voided wake answers voided and changes nothing", () => {
		probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T0 });
		const before = readExternalWakeTurn(db, "w1");
		expect(probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T1 })).toEqual({
			status: "voided",
		});
		expect(readExternalWakeTurn(db, "w1")).toEqual(before);
	});

	it("a voided wake that arrives later is never claimed or started (R-ET192)", () => {
		probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T0 });
		expect(
			recordExternalWakeClaim(
				db,
				{ id: "w1", kind: "notify_wakeup", payload: wake(), source_site: STARTER },
				T1,
			),
		).toBe("voided");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("voided");
		expect(linkExternalWakeTurns(db, ["w1"], "turn-1")).toBe(false);
		expect(readExternalWakeTurn(db, "w1")?.turn_id).toBeNull();
	});

	it("a first claim is recorded as before", () => {
		expect(
			recordExternalWakeClaim(db, { id: "w1", kind: "notify_wakeup", payload: wake() }, T0),
		).toBe("claimed");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("claimed");
		expect(
			recordExternalWakeClaim(db, { id: "n1", kind: "notify_wakeup", payload: "{}" }, T0),
		).toBe(null);
	});

	for (const state of ["claimed", "open"] as const) {
		it(`leaves a ${state} wake running and unchanged (R-ET191)`, () => {
			link("w1", state, state === "open" ? { turn: "turn-1" } : {});
			const before = readExternalWakeTurn(db, "w1");
			expect(probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T1 })).toEqual({
				status: "running",
			});
			expect(readExternalWakeTurn(db, "w1")).toEqual(before);
		});
	}

	it("answers an ended turn with its ID, status and final message (R-ET181)", () => {
		link("w1", "finished", {
			turn: "turn-1",
			outcome: JSON.stringify({
				kind: "result",
				body: { wake_id: "w1", turn_id: "turn-1", status: "completed", final_message_id: "m-9" },
			}),
		});
		expect(probeOrVoidExternalWake(db, { wakeId: "w1", now: T1 })).toEqual({
			status: "ended",
			turn_id: "turn-1",
			turn_status: "completed",
			final_message_id: "m-9",
		});
		link("w2", "finished", {
			turn: "turn-2",
			outcome: JSON.stringify({
				kind: "result",
				body: { wake_id: "w2", turn_id: "turn-2", status: "interrupted" },
			}),
		});
		expect(probeOrVoidExternalWake(db, { wakeId: "w2", now: T1 })).toEqual({
			status: "ended",
			turn_id: "turn-2",
			turn_status: "interrupted",
			final_message_id: null,
		});
	});

	it("answers a refused wake as refused, never voided", () => {
		link("w1", "refused", {
			outcome: JSON.stringify({ kind: "error", body: { error: "no", retriable: false } }),
		});
		expect(probeOrVoidExternalWake(db, { wakeId: "w1", now: T1 })).toEqual({ status: "refused" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
	});

	it("voids a wake stopped before arrival by another host, so its starting host's copy never reclaims it (R-ET180)", () => {
		expect(
			stopExternalWake(db, { wakeId: "w1", threadId: "th", senderSite: "host-x", siteId: SITE }),
		).toEqual({ kind: "confirmed" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		expect(probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T1 })).toEqual({
			status: "voided",
		});
		const row = readExternalWakeTurn(db, "w1");
		expect(row).toMatchObject({ state: "voided", task_id: "task-1", turn_id: null });
		expect(JSON.parse(row?.outcome ?? "{}").body).toMatchObject({
			code: "external_wake_refused",
			reason: EXTERNAL_WAKE_VOIDED_REASON,
		});
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER, T1)).toBeNull();
		expect(
			recordExternalWakeClaim(
				db,
				{ id: "w1", kind: "notify_wakeup", payload: wake(), source_site: STARTER },
				T1,
			),
		).toBe("voided");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("voided");
	});

	it("a stop or probe through thread_cancel confirms a voided wake as void", () => {
		probeOrVoidExternalWake(db, { wakeId: "w1", taskId: "task-1", now: T0 });
		expect(
			stopExternalWake(db, {
				wakeId: "w1",
				threadId: "th",
				senderSite: STARTER,
				siteId: SITE,
				onlyIfUnstarted: true,
			}),
		).toEqual({ kind: "confirmed", wake: "void" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("voided");
	});
});

describe("void rows follow their task's soft deletion (R-ET215)", () => {
	function task(id: string): void {
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, allow_fallback) VALUES (?, 'deferred', 'pending', '{}', ?, ?, 0)",
			[id, T0, T0],
		);
	}
	function taskLink(wakeId: string, state: string, taskId: string): void {
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at, task_id) VALUES (?, 'th', ?, ?, ?, ?)",
			[wakeId, STARTER, state, T0, taskId],
		);
	}

	it("deletes only the voided rows of the soft-deleted task", () => {
		task("task-1");
		task("task-2");
		probeOrVoidExternalWake(db, { wakeId: "v1", taskId: "task-1", now: T0 });
		probeOrVoidExternalWake(db, { wakeId: "v2", taskId: "task-2", now: T0 });
		for (const state of ["claimed", "open", "finished", "refused"]) {
			taskLink(`k-${state}`, state, "task-1");
		}
		db.run("UPDATE tasks SET status = 'cancelled' WHERE id = 'task-1'");
		expect(readExternalWakeTurn(db, "v1")?.state).toBe("voided");
		db.run("UPDATE tasks SET deleted = 1 WHERE id = 'task-1'");
		expect(readExternalWakeTurn(db, "v1")).toBeNull();
		expect(readExternalWakeTurn(db, "v2")?.state).toBe("voided");
		for (const state of ["claimed", "open", "finished", "refused"]) {
			expect(readExternalWakeTurn(db, `k-${state}`)?.state).toBe(state);
		}
	});

	it("keeps void rows through a hard delete of the task row", () => {
		task("task-1");
		probeOrVoidExternalWake(db, { wakeId: "v1", taskId: "task-1", now: T0 });
		db.run("DELETE FROM tasks WHERE id = 'task-1'");
		expect(readExternalWakeTurn(db, "v1")?.state).toBe("voided");
	});
});

describe("external_wake_turns migration to the voided state", () => {
	it("rebuilds an older table whose CHECK lacks 'voided', keeping rows and the retention trigger", () => {
		const old = new Database(":memory:");
		old.run("CREATE TABLE threads (id TEXT PRIMARY KEY, deleted INTEGER DEFAULT 0)");
		old.run(`CREATE TABLE external_wake_turns (
			wake_id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			source_site TEXT,
			state TEXT NOT NULL CHECK (state IN ('claimed', 'open', 'finished', 'refused')),
			turn_id TEXT,
			outcome TEXT,
			claimed_at TEXT NOT NULL,
			settled_at TEXT
		) STRICT`);
		old.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at) VALUES ('w-old', 'th', 's', 'claimed', 'x')",
		);
		old.run(`CREATE TRIGGER external_wake_turns_thread_deleted
			AFTER UPDATE OF deleted ON threads WHEN NEW.deleted = 1
			BEGIN DELETE FROM external_wake_turns WHERE thread_id = NEW.id; END`);
		applyExternalWakeTurnsSchema(old);
		applyExternalWakeTurnsSchema(old);
		expect(readExternalWakeTurn(old, "w-old")).toMatchObject({ state: "claimed", task_id: null });
		expect(probeOrVoidExternalWake(old, { wakeId: "w-new", now: T0 })).toEqual({
			status: "voided",
		});
		const indexes = (
			old
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'external_wake_turns' AND sql IS NOT NULL",
				)
				.all() as Array<{ name: string }>
		)
			.map((r) => r.name)
			.sort();
		expect(indexes).toEqual([
			"idx_external_wake_turns_holding",
			"idx_external_wake_turns_task",
			"idx_external_wake_turns_thread",
			"idx_external_wake_turns_turn",
		]);
		old.run("INSERT INTO threads (id) VALUES ('th')");
		old.run("UPDATE threads SET deleted = 1 WHERE id = 'th'");
		expect(readExternalWakeTurn(old, "w-old")).toBeNull();
		old.close();
	});

	it("rebuilds an older table whose task_id was added by ALTER beside the old CHECK", () => {
		const old = new Database(":memory:");
		old.run(`CREATE TABLE external_wake_turns (
			wake_id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			source_site TEXT,
			state TEXT NOT NULL CHECK (state IN ('claimed', 'open', 'finished', 'refused')),
			turn_id TEXT,
			outcome TEXT,
			claimed_at TEXT NOT NULL,
			settled_at TEXT
		) STRICT`);
		old.run("ALTER TABLE external_wake_turns ADD COLUMN task_id TEXT");
		old.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at, task_id) VALUES ('w-old', 'th', 's', 'open', 'x', 'task-9')",
		);
		applyExternalWakeTurnsSchema(old);
		applyExternalWakeTurnsSchema(old);
		expect(readExternalWakeTurn(old, "w-old")).toMatchObject({ state: "open", task_id: "task-9" });
		expect(probeOrVoidExternalWake(old, { wakeId: "w-new", taskId: "task-9", now: T0 })).toEqual({
			status: "voided",
		});
		expect(readExternalWakeTurn(old, "w-new")).toMatchObject({
			state: "voided",
			task_id: "task-9",
		});
		const columns = (
			old.query("PRAGMA table_info(external_wake_turns)").all() as Array<{ name: string }>
		).map((c) => c.name);
		expect(columns.filter((c) => c === "task_id")).toHaveLength(1);
		old.close();
	});

	it("a table created today accepts 'voided' and rejects an unknown state", () => {
		link("w1", "voided");
		expect(() => link("w2", "bogus")).toThrow();
	});
});
