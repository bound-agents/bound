import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { insertRow } from "../change-log";
import { claimLocalDurableWork, insertDurableWork } from "../durable-work";
import {
	externalTurnInterruptedNoticeId,
	findRunningExternalWakeForThread,
	noteExternalTurnInterrupted,
	readExternalWakeTurn,
} from "../external-wake-turns";
import {
	abortEndedHarnessTurn,
	openExternalTurn,
	recoverOpenExternalTurns,
	recoverStalePeerOpenExternalTurns,
} from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// R-ET165–R-ET168: open external turns are aborted on restart, by a leader when their
// host goes stale, and when their harness ends; the thread says so once per turn.

const LOCAL = "leader";
const NOW = Date.parse("2027-01-02T00:00:00.000Z");
const STALE_MS = 60_000;
const TURN = { thread_id: "th1", model_id: "m", route_id: "r", session_id: "s1" };
let db: Database;

function thread(id: string, on: Database = db): void {
	const at = new Date(NOW).toISOString();
	insertRow(
		on,
		"threads",
		{
			id,
			user_id: "u",
			interface: "web",
			host_origin: LOCAL,
			created_at: at,
			last_message_at: at,
			modified_at: at,
		} as never,
		LOCAL,
	);
}

function host(siteId: string, ageMs: number, opts: { deleted?: number; at?: string } = {}): void {
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at, deleted, work_spool_capable, credentials_capable, task_row_keys_capable) VALUES (?, ?, ?, ?, 0, 0, 0)",
		[siteId, siteId, opts.at ?? new Date(NOW - ageMs).toISOString(), opts.deleted ?? 0],
	);
}

function turn(
	id: string,
	hostOrigin: string,
	status = "open",
	opts: { threadId?: string | null; deleted?: number; on?: Database } = {},
): void {
	const at = new Date(NOW).toISOString();
	(opts.on ?? db).run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, modified_at, status, host_origin, deleted) VALUES (?, ?, 'm', 0, 0, ?, ?, ?, ?, ?)",
		[
			id,
			opts.threadId === undefined ? "th1" : opts.threadId,
			at,
			at,
			status,
			hostOrigin,
			opts.deleted ?? 0,
		],
	);
}

/** A route host's wake-triggered open turn (claimed wakes, then openExternalTurn). */
function wakeTurn(on: Database, site: string, wakeIds: string[]): string {
	for (const id of wakeIds) {
		insertDurableWork(on, {
			id,
			target_site_id: site,
			kind: "notify_wakeup",
			payload: JSON.stringify({ thread_id: "th1", model: "m", route_id: "r" }),
			idempotency_key: `notify:${id}`,
			source_site: "starter",
		});
	}
	const work = wakeIds.map(() => {
		const row = claimLocalDurableWork(on, site, "notify_wakeup");
		if (!row?.claim_token) throw new Error("nothing claimed");
		return { id: row.id, claimToken: row.claim_token };
	});
	const id = openExternalTurn(on, work, TURN, site);
	if (!id) throw new Error("turn not opened");
	return id;
}

const status = (id: string, on: Database = db) =>
	on.query<{ status: string }, [string]>("SELECT status FROM turns WHERE id = ?").get(id)?.status;
const alertIds = (on: Database = db) =>
	on
		.query<{ id: string }, []>("SELECT id FROM messages WHERE thread_id = 'th1' AND role = 'alert'")
		.all()
		.map((r) => r.id);
const alerts = (on: Database = db) => alertIds(on).length;
const answers = (wakeId: string) =>
	db
		.query<{ kind: string; payload: string }, [string]>(
			"SELECT kind, payload FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error')",
		)
		.all(wakeId)
		.map((r) => ({ kind: r.kind, body: JSON.parse(r.payload) }));

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
	thread("th1");
});
afterEach(() => db.close());

describe("R-ET165 startup recovery", () => {
	it("aborts own open turns once, leaving peers' open and ended turns", () => {
		turn("own", LOCAL);
		turn("peer", "other");
		turn("done", LOCAL, "ok");
		expect(recoverOpenExternalTurns(db, LOCAL).aborted).toBe(1);
		expect([status("own"), status("peer"), status("done")]).toEqual(["aborted", "open", "ok"]);
		expect(alerts()).toBe(1);
		expect(recoverOpenExternalTurns(db, LOCAL).aborted).toBe(0);
		expect(alerts()).toBe(1);
	});
});

describe("R-ET166 stale peer recovery", () => {
	const run = (mayJudge = true) =>
		recoverStalePeerOpenExternalTurns(db, {
			localSiteId: LOCAL,
			stalenessMs: STALE_MS,
			mayJudge,
			now: NOW,
		});

	it("aborts open turns of a stale host and of a host with no row", () => {
		host("stale", STALE_MS + 1);
		turn("a", "stale");
		turn("b", "ghost");
		expect(run()).toBe(2);
		expect([status("a"), status("b")]).toEqual(["aborted", "aborted"]);
		expect(alerts()).toBe(2);
	});

	it("leaves a live host's open turn, including exactly at the threshold", () => {
		host("live", 0);
		host("edge", STALE_MS);
		turn("a", "live");
		turn("b", "edge");
		expect(run()).toBe(0);
		expect([status("a"), status("b")]).toEqual(["open", "open"]);
		expect(alerts()).toBe(0);
	});

	it("leaves its own open turns and ended peer turns", () => {
		turn("mine", LOCAL);
		turn("ended", "ghost", "error");
		expect(run()).toBe(0);
		expect([status("mine"), status("ended")]).toEqual(["open", "error"]);
	});

	it("aborts nothing when this pass may not judge, even for a stale peer", () => {
		host("stale", STALE_MS * 10);
		turn("a", "stale");
		turn("b", "ghost");
		expect(run(false)).toBe(0);
		expect([status("a"), status("b")]).toEqual(["open", "open"]);
		expect(alerts()).toBe(0);
	});

	it("counts a deleted host row as stale", () => {
		host("gone", 0, { deleted: 1 });
		turn("a", "gone");
		expect(run()).toBe(1);
		expect(status("a")).toBe("aborted");
	});

	it("counts an unparseable modified_at as live, like PlatformLeaderElection", () => {
		host("odd", 0, { at: "not-a-time" });
		turn("a", "odd");
		expect(run()).toBe(0);
		expect(status("a")).toBe("open");
	});

	it("skips a soft-deleted open turn", () => {
		turn("a", "ghost", "open", { deleted: 1 });
		expect(run()).toBe(0);
		expect(status("a")).toBe("open");
	});

	it("aborts a turn without a thread and writes no notice", () => {
		turn("a", "ghost", "open", { threadId: null });
		expect(run()).toBe(1);
		expect(status("a")).toBe("aborted");
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get()).toEqual({
			n: 0,
		});
	});
});

describe("R-ET167 harness ended", () => {
	it("aborts an open turn with one notice", () => {
		turn("t", LOCAL);
		expect(abortEndedHarnessTurn(db, "t", { siteId: LOCAL, now: NOW })).toBe(true);
		expect(status("t")).toBe("aborted");
		expect(alerts()).toBe(1);
	});

	it("is a no-op on ended or missing turns", () => {
		turn("ok", LOCAL, "ok");
		turn("ab", LOCAL, "aborted");
		expect(abortEndedHarnessTurn(db, "ok", { siteId: LOCAL, now: NOW })).toBe(false);
		expect(abortEndedHarnessTurn(db, "ab", { siteId: LOCAL, now: NOW })).toBe(false);
		expect(abortEndedHarnessTurn(db, "nope", { siteId: LOCAL, now: NOW })).toBe(false);
		expect([status("ok"), status("ab")]).toEqual(["ok", "aborted"]);
		expect(alerts()).toBe(0);
	});

	it("settles the turn's open wake link finished with one answer, in the same transaction", () => {
		const turnId = wakeTurn(db, LOCAL, ["w1"]);
		expect(findRunningExternalWakeForThread(db, "th1")).toBe("w1");
		expect(abortEndedHarnessTurn(db, turnId, { siteId: LOCAL, now: NOW })).toBe(true);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(answers("w1")).toEqual([
			{
				kind: "result",
				body: { wake_id: "w1", turn_id: turnId, status: "aborted", final_message_id: null },
			},
		]);
		expect(findRunningExternalWakeForThread(db, "th1")).toBeNull();
		expect(alerts()).toBe(1);
	});

	it("settles every open link of a turn triggered by several wakes, with one notice", () => {
		const turnId = wakeTurn(db, LOCAL, ["w1", "w2"]);
		expect(turnId).toBe("w1");
		expect(abortEndedHarnessTurn(db, turnId, { siteId: LOCAL, now: NOW })).toBe(true);
		expect([readExternalWakeTurn(db, "w1")?.state, readExternalWakeTurn(db, "w2")?.state]).toEqual([
			"finished",
			"finished",
		]);
		expect([answers("w1").length, answers("w2").length]).toEqual([1, 1]);
		expect(alertIds()).toEqual([externalTurnInterruptedNoticeId("w1")]);
	});
});

describe("R-ET168 one notice per turn", () => {
	it("a repeat, a second host, and a later path write no second notice", () => {
		turn("t", "ghost");
		const peer = (site: string) =>
			recoverStalePeerOpenExternalTurns(db, {
				localSiteId: site,
				stalenessMs: STALE_MS,
				mayJudge: true,
				now: NOW,
			});
		expect(peer(LOCAL)).toBe(1);
		expect(peer(LOCAL)).toBe(0);
		expect(peer("second-leader")).toBe(0);
		expect(abortEndedHarnessTurn(db, "t", { siteId: "ghost", now: NOW })).toBe(false);
		expect(recoverOpenExternalTurns(db, "ghost").aborted).toBe(0);
		expect(alerts()).toBe(1);
	});

	it("keys the notice the same way as startup recovery, so racing writers make one row", () => {
		turn("t", LOCAL);
		expect(abortEndedHarnessTurn(db, "t", { siteId: LOCAL, now: NOW })).toBe(true);
		// Reopen to simulate the other writer racing in on the same turn.
		db.run("UPDATE turns SET status = 'open' WHERE id = 't'");
		expect(recoverOpenExternalTurns(db, LOCAL).aborted).toBe(1);
		expect(alerts()).toBe(1);
	});

	it("a wake-triggered peer turn gets one notice from the starting host and a new leader", () => {
		// Route host (the dead peer): opens the turn from a claimed wake.
		const route = createCoreTestDb({ metrics: true });
		const starter = createCoreTestDb({ metrics: true });
		try {
			thread("th1", route);
			thread("th1", starter);
			const turnId = wakeTurn(route, "peer", ["w1"]);
			expect(turnId).toBe("w1");
			// The leader has the synced turn record but not the peer's host-local link.
			const synced = route.query("SELECT * FROM turns WHERE id = ?").get(turnId) as Record<
				string,
				unknown
			>;
			const cols = Object.keys(synced);
			db.run(
				`INSERT INTO turns (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
				cols.map((c) => synced[c]) as never,
			);
			expect(readExternalWakeTurn(db, "w1")).toBeNull();
			expect(
				recoverStalePeerOpenExternalTurns(db, {
					localSiteId: LOCAL,
					stalenessMs: STALE_MS,
					mayJudge: true,
					now: NOW,
				}),
			).toBe(1);
			// The starting host's route watch interrupts the wake, keyed by the wake ID.
			noteExternalTurnInterrupted(starter, "th1", "w1", "starter", new Date(NOW).toISOString());
			// Sync applies both hosts' rows by ID: one row in the thread.
			const merged = new Set([...alertIds(db), ...alertIds(starter)]);
			expect(alerts(db)).toBe(1);
			expect(alerts(starter)).toBe(1);
			expect([...merged]).toEqual([externalTurnInterruptedNoticeId("w1")]);
		} finally {
			route.close();
			starter.close();
		}
	});
});
