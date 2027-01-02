/** Restart recovery (#940), operator redrive, unknown-kind claims and insert events. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import {
	claimLocalDurableWork,
	claimLocalDurableWorkOutsideKinds,
	deadLetterDurableWork,
	deadLetterExpiredDurableWork,
	discardUnfinishedTaskFires,
	emitDurableWorkWritten,
	hasConsumedDurableWork,
	InvalidDurableWorkRowError,
	insertDurableWork,
	pruneConsumedDurableWork,
	redriveTransferringDurableWork,
	releaseProcessingIntakeDurableWork,
	reopenConsumedIntakeDurableWork,
	reopenExpiredDurableWork,
	setDurableWorkEventBus,
	TRANSFER_EXHAUSTED_LAST_ERROR,
} from "../durable-work";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

const HERE = "site-here";
const PEER = "site-peer";
const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";
const T3 = "2026-01-01T00:00:03.000Z";

let db: Database;
beforeEach(() => {
	db = createCoreTestDb();
});
afterEach(() => {
	setDurableWorkEventBus(null);
	db.close();
});

function seed(
	id: string,
	options: {
		kind?: string;
		target?: string;
		ref?: string;
		expiresAt?: string;
		state?: string;
		consumedAt?: string;
		attempts?: number;
	} = {},
): void {
	insertDurableWork(db, {
		id,
		target_site_id: options.target ?? HERE,
		kind: options.kind ?? "task_fire",
		payload: "{}",
		idempotency_key: `key:${id}`,
		ref_id: options.ref ?? null,
		expires_at: options.expiresAt ?? null,
	});
	const claimed = options.state === "processing" || options.state === "transferring";
	db.run(
		`UPDATE durable_work SET claim_state = ?, consumed_at = ?, attempt_count = ?,
		 claim_token = ?, claimed_at = ? WHERE id = ?`,
		[
			options.state ?? "pending",
			options.consumedAt ?? null,
			options.attempts ?? 0,
			claimed ? "token" : null,
			claimed ? T1 : null,
			id,
		],
	);
}
const state = (id: string) => getDurableWork(db, id)?.claim_state ?? null;

describe("discardUnfinishedTaskFires", () => {
	it("drops queued, claimed and expired firings, so the same firing can be queued again", () => {
		seed("queued");
		seed("claimed", { state: "processing" });
		seed("expired", { expiresAt: T1 });
		expect(deadLetterExpiredDurableWork(db, T2)).toBe(1);

		expect(discardUnfinishedTaskFires(db, HERE)).toBe(3);

		for (const id of ["queued", "claimed", "expired"]) {
			expect(state(id)).toBeNull();
			seed(id);
			expect(state(id)).toBe("pending");
		}
	});

	it("keeps finished and failed firings, other kinds and other hosts' firings", () => {
		seed("consumed", { state: "consumed", consumedAt: T1 });
		seed("failed");
		deadLetterDurableWork(db, "failed", "handler threw", T1);
		seed("intake", { kind: "rss_intake" });
		seed("peer", { target: PEER });

		expect(discardUnfinishedTaskFires(db, HERE)).toBe(0);
		expect(["consumed", "failed", "intake", "peer"].map(state)).toEqual([
			"consumed",
			"dead_letter",
			"pending",
			"pending",
		]);
	});
});

describe("releaseProcessingIntakeDurableWork", () => {
	it("releases only this host's claimed intake, without the dead process's claim", () => {
		seed("intake", { kind: "webhook_intake", state: "processing" });
		seed("peer", { kind: "webhook_intake", state: "processing", target: PEER });
		seed("tool", { kind: "client_tool", state: "processing" });
		seed("done", { kind: "webhook_intake", state: "consumed", consumedAt: T1 });

		expect(releaseProcessingIntakeDurableWork(db, HERE)).toBe(1);

		expect(getDurableWork(db, "intake")).toMatchObject({
			claim_state: "pending",
			claim_token: null,
			claimed_at: null,
		});
		expect(["peer", "tool", "done"].map(state)).toEqual(["processing", "processing", "consumed"]);
	});
});

describe("reopenConsumedIntakeDurableWork", () => {
	it("reopens what the interrupted run consumed, from its start onwards", () => {
		const intake = { kind: "connector_intake", ref: "thread", state: "consumed" };
		seed("before", { ...intake, consumedAt: T1 });
		seed("at-start", { ...intake, consumedAt: T2 });
		seed("after", { ...intake, consumedAt: T3 });
		seed("other-thread", { ...intake, ref: "other", consumedAt: T3 });
		seed("peer", { ...intake, target: PEER, consumedAt: T3 });
		seed("firing", { ...intake, kind: "task_fire", consumedAt: T3 });

		expect(reopenConsumedIntakeDurableWork(db, HERE, "thread", T2)).toBe(2);

		expect(getDurableWork(db, "at-start")).toMatchObject({
			claim_state: "pending",
			consumed_at: null,
		});
		expect(state("after")).toBe("pending");
		for (const id of ["before", "other-thread", "peer", "firing"]) {
			expect(state(id)).toBe("consumed");
		}
	});
});

describe("pruneConsumedDurableWork", () => {
	it("keeps what a held event task consumed in its current run, past the retention (#943)", () => {
		db.run(
			`INSERT INTO tasks (id, type, status, trigger_spec, thread_id, claimed_by, claimed_at, created_at, modified_at)
			 VALUES ('task', 'event', 'running', 'webhook:x', 'thread', ?, ?, ?, ?)`,
			[HERE, T2, T1, T2],
		);
		const intake = { kind: "webhook_intake", ref: "thread", state: "consumed" };
		seed("earlier-run", { ...intake, consumedAt: T1 });
		seed("at-start", { ...intake, consumedAt: T2 });
		seed("mid-run", { ...intake, consumedAt: T3 });
		seed("peer", { ...intake, target: PEER, consumedAt: T3 });
		seed("other-thread", { ...intake, ref: "other", consumedAt: T3 });
		seed("firing", { ...intake, kind: "task_fire", consumedAt: T3 });
		const far = "9999-01-01T00:00:00.000Z";

		expect(pruneConsumedDurableWork(db, far, far)).toBe(4);
		expect(["at-start", "mid-run"].map(state)).toEqual(["consumed", "consumed"]);

		// Once the run ends, the rows age out like any other.
		db.run("UPDATE tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL");
		expect(pruneConsumedDurableWork(db, far, far)).toBe(2);
	});
});

describe("reopenExpiredDurableWork", () => {
	it("queues an expired row again with a new deadline", () => {
		seed("fire", { expiresAt: T1 });
		deadLetterExpiredDurableWork(db, T2);

		expect(reopenExpiredDurableWork(db, "task_fire", "key:fire", T3)).toBe(true);
		expect(getDurableWork(db, "fire")).toMatchObject({
			claim_state: "pending",
			last_error: null,
			dead_lettered_at: null,
			expires_at: T3,
		});
		expect(claimLocalDurableWork(db, HERE, "task_fire")?.id).toBe("fire");
	});

	it("leaves rows that failed, are still queued, or have another kind or key", () => {
		seed("failed");
		deadLetterDurableWork(db, "failed", "handler threw", T1);
		seed("queued");
		seed("expired", { expiresAt: T1 });
		deadLetterExpiredDurableWork(db, T2);

		expect(reopenExpiredDurableWork(db, "task_fire", "key:failed", T3)).toBe(false);
		expect(reopenExpiredDurableWork(db, "task_fire", "key:queued", T3)).toBe(false);
		expect(reopenExpiredDurableWork(db, "rss_intake", "key:expired", T3)).toBe(false);
		expect(reopenExpiredDurableWork(db, "task_fire", "key:absent", T3)).toBe(false);
		expect(getDurableWork(db, "failed")?.last_error).toBe("handler threw");
		expect(getDurableWork(db, "queued")?.expires_at).toBeNull();
		expect(state("expired")).toBe("dead_letter");
	});
});

describe("hasConsumedDurableWork", () => {
	it("is true only for this host's consumed row of that kind and key", () => {
		seed("done", { state: "consumed", consumedAt: T1 });
		seed("queued");
		seed("peer", { state: "consumed", consumedAt: T1, target: PEER });

		expect(hasConsumedDurableWork(db, HERE, "task_fire", "key:done")).toBe(true);
		expect(hasConsumedDurableWork(db, HERE, "rss_intake", "key:done")).toBe(false);
		expect(hasConsumedDurableWork(db, HERE, "task_fire", "key:queued")).toBe(false);
		expect(hasConsumedDurableWork(db, HERE, "task_fire", "key:peer")).toBe(false);
		expect(hasConsumedDurableWork(db, PEER, "task_fire", "key:peer")).toBe(true);
	});
});

describe("redriveTransferringDurableWork", () => {
	it("queues a stuck transfer again and charges the attempt", () => {
		seed("stuck", { target: PEER, state: "transferring", attempts: 1 });
		expect(redriveTransferringDurableWork(db, "stuck", 3, T2)).toBe("requeued");
		expect(getDurableWork(db, "stuck")).toMatchObject({
			claim_state: "pending",
			claim_token: null,
			claimed_at: null,
			attempt_count: 2,
		});
	});

	it("dead-letters a transfer that has used its attempts", () => {
		seed("spent", { target: PEER, state: "transferring", attempts: 3 });
		expect(redriveTransferringDurableWork(db, "spent", 3, T2)).toBe("dead_lettered");
		expect(getDurableWork(db, "spent")).toMatchObject({
			claim_state: "dead_letter",
			last_error: TRANSFER_EXHAUSTED_LAST_ERROR,
			dead_lettered_at: T2,
			attempt_count: 3,
		});
	});

	it("does nothing to a row that is no longer transferring", () => {
		seed("done", { target: PEER, state: "consumed", consumedAt: T1 });
		expect(redriveTransferringDurableWork(db, "done", 3, T2)).toBe("not_transferring");
		expect(state("done")).toBe("consumed");
	});
});

describe("claimLocalDurableWorkOutsideKinds", () => {
	it("claims only this host's pending rows of kinds the caller does not know", () => {
		seed("known", { kind: "client_tool" });
		seed("peer", { kind: "future_kind", target: PEER });
		expect(claimLocalDurableWorkOutsideKinds(db, HERE, ["client_tool"])).toBeNull();

		seed("future", { kind: "future_kind" });
		const claim = claimLocalDurableWorkOutsideKinds(db, HERE, ["client_tool"]);
		expect(claim).toMatchObject({ id: "future", claim_state: "processing", attempt_count: 1 });
		expect(getDurableWork(db, "future")).toMatchObject({
			claim_state: "processing",
			claim_token: claim?.claim_token,
			attempt_count: 1,
		});
		expect(claimLocalDurableWorkOutsideKinds(db, HERE, ["client_tool"])).toBeNull();
		expect(["known", "peer"].map(state)).toEqual(["pending", "pending"]);
	});

	it("claims any kind when the caller knows none", () => {
		seed("known", { kind: "client_tool" });
		expect(claimLocalDurableWorkOutsideKinds(db, HERE, [])?.id).toBe("known");
	});
});

describe("claim failure", () => {
	it("rolls back and rethrows, leaving the row claimable", () => {
		seed("row", { kind: "future_kind" });
		db.run(`CREATE TRIGGER refuse BEFORE UPDATE ON durable_work
			BEGIN SELECT RAISE(ABORT, 'refused'); END`);
		expect(() => claimLocalDurableWork(db, HERE)).toThrow("refused");
		expect(() => claimLocalDurableWorkOutsideKinds(db, HERE, [])).toThrow("refused");
		expect(db.inTransaction).toBe(false);

		db.run("DROP TRIGGER refuse");
		expect(claimLocalDurableWork(db, HERE)?.id).toBe("row");
	});
});

describe("durable_work:written", () => {
	const row = (id: string, payload = "{}") => ({
		id,
		target_site_id: PEER,
		kind: "client_tool",
		payload,
		idempotency_key: `key:${id}`,
	});

	it("announces new rows once, and rows from a transaction only when told to", () => {
		const seen: Array<{ id: string; target_site_id: string }> = [];
		const bus = new TypedEventEmitter();
		bus.on("durable_work:written", (event) => seen.push(event));
		setDurableWorkEventBus(bus);

		expect(insertDurableWork(db, row("a"))).toBe(true);
		expect(insertDurableWork(db, row("a"))).toBe(false);
		expect(seen).toEqual([{ id: "a", target_site_id: PEER }]);

		db.transaction(() => insertDurableWork(db, row("b")))();
		expect(seen).toHaveLength(1);
		emitDurableWorkWritten([row("b")]);
		expect(seen.slice(1)).toEqual([{ id: "b", target_site_id: PEER }]);

		setDurableWorkEventBus(null);
		emitDurableWorkWritten([row("b")]);
		expect(seen).toHaveLength(2);
	});

	it.each(["", "{not json"])("rejects the payload %p without storing it", (payload) => {
		expect(() => insertDurableWork(db, row("bad", payload))).toThrow(InvalidDurableWorkRowError);
		expect(state("bad")).toBeNull();
	});
});
