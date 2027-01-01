import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import { withTx } from "../change-log";
import { claimLocalDurableWork, insertDurableWork, setDurableWorkEventBus } from "../durable-work";
import {
	answerExternalWake,
	EXTERNAL_WAKE_ANSWER_TTL_MS,
	readExternalWakeTurn,
	refuseErasedExternalWake,
} from "../external-wake-turns";
import { createCoreTestDb } from "./test-database";

// Antigravity piece 13 step 6 item 2: one helper settles a link and writes its single
// answer (R-ET72, R-ET82), in one transaction, announced after the commit.

const SITE = "route-host";
const NOW = "2027-01-01T00:00:00.000Z";
let db: Database;

function claimedLink(id: string): void {
	insertDurableWork(db, {
		id,
		target_site_id: SITE,
		kind: "notify_wakeup",
		payload: JSON.stringify({ thread_id: "th1", model: "m", route_id: "r" }),
		idempotency_key: `notify:${id}`,
		source_site: "starter",
	});
	claimLocalDurableWork(db, SITE, "notify_wakeup");
}

function replies(
	wakeId: string,
): Array<{ kind: string; payload: string; expires_at: string; target_site_id: string }> {
	return db
		.query<{ kind: string; payload: string; expires_at: string; target_site_id: string }, [string]>(
			"SELECT kind, payload, expires_at, target_site_id FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error')",
		)
		.all(wakeId);
}

const REFUSAL = {
	kind: "error" as const,
	body: { error: "x", retriable: false, code: "external_wake_refused" },
};

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	setDurableWorkEventBus(null);
	db.close();
});

describe("answerExternalWake", () => {
	it("settles the link and writes one answer to the starting host, with the same fields", () => {
		claimedLink("w1");
		const answered = answerExternalWake(db, {
			wakeId: "w1",
			state: "refused",
			outcome: REFUSAL,
			siteId: SITE,
			now: NOW,
		});
		expect(answered).not.toBeNull();
		const link = readExternalWakeTurn(db, "w1");
		expect(link?.state).toBe("refused");
		expect(JSON.parse(link?.outcome ?? "{}")).toEqual(REFUSAL);
		const rows = replies("w1");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.kind).toBe("error");
		expect(rows[0]?.target_site_id).toBe("starter");
		expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual(REFUSAL.body);
	});

	it("gives the answer an expiry that outlasts a starting host down for hours", () => {
		claimedLink("w1");
		answerExternalWake(db, {
			wakeId: "w1",
			state: "refused",
			outcome: REFUSAL,
			siteId: SITE,
			now: NOW,
		});
		const expires = Date.parse(replies("w1")[0]?.expires_at ?? "");
		expect(expires - Date.parse(NOW)).toBe(EXTERNAL_WAKE_ANSWER_TTL_MS);
		expect(EXTERNAL_WAKE_ANSWER_TTL_MS).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
	});

	it("writes nothing when the link cannot take the outcome, so a link is answered once", () => {
		claimedLink("w1");
		answerExternalWake(db, {
			wakeId: "w1",
			state: "refused",
			outcome: REFUSAL,
			siteId: SITE,
			now: NOW,
		});
		const second = answerExternalWake(db, {
			wakeId: "w1",
			state: "refused",
			outcome: { kind: "error", body: { other: true } },
			siteId: SITE,
			now: NOW,
		});
		expect(second).toBeNull();
		expect(replies("w1")).toHaveLength(1);
		expect(JSON.parse(readExternalWakeTurn(db, "w1")?.outcome ?? "{}")).toEqual(REFUSAL);
	});

	it("leaves the link unchanged when the answer cannot be written", () => {
		claimedLink("w1");
		expect(() =>
			answerExternalWake(db, {
				wakeId: "w1",
				state: "refused",
				outcome: REFUSAL,
				siteId: SITE,
				now: NOW,
				write: () => {
					throw new Error("write failed");
				},
			}),
		).toThrow("write failed");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("claimed");
	});

	it("announces the answer only after the commit, and not inside a caller's transaction", () => {
		const seen: boolean[] = [];
		const bus = new TypedEventEmitter();
		bus.on("durable_work:written", () => seen.push(db.inTransaction));
		claimedLink("w1");
		claimedLink("w2");
		setDurableWorkEventBus(bus);
		answerExternalWake(db, {
			wakeId: "w1",
			state: "refused",
			outcome: REFUSAL,
			siteId: SITE,
			now: NOW,
		});
		expect(seen).toEqual([false]);
		const inner = withTx(
			db,
			() =>
				answerExternalWake(db, {
					wakeId: "w2",
					state: "refused",
					outcome: REFUSAL,
					siteId: SITE,
					now: NOW,
				}),
			{ immediate: true },
		);
		expect(seen).toEqual([false]);
		expect(inner?.reply).not.toBeNull();
	});

	it("is used by the erasure refusal, whose answer gets the same expiry", () => {
		claimedLink("w1");
		const row = db
			.query<{ id: string; payload: string; source_site: string | null }, []>(
				"SELECT id, payload, source_site FROM durable_work WHERE id = 'w1'",
			)
			.get();
		if (!row) throw new Error("no row");
		refuseErasedExternalWake(db, row, SITE, NOW);
		const rows = replies("w1");
		expect(rows).toHaveLength(1);
		expect(Date.parse(rows[0]?.expires_at ?? "") - Date.parse(NOW)).toBe(
			EXTERNAL_WAKE_ANSWER_TTL_MS,
		);
	});
});
