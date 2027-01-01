import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import { insertRow, setChangelogEventBus, withTx } from "../change-log";
import {
	acknowledgeDurableWork,
	claimDurableWorkByIds,
	claimLocalDurableWork,
	insertDurableWork,
	resetProcessingDurableWork,
} from "../durable-work";
import {
	interruptExternalWakeTurn,
	readExternalWakeTurn,
	settleExternalWakeTurn,
} from "../external-wake-turns";
import { endExternalTurn, openExternalTurn } from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// Antigravity piece 13 step 3: the route host's wake-to-turn link (R-ET72, R-ET81,
// R-ET82, R-ET143 to R-ET145).

const SITE = "route-host";
let db: Database;

const EXTERNAL = JSON.stringify({ thread_id: "th1", model: "m", route_id: "r" });

function wake(id: string, payload = EXTERNAL): void {
	insertDurableWork(db, {
		id,
		target_site_id: SITE,
		kind: "notify_wakeup",
		payload,
		idempotency_key: `notify:${id}`,
		source_site: "starter",
	});
}

function claim(): { id: string; claim_token: string } {
	const row = claimLocalDurableWork(db, SITE, "notify_wakeup");
	if (!row?.claim_token) throw new Error("nothing claimed");
	return { id: row.id, claim_token: row.claim_token };
}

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

const TURN = { thread_id: "th1", model_id: "m", route_id: "r", session_id: "s1" };

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("external wake-to-turn link", () => {
	it("is written as claimed in the claim's transaction for an external wake only", () => {
		wake("w1");
		wake("n1", JSON.stringify({ thread_id: "th1", payload: { note: "x" } }));
		claim();
		claim();
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({
			wake_id: "w1",
			thread_id: "th1",
			source_site: "starter",
			state: "claimed",
			turn_id: null,
		});
		expect(readExternalWakeTurn(db, "n1")).toBeNull();
	});

	it("keeps a reclaimed link claimed, with no counter: claimed proves no turn was committed", () => {
		wake("w1");
		claim();
		expect(resetProcessingDurableWork(db, SITE)).toBe(1);
		claim();
		const link = readExternalWakeTurn(db, "w1");
		expect(link?.state).toBe("claimed");
		expect(link).not.toHaveProperty("claim_count");
	});

	it("is written by claimDurableWorkByIds too", () => {
		wake("w1");
		expect(claimDurableWorkByIds(db, ["w1"], SITE)).toHaveLength(1);
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "claimed", thread_id: "th1" });
	});

	it("is not written by claimDurableWorkByIds for a native wake", () => {
		wake("n1", JSON.stringify({ thread_id: "th1", payload: { note: "x" } }));
		expect(claimDurableWorkByIds(db, ["n1"], SITE)).toHaveLength(1);
		expect(readExternalWakeTurn(db, "n1")).toBeNull();
	});

	it("settles refused only from claimed and finished only from open", () => {
		wake("w1");
		const held = claim();
		expect(settleExternalWakeTurn(db, "w1", "finished", "{}")).toBe(false);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("claimed");
		const turnId = openExternalTurn(
			db,
			[{ id: held.id, claimToken: held.claim_token }],
			TURN,
			SITE,
		);
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "open", turn_id: turnId });
		// A refusal never overwrites a running turn's link.
		expect(settleExternalWakeTurn(db, "w1", "refused", '{"kind":"error"}')).toBe(false);
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "open", outcome: null });
		expect(settleExternalWakeTurn(db, "w1", "finished", '{"kind":"result"}')).toBe(true);
		expect(settleExternalWakeTurn(db, "w1", "finished", "{}")).toBe(false);
	});

	it("survives a reseed clearing the synced tables, so a resend starts no second turn", () => {
		thread("th1");
		wake("w1");
		const held = claim();
		const turnId = openExternalTurn(
			db,
			[{ id: held.id, claimToken: held.claim_token }],
			TURN,
			SITE,
		) as string;
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(true);
		// What clearSyncedTables (sync/ws-transport.ts) does: hard-delete every synced row.
		db.exec("BEGIN IMMEDIATE");
		db.run("DELETE FROM threads");
		db.run("DELETE FROM turns");
		db.exec("COMMIT");
		db.run("DELETE FROM durable_work WHERE id = 'w1'");
		wake("w1");
		claim();
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "finished", turn_id: turnId });
	});

	it("survives the consumed inbox row being pruned and the hub resending it", () => {
		wake("w1");
		const first = claim();
		expect(settleExternalWakeTurn(db, "w1", "refused", '{"kind":"error"}')).toBe(true);
		acknowledgeDurableWork(db, first.id, first.claim_token);
		db.run("DELETE FROM durable_work WHERE id = 'w1'");
		wake("w1");
		claim();
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({
			state: "refused",
			outcome: '{"kind":"error"}',
		});
	});

	it("links the turn inside openExternalTurn from the acknowledged work and refuses a start without a claimed link", () => {
		wake("w1");
		const held = claim();
		const work = [{ id: held.id, claimToken: held.claim_token }];
		const turnId = openExternalTurn(db, work, TURN, SITE);
		expect(turnId).not.toBeNull();
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "open", turn_id: turnId });

		wake("w2");
		const second = claim();
		settleExternalWakeTurn(db, "w2", "refused", "{}");
		expect(
			openExternalTurn(db, [{ id: second.id, claimToken: second.claim_token }], TURN, SITE),
		).toBeNull();
		expect(db.query("SELECT claim_state FROM durable_work WHERE id = 'w2'").get()).toEqual({
			claim_state: "processing",
		});
		expect(db.query("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 1 });
	});

	it("links every acknowledged external wake and leaves native work as before", () => {
		wake("w1");
		wake("n1", JSON.stringify({ thread_id: "th1", payload: { note: "x" } }));
		const a = claim();
		const b = claim();
		const turnId = openExternalTurn(
			db,
			[
				{ id: a.id, claimToken: a.claim_token },
				{ id: b.id, claimToken: b.claim_token },
			],
			TURN,
			SITE,
		);
		expect(turnId).not.toBeNull();
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "open", turn_id: turnId });
		expect(readExternalWakeTurn(db, "n1")).toBeNull();
		expect(
			db.query("SELECT COUNT(*) AS n FROM durable_work WHERE claim_state = 'consumed'").get(),
		).toEqual({ n: 2 });
	});

	it("writes nothing when one acknowledged wake's link is no longer claimed", () => {
		wake("w1");
		wake("w2");
		const a = claim();
		const b = claim();
		settleExternalWakeTurn(db, b.id, "refused", "{}");
		const work = [
			{ id: a.id, claimToken: a.claim_token },
			{ id: b.id, claimToken: b.claim_token },
		];
		expect(openExternalTurn(db, work, TURN, SITE)).toBeNull();
		expect(readExternalWakeTurn(db, a.id)).toMatchObject({ state: "claimed", turn_id: null });
		expect(
			db.query("SELECT COUNT(*) AS n FROM durable_work WHERE claim_state = 'processing'").get(),
		).toEqual({ n: 2 });
		expect(db.query("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 0 });
	});

	it("records the outcome in the transaction that ends the turn", () => {
		wake("w1");
		const held = claim();
		const turnId = openExternalTurn(
			db,
			[{ id: held.id, claimToken: held.claim_token }],
			TURN,
			SITE,
		) as string;
		expect(endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE)).toBe(true);
		const link = readExternalWakeTurn(db, "w1");
		expect(link?.state).toBe("finished");
		expect(JSON.parse(link?.outcome ?? "{}")).toMatchObject({
			kind: "result",
			body: { wake_id: "w1", turn_id: turnId, status: "ok" },
		});
	});

	it("interrupts an open turn: aborts the record, notes it in the thread, keeps the answer", () => {
		thread("th1");
		wake("w1");
		const held = claim();
		const turnId = openExternalTurn(
			db,
			[{ id: held.id, claimToken: held.claim_token }],
			TURN,
			SITE,
		) as string;
		const outcome = interruptExternalWakeTurn(db, "w1", SITE);
		expect(outcome).toMatchObject({
			kind: "result",
			body: { wake_id: "w1", turn_id: turnId, status: "interrupted" },
		});
		expect(db.query("SELECT status FROM turns WHERE id = ?").get(turnId)).toEqual({
			status: "aborted",
		});
		expect(
			db
				.query("SELECT COUNT(*) AS n FROM messages WHERE thread_id = 'th1' AND role = 'alert'")
				.get(),
		).toEqual({ n: 1 });
		// The answer is now fixed: a further repeat sends the same outcome.
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(interruptExternalWakeTurn(db, "w1", SITE)).toBeNull();
	});

	it("never interrupts a link that is only claimed", () => {
		wake("w1");
		claim();
		expect(interruptExternalWakeTurn(db, "w1", SITE)).toBeNull();
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("claimed");
	});

	it("inside an outer withTx whose reply throws, leaves no rows and announces nothing", () => {
		thread("th1");
		wake("w1");
		const held = claim();
		const turnId = openExternalTurn(
			db,
			[{ id: held.id, claimToken: held.claim_token }],
			TURN,
			SITE,
		) as string;
		const events: unknown[] = [];
		const bus = new TypedEventEmitter();
		bus.on("changelog:written", (e) => events.push(e));
		setChangelogEventBus(bus);
		try {
			expect(() =>
				withTx(
					db,
					() => {
						interruptExternalWakeTurn(db, "w1", SITE);
						throw new Error("reply failed");
					},
					{ immediate: true },
				),
			).toThrow("reply failed");
		} finally {
			setChangelogEventBus(null);
		}
		expect(events).toHaveLength(0);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
		expect(db.query("SELECT status FROM turns WHERE id = ?").get(turnId)).toEqual({
			status: "open",
		});
		expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
	});

	it("is removed when its thread is deleted", () => {
		thread("th1");
		wake("w1");
		claim();
		db.run("UPDATE threads SET deleted = 1 WHERE id = 'th1'");
		expect(readExternalWakeTurn(db, "w1")).toBeNull();
	});
});
