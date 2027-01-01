import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import {
	cancelQueuedWork,
	claimPending,
	enqueueNotification,
	hasPending,
	holdNotificationForExternalTurn,
} from "../dispatch";
import {
	deadLetterDurableWork,
	deadLetterExpiredDurableWork,
	insertDurableWork,
	setDurableWorkEventBus,
} from "../durable-work";
import {
	findRunningExternalWakeForThread,
	setExternalTurnReleaseHook,
	settleExternalWakeTurn,
	stopExternalWake,
} from "../external-wake-turns";
import { recoverOpenExternalTurns } from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// Piece 13 (R-ET74, R-ET157): a notification held on the route host for a running
// external turn starts no native turn; once the turn's link is settled it is ordinary work.
describe("notifications held for a running external turn", () => {
	let db: Database;
	const thread = "th-held";

	const openLink = () =>
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at) VALUES ('w-1', ?, 'start', 'open', 't-1', 'x')",
			[thread],
		);
	const settle = () =>
		db.run("UPDATE external_wake_turns SET state = 'finished' WHERE wake_id = 'w-1'");

	beforeEach(() => {
		db = createCoreTestDb({ metrics: true });
	});
	afterEach(() => db.close());

	it("finds the running wake only while its link is open", () => {
		expect(findRunningExternalWakeForThread(db, thread)).toBeNull();
		openLink();
		expect(findRunningExternalWakeForThread(db, thread)).toBe("w-1");
		expect(findRunningExternalWakeForThread(db, "other")).toBeNull();
		settle();
		expect(findRunningExternalWakeForThread(db, thread)).toBeNull();
	});

	it("a held notification starts no turn while the external turn runs", () => {
		openLink();
		expect(holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1")).toBe(
			true,
		);
		expect(hasPending(db, thread)).toBe(false);
		expect(claimPending(db, thread, "c")).toHaveLength(0);
		// A resend under the same key adds nothing.
		expect(holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1")).toBe(
			false,
		);
	});

	it("R-ET157: once the turn's link settles the held notification starts a new turn", () => {
		openLink();
		holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
		settle();
		expect(hasPending(db, thread)).toBe(true);
		const claimed = claimPending(db, thread, "c");
		expect(claimed).toHaveLength(1);
		expect(JSON.parse(claimed[0]?.event_payload ?? "{}")).toEqual({ note: "n" });
	});

	it("M1: a local notification is held too while an open link holds the thread", () => {
		openLink();
		enqueueNotification(db, thread, { note: "plain" });
		expect(hasPending(db, thread)).toBe(false);
		expect(claimPending(db, thread, "c")).toHaveLength(0);
		const held = db
			.query(
				"SELECT json_extract(payload, '$.after_external_turn') AS w FROM durable_work WHERE kind = 'dispatch_message'",
			)
			.all();
		expect(held).toEqual([{ w: "w-1" }]);
		settle();
		expect(claimPending(db, thread, "c")).toHaveLength(1);
	});

	it("a local notification on another thread is not held", () => {
		openLink();
		enqueueNotification(db, "other", { note: "plain" });
		expect(hasPending(db, "other")).toBe(true);
	});

	it("S2: a cancel marks a held notification to wait for the next turn (#993)", () => {
		openLink();
		holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
		cancelQueuedWork(db, thread);
		const row = db
			.query(
				"SELECT json_extract(payload, '$.after_cancel') AS c FROM durable_work WHERE kind = 'dispatch_message'",
			)
			.get() as { c: number | null };
		expect(row.c).toBe(1);
		settle();
		expect(hasPending(db, thread)).toBe(false);
	});

	// A claimed link: the wake's inbox row is being handled and its turn may start next.
	const claimedLink = (claimState: string) => {
		insertDurableWork(db, {
			id: "w-c",
			target_site_id: "route",
			kind: "notify_wakeup",
			payload: "{}",
			idempotency_key: "wake:w-c",
		});
		db.run("UPDATE durable_work SET claim_state = ? WHERE id = 'w-c'", [claimState]);
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at) VALUES ('w-c', ?, 'start', 'claimed', 'x')",
			[thread],
		);
	};

	const readLinkState = () =>
		(
			db.query("SELECT state FROM external_wake_turns WHERE wake_id = 'w-c'").get() as {
				state: string;
			}
		).state;

	it("a claimed link whose wake is still being handled holds a notification", () => {
		claimedLink("processing");
		expect(findRunningExternalWakeForThread(db, thread)).toBe("w-c");
		holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
		expect(hasPending(db, thread)).toBe(false);
		expect(claimPending(db, thread, "c")).toHaveLength(0);
	});

	it("after a restart the claimed wake is pending again and still holds until handled", () => {
		claimedLink("pending");
		holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
		expect(hasPending(db, thread)).toBe(false);
		db.run("UPDATE durable_work SET claim_state = 'consumed' WHERE id = 'w-c'");
		expect(hasPending(db, thread)).toBe(true);
	});

	for (const gone of ["consumed", "dead_letter"]) {
		it(`a claimed link whose wake row is ${gone} (failed before its turn) releases`, () => {
			claimedLink(gone);
			expect(findRunningExternalWakeForThread(db, thread)).toBeNull();
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
			expect(hasPending(db, thread)).toBe(true);
		});
	}

	it("a refused claimed link releases its held notification", () => {
		claimedLink("processing");
		holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
		expect(settleExternalWakeTurn(db, "w-c", "refused", "{}")).toBe(true);
		expect(hasPending(db, thread)).toBe(true);
	});

	it("a missing link (thread deleted, link removed) releases its held notification", () => {
		openLink();
		holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
		db.run("DELETE FROM external_wake_turns WHERE wake_id = 'w-1'");
		expect(hasPending(db, thread)).toBe(true);
	});

	describe("wake on release", () => {
		let woken: string[];
		beforeEach(() => {
			woken = [];
			const bus = new TypedEventEmitter();
			bus.on("notify:enqueued", (e) => woken.push(e.thread_id));
			setDurableWorkEventBus(bus);
		});
		afterEach(() => setDurableWorkEventBus(null));
		const tick = () => new Promise((r) => setTimeout(r, 0));

		it("a settle with held rows wakes the thread after the commit", async () => {
			openLink();
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
			settleExternalWakeTurn(db, "w-1", "finished", "{}");
			expect(woken).toEqual([]);
			await tick();
			expect(woken).toEqual([thread]);
		});

		it("a refusal of a claimed link with held rows wakes the thread", async () => {
			claimedLink("processing");
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
			settleExternalWakeTurn(db, "w-c", "refused", "{}");
			await tick();
			expect(woken).toEqual([thread]);
		});

		it("a settle without held rows emits nothing", async () => {
			openLink();
			settleExternalWakeTurn(db, "w-1", "finished", "{}");
			await tick();
			expect(woken).toEqual([]);
		});

		it("startup recovery (interruption) of an open link with held rows wakes the thread", async () => {
			openLink();
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
			expect(recoverOpenExternalTurns(db, "route").answered).toBe(1);
			await tick();
			expect(woken).toEqual([thread]);
			expect(hasPending(db, thread)).toBe(true);
		});

		it("a stop of a claimed link with held rows wakes the thread", async () => {
			claimedLink("processing");
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
			stopExternalWake(db, {
				wakeId: "w-c",
				threadId: thread,
				senderSite: "start",
				siteId: "route",
			});
			await tick();
			expect(woken).toEqual([thread]);
		});

		it("M3: dead-lettering a claimed wake settles its link refused and wakes the thread", async () => {
			claimedLink("processing");
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
			expect(deadLetterDurableWork(db, "w-c", "boom")).toBe(true);
			expect(db.query("SELECT state FROM external_wake_turns WHERE wake_id = 'w-c'").get()).toEqual(
				{
					state: "refused",
				},
			);
			await tick();
			expect(woken).toEqual([thread]);
		});

		it("M3: expiry dead-letters a claimed wake and settles its link", async () => {
			claimedLink("pending");
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-c", "notify:c1");
			db.run("UPDATE durable_work SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = 'w-c'");
			expect(deadLetterExpiredDurableWork(db)).toBe(1);
			expect(readLinkState()).toBe("refused");
			await tick();
			expect(woken).toEqual([thread]);
		});

		it("M3: dead-lettering leaves an open link untouched", () => {
			claimedLink("processing");
			db.run("UPDATE external_wake_turns SET state = 'open' WHERE wake_id = 'w-c'");
			deadLetterDurableWork(db, "w-c", "boom");
			expect(readLinkState()).toBe("open");
		});

		it("M2: a registered release hook takes the release instead of the local wake", async () => {
			const released: string[] = [];
			setExternalTurnReleaseHook(db, (wakeId) => released.push(wakeId));
			openLink();
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
			settleExternalWakeTurn(db, "w-1", "finished", "{}");
			await tick();
			expect(released).toEqual(["w-1"]);
			expect(woken).toEqual([]);
			setExternalTurnReleaseHook(db, null);
		});

		it("S4: a failure other than a closed database is logged, not swallowed", async () => {
			const warn = console.warn;
			const logged: unknown[] = [];
			console.warn = (...args: unknown[]) => logged.push(args);
			try {
				setExternalTurnReleaseHook(db, () => {
					throw new Error("route failed");
				});
				openLink();
				settleExternalWakeTurn(db, "w-1", "finished", "{}");
				await tick();
				expect(logged).toHaveLength(1);
			} finally {
				console.warn = warn;
				setExternalTurnReleaseHook(db, null);
			}
		});

		it("a settle rolled back emits nothing", async () => {
			openLink();
			holdNotificationForExternalTurn(db, thread, { note: "n" }, "w-1", "notify:n1");
			expect(() =>
				db.transaction(() => {
					settleExternalWakeTurn(db, "w-1", "finished", "{}");
					throw new Error("roll back");
				})(),
			).toThrow("roll back");
			await tick();
			expect(woken).toEqual([]);
		});
	});
});
