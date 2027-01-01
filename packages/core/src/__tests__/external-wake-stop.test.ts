import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	claimLocalDurableWork,
	insertDurableWork,
	resetProcessingDurableWork,
} from "../durable-work";
import {
	EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR,
	readExternalWakeTurn,
	reclaimExternalWakeStoppedByOtherHost,
	stopExternalWake,
} from "../external-wake-turns";
import { endExternalTurn, openExternalTurn } from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// Piece 13 step 7 (R-ET73): the route host's side of a stop for one external wake.

const SITE = "route-host";
const STARTER = "starter";
let db: Database;

const EXTERNAL = JSON.stringify({ thread_id: "th1", model: "m", route_id: "r" });
const TURN = { thread_id: "th1", model_id: "m", route_id: "r", session_id: "s1" };

function wake(id: string): void {
	insertDurableWork(db, {
		id,
		target_site_id: SITE,
		kind: "notify_wakeup",
		payload: EXTERNAL,
		idempotency_key: `notify:${id}`,
		source_site: STARTER,
	});
}

function claim(): { id: string; claimToken: string } {
	const row = claimLocalDurableWork(db, SITE, "notify_wakeup");
	if (!row?.claim_token) throw new Error("nothing claimed");
	return { id: row.id, claimToken: row.claim_token };
}

const stop = (wakeId = "w1", sender = STARTER) =>
	stopExternalWake(db, { wakeId, threadId: "th1", senderSite: sender, siteId: SITE });

const answers = () =>
	(
		db.query("SELECT COUNT(*) AS n FROM durable_work WHERE ref_id IS NOT NULL").get() as {
			n: number;
		}
	).n;

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("stopExternalWake", () => {
	it("records a stop for a wake that has not arrived, so its claim never starts a turn", () => {
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({
			state: "refused",
			source_site: STARTER,
			thread_id: "th1",
		});
		wake("w1");
		const held = claim();
		expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
		expect(answers()).toBe(0);
	});

	it("stops a claimed wake before its turn opens; the open then loses", () => {
		wake("w1");
		const held = claim();
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
		expect(db.query("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 0 });
	});

	it("a turn opened first is reported running, never marked ended", () => {
		wake("w1");
		const turnId = openExternalTurn(db, [claim()], TURN, SITE) as string;
		expect(stop()).toEqual({ kind: "running", turnId });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
		expect(db.query("SELECT status FROM turns WHERE id = ?").get(turnId)).toEqual({
			status: "open",
		});
	});

	it("confirms an ended, refused or already stopped wake with nothing changed", () => {
		wake("w1");
		const turnId = openExternalTurn(db, [claim()], TURN, SITE) as string;
		endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE);
		const before = readExternalWakeTurn(db, "w1");
		const sent = answers();
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(readExternalWakeTurn(db, "w1")).toEqual(before);
		expect(answers()).toBe(sent);

		expect(stop("w2")).toEqual({ kind: "confirmed" });
		const stopped = readExternalWakeTurn(db, "w2");
		expect(stop("w2")).toEqual({ kind: "confirmed" });
		expect(readExternalWakeTurn(db, "w2")).toEqual(stopped);
	});

	it("an open link whose turn record already ended is confirmed without change", () => {
		wake("w1");
		const turnId = openExternalTurn(db, [claim()], TURN, SITE) as string;
		db.run("UPDATE turns SET status = 'aborted' WHERE id = ?", [turnId]);
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
	});

	it("refuses a stop from a host that did not start the wake and changes nothing", () => {
		wake("w1");
		claim();
		expect(stop("w1", "other-host")).toEqual({ kind: "wrong_sender" });
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("claimed");
	});
});

const turnRows = () => (db.query("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n;
const openTurns = () =>
	(db.query("SELECT COUNT(*) AS n FROM turns WHERE status = 'open'").get() as { n: number }).n;

// Item 1: every order of a stop against a claim and against openExternalTurn. Exactly one
// side wins; a confirmed stop never leaves a turn running.
describe("stopExternalWake races", () => {
	it("stop, then claim, then open: the stop wins, no turn", () => {
		expect(stop()).toEqual({ kind: "confirmed" });
		wake("w1");
		expect(openExternalTurn(db, [claim()], TURN, SITE)).toBeNull();
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		expect(turnRows()).toBe(0);
	});

	it("claim, then stop, then open: the stop wins, no turn", () => {
		wake("w1");
		const held = claim();
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
		expect(turnRows()).toBe(0);
	});

	it("claim, then open, then stop: the turn wins, the stop is not confirmed", () => {
		wake("w1");
		const turnId = openExternalTurn(db, [claim()], TURN, SITE) as string;
		expect(stop()).toEqual({ kind: "running", turnId });
		expect(openTurns()).toBe(1);
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "open", turn_id: turnId });
	});

	it("a confirmed stop is never followed by a running turn, however often the wake is claimed", () => {
		expect(stop()).toEqual({ kind: "confirmed" });
		wake("w1");
		for (let i = 0; i < 3; i++) {
			const held = claim();
			expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
			// A restart between the stop and the next claim: the row goes back to pending.
			expect(resetProcessingDurableWork(db, SITE)).toBe(1);
		}
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		expect(openTurns()).toBe(0);
	});

	it("a restart after a claimed wake was stopped: the repeated claim opens nothing", () => {
		wake("w1");
		claim();
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(resetProcessingDurableWork(db, SITE)).toBe(1);
		expect(openExternalTurn(db, [claim()], TURN, SITE)).toBeNull();
		expect(turnRows()).toBe(0);
	});
});

// Item 2: a link written by a stop before the wake arrived, when the wake comes from a
// different starting host than the stop's sender.
describe("reclaimExternalWakeStoppedByOtherHost", () => {
	it("a stop before arrival is recorded with its own refusal text", () => {
		stop();
		expect(JSON.parse(readExternalWakeTurn(db, "w1")?.outcome ?? "{}").body.error).toBe(
			EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR,
		);
	});

	it("a wake from another host than the stop's sender becomes a first claim", () => {
		stop("w1", "other-host");
		wake("w1");
		claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toEqual({
			stopSenders: ["other-host"],
		});
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({
			state: "claimed",
			source_site: STARTER,
			outcome: null,
			settled_at: null,
		});
	});

	const senders = () =>
		JSON.parse(readExternalWakeTurn(db, "w1")?.outcome ?? "{}").stop_senders as string[];

	it("a real stop, then a foreign one: both kept and confirmed, the wake is refused", () => {
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(stop("w1", "other-host")).toEqual({ kind: "confirmed" });
		expect(senders()).toEqual([STARTER, "other-host"]);
		expect(readExternalWakeTurn(db, "w1")?.source_site).toBe(STARTER);
		wake("w1");
		const held = claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toBeNull();
		expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
		expect(turnRows()).toBe(0);
	});

	it("a foreign stop, then the real one: the sender is not overwritten, the wake is refused", () => {
		expect(stop("w1", "other-host")).toEqual({ kind: "confirmed" });
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(senders()).toEqual(["other-host", STARTER]);
		expect(readExternalWakeTurn(db, "w1")?.source_site).toBe("other-host");
		wake("w1");
		const held = claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toBeNull();
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		expect(openExternalTurn(db, [held], TURN, SITE)).toBeNull();
	});

	it("a repeated stop is kept once", () => {
		stop();
		const first = readExternalWakeTurn(db, "w1");
		expect(stop()).toEqual({ kind: "confirmed" });
		expect(senders()).toEqual([STARTER]);
		expect(readExternalWakeTurn(db, "w1")).toEqual(first);
	});

	it("only foreign stops: the wake is a first claim and every sender is reported", () => {
		stop("w1", "other-host");
		stop("w1", "third-host");
		wake("w1");
		claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toEqual({
			stopSenders: ["other-host", "third-host"],
		});
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("claimed");
	});

	it("a restart between the stops and the claims: the real stop still holds", () => {
		stop("w1", "other-host");
		stop();
		wake("w1");
		claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toBeNull();
		expect(resetProcessingDurableWork(db, SITE)).toBe(1);
		const again = claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toBeNull();
		expect(openExternalTurn(db, [again], TURN, SITE)).toBeNull();
		expect(senders()).toEqual(["other-host", STARTER]);
		expect(turnRows()).toBe(0);
	});

	it("a stop from the real starting host still refuses the wake", () => {
		stop();
		wake("w1");
		claim();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toBeNull();
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
	});

	it("a wake the real host claimed and then stopped is never reclaimed by another source", () => {
		wake("w1");
		claim();
		stop();
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", "other-host")).toBeNull();
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({
			state: "refused",
			source_site: STARTER,
		});
	});

	it("no link, or a wake with no source: nothing changes", () => {
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", STARTER)).toBeNull();
		stop("w1", "other-host");
		expect(reclaimExternalWakeStoppedByOtherHost(db, "w1", null)).toBeNull();
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
	});
});
