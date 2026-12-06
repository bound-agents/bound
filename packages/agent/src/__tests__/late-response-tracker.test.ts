import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertDurableWork } from "@bound/core";
import { createLateResponseTracker, type ScalarResponseOutcome } from "../relay-await-helpers";

const SELF = "site-self";

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

function insertResult(refId: string, stdout: string): string {
	const id = `result-${refId}`;
	insertDurableWork(db, {
		id,
		target_site_id: SELF,
		kind: "result",
		payload: JSON.stringify({ stdout, stderr: "", exit_code: 0, execution_ms: 1 }),
		idempotency_key: `response:${refId}`,
		ref_id: refId,
		source_site: "site-peer",
		expires_at: new Date(Date.now() + 60_000).toISOString(),
	});
	return id;
}

function claimState(id: string): string | undefined {
	return (
		db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as {
			claim_state: string;
		} | null
	)?.claim_state;
}

describe("createLateResponseTracker", () => {
	it("claims, acks, and delivers a response that lands after tracking starts", () => {
		let now = 0;
		const tracker = createLateResponseTracker({ db, siteId: SELF }, { now: () => now });
		const outcomes: ScalarResponseOutcome[] = [];
		tracker.track("req-1", { deadline: 10_000, onSettled: (o) => outcomes.push(o) });
		tracker.poll();
		expect(outcomes).toEqual([]);
		const id = insertResult("req-1", JSON.stringify({ routes: [] }));
		now = 5_000;
		tracker.poll();
		expect(outcomes).toEqual([{ ok: true, value: { routes: [] } }]);
		expect(claimState(id)).toBe("consumed");
		expect(tracker.size()).toBe(0);
		tracker.stop();
	});

	it("forgets an id once its deadline passes and leaves a later row alone", () => {
		let now = 0;
		const tracker = createLateResponseTracker({ db, siteId: SELF }, { now: () => now });
		let settled = 0;
		tracker.track("req-2", { deadline: 1_000, onSettled: () => settled++ });
		now = 1_000;
		tracker.poll();
		expect(tracker.size()).toBe(0);
		const id = insertResult("req-2", "{}");
		tracker.poll();
		expect(settled).toBe(0);
		expect(claimState(id)).toBe("pending");
		tracker.stop();
	});

	it("reports a remote error row as a failed outcome and still consumes it", () => {
		const tracker = createLateResponseTracker({ db, siteId: SELF });
		const outcomes: ScalarResponseOutcome[] = [];
		tracker.track("req-3", { deadline: Date.now() + 10_000, onSettled: (o) => outcomes.push(o) });
		insertDurableWork(db, {
			id: "err-req-3",
			target_site_id: SELF,
			kind: "error",
			payload: JSON.stringify({ error: "no handler" }),
			idempotency_key: "response:req-3",
			ref_id: "req-3",
			source_site: "site-peer",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		});
		tracker.poll();
		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]?.ok).toBe(false);
		expect(claimState("err-req-3")).toBe("consumed");
		tracker.stop();
	});
});
