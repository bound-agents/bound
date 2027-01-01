import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { threadCancelPayloadSchema } from "@bound/shared";
import { claimLocalDurableWork, insertDurableWork } from "../durable-work";
import { readExternalWakeTurn, stopExternalWake } from "../external-wake-turns";
import { endExternalTurn, openExternalTurn } from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// Piece 13 (message-turn gap): a stop that applies only to a wake that has not started.

const SITE = "route-host";
const STARTER = "starter";
let db: Database;
const TURN = { thread_id: "th1", model_id: "m", route_id: "r", session_id: "s1" };

function wake(id: string): void {
	insertDurableWork(db, {
		id,
		target_site_id: SITE,
		kind: "notify_wakeup",
		payload: JSON.stringify({ thread_id: "th1", model: "m", route_id: "r" }),
		idempotency_key: `notify:${id}`,
		source_site: STARTER,
	});
}

function claim(): { id: string; claimToken: string } {
	const row = claimLocalDurableWork(db, SITE, "notify_wakeup");
	if (!row?.claim_token) throw new Error("nothing claimed");
	return { id: row.id, claimToken: row.claim_token };
}

const probe = (wakeId = "w1") =>
	stopExternalWake(db, {
		wakeId,
		threadId: "th1",
		senderSite: STARTER,
		siteId: SITE,
		onlyIfUnstarted: true,
	});

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});
afterEach(() => db.close());

describe("stopExternalWake only if not started", () => {
	it("voids a wake that has not arrived, durably, as a stop does", () => {
		expect(probe()).toEqual({ kind: "confirmed", wake: "void" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		wake("w1");
		expect(openExternalTurn(db, [claim()], TURN, SITE)).toBeNull();
		expect(probe()).toEqual({ kind: "confirmed", wake: "void" });
	});

	it("voids a claimed wake before its turn opens", () => {
		wake("w1");
		const held = claim();
		expect(probe()).toEqual({ kind: "confirmed", wake: "void" });
		expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
	});

	it("leaves an open turn alone and reports it running", () => {
		wake("w1");
		const turnId = openExternalTurn(db, [claim()], TURN, SITE) as string;
		expect(probe()).toEqual({ kind: "running", turnId });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
	});

	it("reports an ended wake as ended, unchanged", () => {
		wake("w1");
		const turnId = openExternalTurn(db, [claim()], TURN, SITE) as string;
		endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE);
		const before = readExternalWakeTurn(db, "w1");
		expect(probe()).toEqual({ kind: "confirmed", wake: "ended" });
		expect(readExternalWakeTurn(db, "w1")).toEqual(before);
	});

	it("reports a wake refused at claim as refused, unchanged", () => {
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at) VALUES ('w1', 'th1', ?, 'refused', ?, 'x', 'x')",
			[
				STARTER,
				JSON.stringify({ kind: "error", body: { error: "stale", code: "external_wake_refused" } }),
			],
		);
		expect(probe()).toEqual({ kind: "confirmed", wake: "refused" });
	});

	it("a plain stop keeps its answer shape", () => {
		expect(
			stopExternalWake(db, { wakeId: "w1", threadId: "th1", senderSite: STARTER, siteId: SITE }),
		).toEqual({ kind: "confirmed" });
	});

	it("the thread_cancel payload carries the field", () => {
		const parsed = threadCancelPayloadSchema.parse({
			cancel_id: "c",
			thread_id: "th1",
			wake_id: "w1",
			only_if_unstarted: true,
			deadline: new Date().toISOString(),
		});
		expect(parsed.only_if_unstarted).toBe(true);
	});
});
