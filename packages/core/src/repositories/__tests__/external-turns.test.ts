import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertDurableWork } from "../../durable-work";
import { applyMetricsSchema } from "../../metrics-schema";
import { endExternalTurn, openExternalTurn, sumExternalTurnUsage } from "../external-turns";
import { FINISHED_TURN_SQL } from "../turns";

// 2026-12-29-antigravity-external-turns.md R-ET105, R-ET143–R-ET148, §4.1.

const SITE = "site-leader";
let db: Database;

function work(
	id: string,
	state: "pending" | "processing" = "processing",
	token = `tok-${id}`,
): void {
	insertDurableWork(db, {
		id,
		target_site_id: "local",
		kind: "dispatch_message",
		payload: JSON.stringify({ thread_id: "th1", message_id: id }),
		idempotency_key: id,
	});
	if (state === "processing")
		db.run("UPDATE durable_work SET claim_state = 'processing', claim_token = ? WHERE id = ?", [
			token,
			id,
		]);
}

function claimState(id: string): string {
	return (
		db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as { claim_state: string }
	).claim_state;
}

function turnCount(): number {
	return (db.query("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n;
}

function changeLogCount(): number {
	return (
		db.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'turns'").get() as {
			n: number;
		}
	).n;
}

const TURN = {
	thread_id: "th1",
	model_id: "agy-model",
	route_id: "s:antigravity:a",
	session_id: "sess-1",
};

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("openExternalTurn", () => {
	it("acknowledges the held work and writes an open record with the session, zero usage and no context_debug", () => {
		work("w1");
		work("w2");
		const id = openExternalTurn(
			db,
			[
				{ id: "w1", claimToken: "tok-w1" },
				{ id: "w2", claimToken: "tok-w2" },
			],
			TURN,
			SITE,
		);
		expect(id).not.toBeNull();
		expect(claimState("w1")).toBe("consumed");
		expect(claimState("w2")).toBe("consumed");
		const row = db.query("SELECT * FROM turns WHERE id = ?").get(id) as Record<string, unknown>;
		expect(row).toMatchObject({
			status: "open",
			session_id: "sess-1",
			tokens_in: 0,
			tokens_out: 0,
			context_debug: null,
			host_origin: SITE,
			route_id: "s:antigravity:a",
		});
		expect(changeLogCount()).toBe(1);
	});

	it("writes nothing when the claim was lost", () => {
		work("w1", "processing", "someone-else");
		const id = openExternalTurn(db, [{ id: "w1", claimToken: "tok-w1" }], TURN, SITE);
		expect(id).toBeNull();
		expect(turnCount()).toBe(0);
		expect(changeLogCount()).toBe(0);
		expect(claimState("w1")).toBe("processing");
	});

	it("writes nothing and acknowledges nothing when only part of the work is still held", () => {
		work("w1");
		work("w2", "pending");
		const id = openExternalTurn(
			db,
			[
				{ id: "w1", claimToken: "tok-w1" },
				{ id: "w2", claimToken: "tok-w2" },
			],
			TURN,
			SITE,
		);
		expect(id).toBeNull();
		expect(claimState("w1")).toBe("processing");
		expect(claimState("w2")).toBe("pending");
		expect(turnCount()).toBe(0);
		expect(changeLogCount()).toBe(0);
	});

	it("rolls the acknowledgement back when the record cannot be written", () => {
		work("w1");
		db.run(
			"CREATE TRIGGER fail_turn BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		expect(() => openExternalTurn(db, [{ id: "w1", claimToken: "tok-w1" }], TURN, SITE)).toThrow(
			"disk full",
		);
		expect(claimState("w1")).toBe("processing");
	});

	it("requires the triggering work and a session id", () => {
		expect(() => openExternalTurn(db, [], TURN, SITE)).toThrow();
		work("w1");
		expect(() =>
			openExternalTurn(db, [{ id: "w1", claimToken: "tok-w1" }], { ...TURN, session_id: "" }, SITE),
		).toThrow();
		expect(claimState("w1")).toBe("processing");
	});
});

describe("endExternalTurn", () => {
	function open(): string {
		work("w1");
		const id = openExternalTurn(
			db,
			[{ id: "w1", claimToken: "tok-w1" }],
			{ ...TURN, created_at: "2026-12-31T10:00:00.000Z" },
			SITE,
		);
		if (!id) throw new Error("open failed");
		return id;
	}

	it("sums the final usage of every prompt and records status and cost", () => {
		const id = open();
		const ended = endExternalTurn(
			db,
			id,
			{
				status: "ok",
				cost_usd: 0.5,
				cost_breakdown: { input: 0.3, output: 0.2 },
				prompts: [
					{ outcome: "resolved", usage: { tokens_in: 100, tokens_out: 10, tokens_cache_read: 50 } },
					{
						outcome: "resolved",
						usage: { tokens_in: 20, tokens_out: 5, tokens_cache_read: 7, tokens_cache_write: 3 },
					},
				],
			},
			SITE,
		);
		expect(ended).toBe(true);
		const row = db.query("SELECT * FROM turns WHERE id = ?").get(id) as Record<string, unknown>;
		expect(row).toMatchObject({
			status: "ok",
			tokens_in: 120,
			tokens_out: 15,
			tokens_cache_read: 57,
			tokens_cache_write: 3,
			cost_usd: 0.5,
			session_id: "sess-1",
		});
		expect(JSON.parse(row.cost_breakdown as string)).toEqual({ input: 0.3, output: 0.2 });
		expect(changeLogCount()).toBe(2);
		const day = db.query("SELECT * FROM daily_summary WHERE date = '2026-12-31'").get() as Record<
			string,
			number
		>;
		expect(day).toMatchObject({ total_tokens_in: 120, total_tokens_out: 15, turn_count: 1 });
	});

	it("marks usage estimated when a prompt was cancelled or did not resolve", () => {
		const id = open();
		endExternalTurn(
			db,
			id,
			{
				status: "aborted",
				prompts: [
					{ outcome: "resolved", usage: { tokens_in: 10, tokens_out: 1 } },
					{ outcome: "cancelled", usage: null },
					{ outcome: "unresolved" },
				],
			},
			SITE,
		);
		const row = db
			.query("SELECT status, tokens_in, cost_breakdown FROM turns WHERE id = ?")
			.get(id) as { status: string; tokens_in: number; cost_breakdown: string };
		expect(row.status).toBe("aborted");
		expect(row.tokens_in).toBe(10);
		expect(JSON.parse(row.cost_breakdown)).toEqual({ estimated: true });
	});

	it("does not mark usage estimated when every prompt resolved", () => {
		expect(
			sumExternalTurnUsage([{ outcome: "resolved", usage: { tokens_in: 1, tokens_out: 1 } }])
				.estimated,
		).toBe(false);
		expect(
			sumExternalTurnUsage([{ outcome: "cancelled", usage: { tokens_in: 1, tokens_out: 1 } }]),
		).toMatchObject({ estimated: true, tokens_in: 1 });
	});

	it("ends a turn once: a second end writes nothing", () => {
		const id = open();
		const prompts = [{ outcome: "resolved" as const, usage: { tokens_in: 5, tokens_out: 5 } }];
		expect(endExternalTurn(db, id, { status: "ok", prompts }, SITE)).toBe(true);
		expect(endExternalTurn(db, id, { status: "error", prompts }, SITE)).toBe(false);
		expect(
			(db.query("SELECT status FROM turns WHERE id = ?").get(id) as { status: string }).status,
		).toBe("ok");
		expect(changeLogCount()).toBe(2);
		expect(
			(db.query("SELECT turn_count FROM daily_summary").get() as { turn_count: number }).turn_count,
		).toBe(1);
	});

	it("returns false for an unknown turn", () => {
		expect(endExternalTurn(db, "missing", { status: "ok", prompts: [] }, SITE)).toBe(false);
	});

	it("an open row is not a finished turn until it ends", () => {
		const id = open();
		const finished = () =>
			(
				db.query(`SELECT COUNT(*) AS n FROM turns WHERE ${FINISHED_TURN_SQL}`).get() as {
					n: number;
				}
			).n;
		expect(finished()).toBe(0);
		endExternalTurn(db, id, { status: "ok", prompts: [] }, SITE);
		expect(finished()).toBe(1);
	});
});

describe("turns.session_id migration", () => {
	it("adds the column to an existing database and keeps its rows", () => {
		db.run("ALTER TABLE turns DROP COLUMN session_id");
		db.run(
			"INSERT INTO turns (id, model_id, tokens_in, tokens_out, created_at, deleted) VALUES ('old', 'm', 1, 2, '2026-01-01T00:00:00.000Z', 0)",
		);
		applyMetricsSchema(db);
		const cols = (db.query("PRAGMA table_info(turns)").all() as Array<{ name: string }>).map(
			(c) => c.name,
		);
		expect(cols).toContain("session_id");
		expect(db.query("SELECT tokens_out, session_id FROM turns WHERE id = 'old'").get()).toEqual({
			tokens_out: 2,
			session_id: null,
		});
		applyMetricsSchema(db);
	});
});
