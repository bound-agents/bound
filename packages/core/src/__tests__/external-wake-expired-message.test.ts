import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertDurableWork } from "../durable-work";
import {
	consumeExternalWakeAnswers,
	ExternalWakeMessageSweep,
	type ExternalWakeUnstartedProbe,
} from "../external-wake-answers";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { externalTurnInterruptedNoticeId } from "../external-wake-turns";
import { createCoreTestDb } from "./test-database";

// Piece 13 (message-turn gap): an accepted message turn whose wake expired on the hub is
// settled only when its route host confirms the wake never started.

const SELF = "A";
const ROUTE = "route-host";
const EVERY = 1_000;
let db: Database;
const logger = { warn: () => {} };

beforeEach(() => {
	db = createCoreTestDb();
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
	);
});

const queue = (
	expiresAt: string | null,
	{ id = "wake-1", route = ROUTE, kind = "message" as "message" | "task" } = {},
) => {
	expect(
		queueExternalWake(
			db,
			{
				id,
				target_site_id: route,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1" }),
				idempotency_key: `notify:${id}`,
				expires_at: expiresAt,
			},
			{ thread_id: "t-1", turn_kind: kind, owner_id: kind === "task" ? "task-1" : null },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	db.run("DELETE FROM durable_work WHERE id = ?", [id]);
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [id]);
};

const PAST = new Date(Date.now() - 60_000).toISOString();
const DAYS_AGO = new Date(Date.now() - 5 * 86_400_000).toISOString();
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

/** A probe whose answers the test releases; records every call. */
function probeStub() {
	const calls: Array<{ wakeId: string; routeSiteId: string | null; threadId: string }> = [];
	const pending: Array<(answer: Awaited<ReturnType<ExternalWakeUnstartedProbe>>) => void> = [];
	const probe: ExternalWakeUnstartedProbe = (target) => {
		calls.push(target);
		return new Promise((resolve) => pending.push(resolve));
	};
	const answer = (value: Awaited<ReturnType<ExternalWakeUnstartedProbe>>) =>
		pending.shift()?.(value);
	return { calls, pending, probe, answer };
}

async function waitFor(check: () => boolean, ms = 2_000): Promise<void> {
	const until = Date.now() + ms;
	while (!check()) {
		if (Date.now() > until) throw new Error("condition not met");
		await new Promise((r) => setTimeout(r, 2));
	}
}

const state = (id = "wake-1") => readExternalWakeSend(db, id)?.state;
const notices = () =>
	db.query("SELECT id FROM messages WHERE thread_id = 't-1' AND role = 'alert'").all() as Array<{
		id: string;
	}>;

const sweepWith = (probe: ExternalWakeUnstartedProbe | null, siteId = SELF) =>
	new ExternalWakeMessageSweep(db, siteId, logger, undefined, {
		probe: () => probe,
		probeEveryMs: EVERY,
	});

describe("message sweep: expired accepted message turns", () => {
	it("a confirmed void settles interrupted with the one R-ET168 notice", async () => {
		queue(PAST);
		const s = probeStub();
		const sweep = sweepWith(s.probe);
		const now = Date.now();
		sweep.run(now);
		expect(s.calls).toEqual([{ wakeId: "wake-1", routeSiteId: ROUTE, threadId: "t-1" }]);
		s.answer("void");
		await waitFor(() => state() === "interrupted");
		expect(notices()).toEqual([{ id: externalTurnInterruptedNoticeId("wake-1") }]);
		sweep.run(now + EVERY);
		expect(s.calls).toHaveLength(1);
	});

	it("a pending answer is consumed before a void is acted on: the answer wins", async () => {
		queue(PAST);
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		insertDurableWork(db, {
			id: "answer-1",
			target_site_id: SELF,
			kind: "result",
			payload: JSON.stringify({ wake_id: "wake-1", turn_id: "turn-1", status: "ok" }),
			idempotency_key: "response:wake-1:answer-1",
			ref_id: "wake-1",
			source_site: ROUTE,
		});
		s.answer("void");
		await waitFor(() => state() !== "accepted");
		expect(state()).toBe("result_received");
		expect(notices()).toEqual([]);
	});

	it("running, ended, refused, unreachable or a throw change nothing; asked again later", async () => {
		queue(PAST);
		const s = probeStub();
		const sweep = sweepWith(s.probe);
		const t = Date.now();
		for (const [i, answer] of (["running", "ended", "refused", null] as const).entries()) {
			sweep.run(t + i * EVERY);
			expect(s.calls).toHaveLength(i + 1);
			s.answer(answer);
			await waitFor(() => s.pending.length === 0);
			await new Promise((r) => setTimeout(r, 0));
			expect(state()).toBe("accepted");
		}
		const thrower = sweepWith(() => Promise.reject(new Error("boom")));
		thrower.run(t);
		await new Promise((r) => setTimeout(r, 5));
		expect(state()).toBe("accepted");
		expect(notices()).toEqual([]);
	});

	it("at most one request in flight per wake, and no faster than the rate", async () => {
		queue(PAST);
		const s = probeStub();
		const sweep = sweepWith(s.probe);
		const t = Date.now();
		sweep.run(t);
		sweep.run(t + 5 * EVERY);
		expect(s.calls).toHaveLength(1);
		s.answer("running");
		await waitFor(() => s.pending.length === 0);
		await new Promise((r) => setTimeout(r, 0));
		sweep.run(t + 5 * EVERY + 1);
		expect(s.calls).toHaveLength(2);
		sweep.run(t + 5 * EVERY + 2);
		expect(s.calls).toHaveLength(2);
		// Answered and idle again: the rate alone holds the next question back.
		s.answer("running");
		await waitFor(() => s.pending.length === 0);
		await new Promise((r) => setTimeout(r, 0));
		sweep.run(t + 5 * EVERY + 3);
		expect(s.calls).toHaveLength(2);
		sweep.run(t + 6 * EVERY + 1);
		expect(s.calls).toHaveLength(3);
	});

	it("never interrupts by age alone: a turn running for days on a live host stays", async () => {
		queue(DAYS_AGO);
		const s = probeStub();
		const sweep = sweepWith(s.probe);
		const t = Date.now();
		for (let i = 0; i < 5; i++) {
			sweep.run(t + i * EVERY);
			s.answer("running");
			await waitFor(() => s.pending.length === 0);
			await new Promise((r) => setTimeout(r, 0));
		}
		expect(s.calls).toHaveLength(5);
		sweepWith(null).run(t + 10 * EVERY);
		expect(state()).toBe("accepted");
		expect(notices()).toEqual([]);
	});

	it("asks nothing for an unexpired wake, a wake with no expiry, or a task turn", () => {
		queue(FUTURE);
		queue(null, { id: "wake-2" });
		queue(PAST, { id: "wake-3", kind: "task" });
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		expect(s.calls).toEqual([]);
	});

	it("a route host that is this host is asked the same way", async () => {
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
			[SELF, SELF, new Date().toISOString()],
		);
		queue(PAST, { route: SELF });
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		expect(s.calls[0]?.routeSiteId).toBe(SELF);
		s.answer("void");
		await waitFor(() => state() === "interrupted");
	});

	it("a restart between the request and its answer asks again; the late first answer is harmless", async () => {
		queue(PAST);
		const first = probeStub();
		sweepWith(first.probe).run(Date.now());
		// Restart: a new sweep with no memory of the request in flight.
		const second = probeStub();
		sweepWith(second.probe).run(Date.now());
		expect(second.calls).toHaveLength(1);
		second.answer("void");
		await waitFor(() => state() === "interrupted");
		first.answer("void");
		await new Promise((r) => setTimeout(r, 5));
		expect(notices()).toHaveLength(1);
	});

	// Item 2: the route host's repeated answer is accepted as usual: one settlement, no notice.
	const answerRow = (id = "answer-1") =>
		insertDurableWork(db, {
			id,
			target_site_id: SELF,
			kind: "result",
			payload: JSON.stringify({ wake_id: "wake-1", turn_id: "turn-1", status: "ok" }),
			idempotency_key: "response:wake-1",
			ref_id: "wake-1",
			source_site: ROUTE,
		});

	it("a lost answer written again after `ended` settles once with no notice", async () => {
		queue(PAST);
		const s = probeStub();
		const sweep = sweepWith(s.probe);
		const t = Date.now();
		sweep.run(t);
		s.answer("ended");
		await waitFor(() => s.pending.length === 0);
		await new Promise((r) => setTimeout(r, 0));
		expect(state()).toBe("accepted");
		answerRow();
		expect(consumeExternalWakeAnswers(db, SELF, logger)).toHaveLength(1);
		expect(state()).toBe("result_received");
		sweep.run(t + 2 * EVERY);
		expect(s.calls).toHaveLength(1);
		expect(notices()).toEqual([]);
	});

	it("item 1: a dead-lettered copy under the old key fences nothing; the new answer settles once", async () => {
		queue(PAST);
		answerRow();
		db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'expired' WHERE id = 'answer-1'",
		);
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		// The route host's new answer, under the question's own key, arrives before `ended`.
		expect(
			insertDurableWork(db, {
				id: "answer-2",
				target_site_id: SELF,
				kind: "result",
				payload: JSON.stringify({ wake_id: "wake-1", turn_id: "turn-1", status: "ok" }),
				idempotency_key: "response:wake-1:q-1",
				ref_id: "wake-1",
				source_site: ROUTE,
			}),
		).toBe(true);
		s.answer("ended");
		await waitFor(() => state() !== "accepted");
		expect(state()).toBe("result_received");
		expect(notices()).toEqual([]);
		expect(db.query("SELECT id, claim_state FROM durable_work ORDER BY id").all()).toEqual([
			{ id: "answer-1", claim_state: "dead_letter" },
			{ id: "answer-2", claim_state: "consumed" },
		]);
	});

	it("item 2: a live answer plus a replacement settle once, no notice, both rows consumed", () => {
		queue(PAST);
		answerRow();
		insertDurableWork(db, {
			id: "answer-2",
			target_site_id: SELF,
			kind: "result",
			payload: JSON.stringify({ wake_id: "wake-1", turn_id: "turn-1", status: "ok" }),
			idempotency_key: "response:wake-1:q-1",
			ref_id: "wake-1",
			source_site: ROUTE,
		});
		const taken = consumeExternalWakeAnswers(db, SELF, logger);
		expect(taken.filter((a) => a.accepted)).toHaveLength(1);
		expect(state()).toBe("result_received");
		expect(notices()).toEqual([]);
		expect(db.query("SELECT DISTINCT claim_state FROM durable_work").all()).toEqual([
			{ claim_state: "consumed" },
		]);
	});

	it("an answer arriving while the question is in flight settles once; `refused` adds nothing", async () => {
		queue(PAST);
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		answerRow();
		s.answer("refused");
		await waitFor(() => state() !== "accepted");
		expect(state()).toBe("result_received");
		expect(consumeExternalWakeAnswers(db, SELF, logger)).toEqual([]);
		expect(notices()).toEqual([]);
	});

	it("item 3: a thread soft-deleted here drops the accepted record; nothing is asked, no notice", () => {
		queue(PAST);
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't-1'");
		expect(state()).toBeUndefined();
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		expect(s.calls).toEqual([]);
		expect(notices()).toEqual([]);
	});

	it("asks nothing for an expired record still `sending`", () => {
		queue(PAST);
		db.run("UPDATE external_wake_sends SET state = 'sending' WHERE wake_id = 'wake-1'");
		const s = probeStub();
		sweepWith(s.probe).run(Date.now());
		expect(s.calls).toEqual([]);
	});
});
