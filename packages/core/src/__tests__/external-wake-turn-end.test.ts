import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { insertRow, updateRowIf, withTx } from "../change-log";
import { claimLocalDurableWork, insertDurableWork, setDurableWorkEventBus } from "../durable-work";
import {
	type AnswerRow,
	interruptExternalWakeTurn,
	readExternalWakeTurn,
} from "../external-wake-turns";
import {
	endExternalTurn,
	openExternalTurn,
	recoverOpenExternalTurns,
} from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// Antigravity piece 13 step 6 items 3 and 4: the route host settles and answers every
// external wake whose turn ended, normally, abnormally, or across a restart
// (R-ET72, R-ET82, R-ET165, R-ET166, R-ET168).

const SITE = "route-host";
const TURN = { thread_id: "th1", model_id: "m", route_id: "r", session_id: "s1" };
let db: Database;

function thread(id: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u",
			interface: "web",
			host_origin: SITE,
			created_at: now,
			last_message_at: now,
			modified_at: now,
		} as never,
		SITE,
	);
}

function openTurn(wakeId: string): string {
	insertDurableWork(db, {
		id: wakeId,
		target_site_id: SITE,
		kind: "notify_wakeup",
		payload: JSON.stringify({ thread_id: "th1", model: "m", route_id: "r" }),
		idempotency_key: `notify:${wakeId}`,
		source_site: "starter",
	});
	const row = claimLocalDurableWork(db, SITE, "notify_wakeup");
	if (!row?.claim_token) throw new Error("nothing claimed");
	return openExternalTurn(db, [{ id: row.id, claimToken: row.claim_token }], TURN, SITE) as string;
}

function answers(wakeId: string): Array<{ kind: string; body: Record<string, unknown> }> {
	return db
		.query<{ kind: string; payload: string }, [string]>(
			"SELECT kind, payload FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error')",
		)
		.all(wakeId)
		.map((r) => ({ kind: r.kind, body: JSON.parse(r.payload) }));
}

function alerts(): number {
	return (
		db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM messages WHERE thread_id = 'th1' AND role = 'alert'",
			)
			.get()?.n ?? 0
	);
}

function status(turnId: string): string | undefined {
	return db.query<{ status: string }, [string]>("SELECT status FROM turns WHERE id = ?").get(turnId)
		?.status;
}

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
	thread("th1");
});

afterEach(() => {
	db.close();
});

describe("endExternalTurn answers the wake", () => {
	it("answers once with the turn ID, status and final message ID, and no text", () => {
		const turnId = openTurn("w1");
		expect(
			endExternalTurn(db, turnId, { status: "ok", prompts: [], final_message_id: "m9" }, SITE),
		).toBe(true);
		expect(answers("w1")).toEqual([
			{
				kind: "result",
				body: { wake_id: "w1", turn_id: turnId, status: "ok", final_message_id: "m9" },
			},
		]);
		expect(JSON.parse(readExternalWakeTurn(db, "w1")?.outcome ?? "{}").body).toEqual(
			answers("w1")[0]?.body,
		);
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(false);
		expect(answers("w1")).toHaveLength(1);
	});

	it("returns false for a missing record but still settles the open link as interrupted", () => {
		const turnId = openTurn("w1");
		db.run("DELETE FROM turns WHERE id = ?", [turnId]);
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(false);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(answers("w1")).toEqual([
			{ kind: "result", body: { wake_id: "w1", turn_id: turnId, status: "interrupted" } },
		]);
		expect(alerts()).toBe(1);
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(false);
		expect(answers("w1")).toHaveLength(1);
		expect(alerts()).toBe(1);
	});

	it("returns false for a record aborted through sync and answers with that status", () => {
		const turnId = openTurn("w1");
		updateRowIf(db, "turns", turnId, { status: "open" }, { status: "aborted" }, "leader");
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(false);
		expect(answers("w1")).toEqual([
			{
				kind: "result",
				body: { wake_id: "w1", turn_id: turnId, status: "aborted", final_message_id: null },
			},
		]);
		expect(status(turnId)).toBe("aborted");
		// The host that aborted the turn wrote its notice; the route host writes none.
		expect(alerts()).toBe(0);
	});
});

describe("recoverOpenExternalTurns (R-ET165)", () => {
	it("aborts this host's open turn, interrupts its link, writes one notice and one answer", () => {
		const turnId = openTurn("w1");
		expect(recoverOpenExternalTurns(db, SITE)).toEqual({ aborted: 1, answered: 1 });
		expect(status(turnId)).toBe("aborted");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(answers("w1")).toEqual([
			{ kind: "result", body: { wake_id: "w1", turn_id: turnId, status: "interrupted" } },
		]);
		expect(alerts()).toBe(1);
		expect(recoverOpenExternalTurns(db, SITE)).toEqual({ aborted: 0, answered: 0 });
		expect(answers("w1")).toHaveLength(1);
		expect(alerts()).toBe(1);
	});

	it("treats an open link whose turn record is missing the same way", () => {
		const turnId = openTurn("w1");
		db.run("DELETE FROM turns WHERE id = ?", [turnId]);
		// No record is left to abort: the link is only answered.
		expect(recoverOpenExternalTurns(db, SITE)).toEqual({ aborted: 0, answered: 1 });
		expect(answers("w1")[0]?.body.status).toBe("interrupted");
		expect(alerts()).toBe(1);
	});

	it("answers an open link whose record was aborted through sync while this host was down", () => {
		const turnId = openTurn("w1");
		updateRowIf(db, "turns", turnId, { status: "open" }, { status: "aborted" }, "leader");
		expect(recoverOpenExternalTurns(db, SITE)).toEqual({ aborted: 0, answered: 1 });
		expect(answers("w1")[0]?.body).toMatchObject({ turn_id: turnId, status: "aborted" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(alerts()).toBe(0);
	});

	it("aborts an open turn with no link, with a notice and no answer", () => {
		const turnId = openTurn("w1");
		db.run("DELETE FROM external_wake_turns");
		expect(recoverOpenExternalTurns(db, SITE)).toEqual({ aborted: 1, answered: 0 });
		expect(status(turnId)).toBe("aborted");
		expect(alerts()).toBe(1);
		expect(answers("w1")).toHaveLength(0);
	});

	it("leaves the open turns of other hosts alone", () => {
		const turnId = openTurn("w1");
		db.run("UPDATE turns SET host_origin = 'other' WHERE id = ?", [turnId]);
		db.run("DELETE FROM external_wake_turns");
		expect(recoverOpenExternalTurns(db, SITE)).toEqual({ aborted: 0, answered: 0 });
		expect(status(turnId)).toBe("open");
		expect(alerts()).toBe(0);
	});

	it("commits everything or nothing", () => {
		const first = openTurn("w1");
		const second = openTurn("w2");
		// The first link is settled; the second one's answer fails.
		db.run(
			"CREATE TRIGGER fail_answer BEFORE INSERT ON durable_work WHEN NEW.kind = 'result' AND NEW.ref_id = 'w2' BEGIN SELECT RAISE(ABORT, 'no'); END",
		);
		expect(() => recoverOpenExternalTurns(db, SITE)).toThrow();
		expect(status(first)).toBe("open");
		expect(status(second)).toBe("open");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
		expect(readExternalWakeTurn(db, "w2")?.state).toBe("open");
		expect(answers("w1")).toHaveLength(0);
		expect(alerts()).toBe(0);
	});
});

// Inside a caller's transaction nothing is announced before the caller commits; the
// answers are handed to the caller, which announces them after its own commit.
describe("answers written inside an outer transaction", () => {
	let announced: string[];

	beforeEach(() => {
		announced = [];
		setDurableWorkEventBus({
			emit: (_event: string, row: { id: string }) => announced.push(row.id),
		} as never);
	});

	afterEach(() => {
		setDurableWorkEventBus(null);
	});

	const answerIds = (wakeId: string) =>
		db
			.query<{ id: string }, [string]>(
				"SELECT id FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error')",
			)
			.all(wakeId)
			.map((r) => r.id);
	// Seeding the wake announces its own row; only answers written later count.
	const open = (wakeId: string) => {
		const turnId = openTurn(wakeId);
		announced.length = 0;
		return turnId;
	};

	it("endExternalTurn hands the answer to the caller and announces nothing itself", () => {
		const turnId = open("w1");
		const replies: AnswerRow[] = [];
		withTx(db, () => {
			expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE, replies)).toBe(true);
		});
		expect(announced).toEqual([]);
		expect(replies.map((r) => r.id)).toEqual(answerIds("w1"));
		expect(replies).toHaveLength(1);
	});

	it("endExternalTurn still announces after its own commit when no collector is given", () => {
		const turnId = open("w1");
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(true);
		expect(announced).toEqual(answerIds("w1"));
	});

	it("interruptExternalWakeTurn hands the answer to the caller", () => {
		open("w1");
		const replies: AnswerRow[] = [];
		withTx(db, () => {
			expect(interruptExternalWakeTurn(db, "w1", SITE, undefined, replies)).not.toBeNull();
		});
		expect(announced).toEqual([]);
		expect(replies.map((r) => r.id)).toEqual(answerIds("w1"));
	});

	it("recoverOpenExternalTurns announces nothing before an outer commit", () => {
		open("w1");
		const replies: AnswerRow[] = [];
		withTx(db, () => {
			recoverOpenExternalTurns(db, SITE);
			expect(announced).toEqual([]);
			recoverOpenExternalTurns(db, SITE, replies);
		});
		expect(announced).toEqual([]);
		// The first call held no collector, so its answer stays pending and unannounced.
		expect(answerIds("w1")).toHaveLength(1);
	});

	it("recoverOpenExternalTurns with a collector hands the answer to the caller", () => {
		open("w1");
		const replies: AnswerRow[] = [];
		withTx(db, () => {
			recoverOpenExternalTurns(db, SITE, replies);
		});
		expect(announced).toEqual([]);
		expect(replies.map((r) => r.id)).toEqual(answerIds("w1"));
	});

	it("recoverOpenExternalTurns announces after its own commit without an outer transaction", () => {
		open("w1");
		recoverOpenExternalTurns(db, SITE);
		expect(announced).toEqual(answerIds("w1"));
	});
});
