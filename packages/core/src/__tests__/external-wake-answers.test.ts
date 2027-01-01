import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { claimDurableWorkByIds, insertDurableWork } from "../durable-work";
import {
	acceptExternalWakeAnswer,
	applyExternalWakeSendKeysSchema,
	applyExternalWakeSendsSchema,
	classifyExternalWake,
	queueExternalWake,
	readExternalWakeSend,
} from "../external-wake-sends";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

const SELF = "A";
const ROUTE = "route-host";
const SECRET = "secret final text";
let db: Database;
let warnings: Array<[string, unknown]>;
const logger = { warn: (message: string, context?: unknown) => warnings.push([message, context]) };

beforeEach(() => {
	db = createCoreTestDb();
	warnings = [];
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
	);
});

const queue = (state = "accepted", id = "wake-1") => {
	expect(
		queueExternalWake(
			db,
			{
				id,
				target_site_id: ROUTE,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1", route_id: `${ROUTE}:agy:m` }),
				idempotency_key: `notify:${id}`,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: "task", owner_id: "task-1" },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	// The next hop acknowledged: the sender's copy is gone.
	db.run("DELETE FROM durable_work WHERE id = ?", [id]);
	db.run("UPDATE external_wake_sends SET state = ? WHERE wake_id = ?", [state, id]);
};

let n = 0;
const answer = (kind: "result" | "error", body: Record<string, unknown>, from = ROUTE) => {
	const id = `answer-${++n}`;
	insertDurableWork(db, {
		id,
		target_site_id: SELF,
		kind,
		payload: JSON.stringify(body),
		idempotency_key: `response:wake-1:${id}`,
		ref_id: "wake-1",
		source_site: from,
	});
	const [row] = claimDurableWorkByIds(db, [id], SELF);
	if (!row) throw new Error("claim failed");
	return row;
};

const result = (from = ROUTE) =>
	answer("result", { wake_id: "wake-1", turn_id: "turn-9", status: "ok", text: SECRET }, from);
const refusal = (reason?: string) =>
	answer("error", {
		error: SECRET,
		retriable: false,
		code: "external_wake_refused",
		...(reason && { reason }),
	});
const alerts = () =>
	(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get() as { n: number }).n;
const consumed = (id: string) => getDurableWork(db, id)?.claim_state === "consumed";
const noText = () => expect(JSON.stringify(warnings)).not.toContain(SECRET);

describe("step 6: the starting host accepts an answer to a sent wake", () => {
	it("settles a result from the route host once and consumes the answer", () => {
		queue();
		const row = result();
		const got = acceptExternalWakeAnswer(db, row, SELF, logger);
		expect(got).toMatchObject({ accepted: true, outcome: "result" });
		expect(got.accepted && got.body.turn_id).toBe("turn-9");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
		expect(consumed(row.id)).toBe(true);
		const again = result();
		expect(acceptExternalWakeAnswer(db, again, SELF, logger)).toEqual({
			accepted: false,
			reason: "settled",
		});
		expect(consumed(again.id)).toBe(true);
		noText();
	});

	it.each(["sending", "uncertain"])("accepts a result while the record is %s", (state) => {
		queue(state);
		expect(acceptExternalWakeAnswer(db, result(), SELF, logger)).toMatchObject({
			accepted: true,
		});
	});

	it("drops an answer from any host other than the route host, without its text", () => {
		queue();
		const row = result("other-host");
		expect(acceptExternalWakeAnswer(db, row, SELF, logger)).toEqual({
			accepted: false,
			reason: "wrong_host",
		});
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
		expect(consumed(row.id)).toBe(true);
		expect(warnings).toHaveLength(1);
		noText();
	});

	it("drops an answer with no record, and a refusal never creates one (no redirect)", () => {
		const row = refusal();
		expect(acceptExternalWakeAnswer(db, row, SELF, logger)).toEqual({
			accepted: false,
			reason: "no_record",
		});
		expect(classifyExternalWake(db, "wake-1")).toBeNull();
		expect(consumed(row.id)).toBe(true);
		noText();
	});

	it("drops an answer for a wake that never left this host", () => {
		queue("queued");
		expect(acceptExternalWakeAnswer(db, result(), SELF, logger)).toEqual({
			accepted: false,
			reason: "settled",
		});
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("queued");
	});

	it("a plain refusal settles refused: known not accepted", () => {
		queue();
		expect(acceptExternalWakeAnswer(db, refusal(), SELF, logger)).toMatchObject({
			accepted: true,
			outcome: "refused",
		});
		expect(classifyExternalWake(db, "wake-1")).toBe("not_accepted");
		expect(alerts()).toBe(0);
	});

	it("an erased refusal settles erased with exactly one alert", () => {
		queue();
		expect(acceptExternalWakeAnswer(db, refusal("erased"), SELF, logger)).toMatchObject({
			accepted: true,
			outcome: "erased",
		});
		expect(classifyExternalWake(db, "wake-1")).toBe("erased");
		expect(acceptExternalWakeAnswer(db, refusal("erased"), SELF, logger)).toMatchObject({
			accepted: false,
		});
		expect(alerts()).toBe(1);
	});

	it("a stale refusal stays distinct from erased and writes no erasure alert", () => {
		queue();
		expect(acceptExternalWakeAnswer(db, refusal("stale"), SELF, logger)).toMatchObject({
			accepted: true,
			outcome: "stale",
		});
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("stale");
		expect(classifyExternalWake(db, "wake-1")).toBe("stale");
		expect(alerts()).toBe(0);
	});

	it("another error from the route host is the run's failure", () => {
		queue();
		const row = answer("error", { error: SECRET, retriable: false });
		expect(acceptExternalWakeAnswer(db, row, SELF, logger)).toMatchObject({
			accepted: true,
			outcome: "failed",
		});
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
	});

	it("changes nothing when the answer's claim was lost", () => {
		queue();
		const row = result();
		expect(acceptExternalWakeAnswer(db, { ...row, claim_token: "stale" }, SELF, logger)).toEqual({
			accepted: false,
			reason: "lost_claim",
		});
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
		expect(getDurableWork(db, row.id)?.claim_state).toBe("processing");
	});

	it("drops an unreadable answer and leaves the record as it was", () => {
		queue();
		const row = result();
		db.run("UPDATE durable_work SET payload = '[]' WHERE id = ?", [row.id]);
		expect(acceptExternalWakeAnswer(db, { ...row, payload: "[]" }, SELF, logger)).toEqual({
			accepted: false,
			reason: "unreadable",
		});
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
	});
});

describe("step 6: ledger schema", () => {
	it("rebuilds a step 4 table with the route host column and the stale state", () => {
		db.run("PRAGMA legacy_alter_table = OFF");
		db.run("DROP TABLE external_wake_sends");
		db.run(`CREATE TABLE external_wake_sends (
			wake_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused', 'result_received', 'stopped', 'erased')),
			transfer_token TEXT, left_host INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL, modified_at TEXT NOT NULL) STRICT`);
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, state, left_host, created_at, modified_at) VALUES ('old', 't-1', 'task', 'accepted', 0, 'c', 'm')",
		);
		db.run(
			"INSERT INTO external_wake_send_keys (wake_id, kind, source_id) VALUES ('old', 'message', 'm-1')",
		);
		// The production order (schema.ts): the ledger, then its keys table and trigger.
		applyExternalWakeSendsSchema(db);
		applyExternalWakeSendKeysSchema(db);
		applyExternalWakeSendsSchema(db);
		applyExternalWakeSendKeysSchema(db);
		expect(readExternalWakeSend(db, "old")).toMatchObject({
			state: "accepted",
			route_site_id: null,
		});
		expect(
			db.query("SELECT source_id FROM external_wake_send_keys WHERE wake_id = 'old'").all(),
		).toEqual([{ source_id: "m-1" }]);
		const triggers = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('external_wake_send_keys_entry_deleted', 'external_wake_sends_thread_deleted') ORDER BY name",
			)
			.all()
			.map((t) => t.name);
		expect(triggers).toEqual([
			"external_wake_send_keys_entry_deleted",
			"external_wake_sends_thread_deleted",
		]);
		// An entry from before the column cannot name its route host: the record is still
		// answerable (`accepted`), so this reaches the route-host check and nothing is accepted.
		const row = result();
		expect(acceptExternalWakeAnswer(db, { ...row, ref_id: "old" }, SELF, logger)).toEqual({
			accepted: false,
			reason: "wrong_host",
		});
		expect(readExternalWakeSend(db, "old")?.state).toBe("accepted");
		// The delete trigger still runs on the rebuilt table.
		db.run("DELETE FROM external_wake_sends WHERE wake_id = 'old'");
		expect(db.query("SELECT 1 FROM external_wake_send_keys WHERE wake_id = 'old'").all()).toEqual(
			[],
		);
	});

	it("records the route host when the wake is queued", () => {
		queue("queued");
		expect(readExternalWakeSend(db, "wake-1")?.route_site_id).toBe(ROUTE);
	});
});
