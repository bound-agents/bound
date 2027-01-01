import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { isExternalNotifyWakeup, TypedEventEmitter } from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { eraseExternalWakes, externalWakeSourcesErased } from "../dispatch";
import { claimLocalDurableWork, insertDurableWork, setDurableWorkEventBus } from "../durable-work";
import {
	applyExternalWakeErasuresSchema,
	drainExternalWakeErasures,
} from "../external-wake-erasures";
import {
	applyExternalWakeSendKeysSchema,
	applyExternalWakeSendsRetention,
	queueExternalWake,
	readExternalWakeSend,
	recordExternalWakeRefusal,
} from "../external-wake-sends";
import { readExternalWakeTurn } from "../external-wake-turns";
import { getDurableWork } from "../repositories/durable-work";
import { openExternalTurn } from "../repositories/external-turns";
import { applySchema } from "../schema";

// Step 4 (R-ET113, D7): which copy of an external wake an erasure meets decides what it does.

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});
const T0 = "2026-01-01T00:00:00.000Z";
const HERE = "R";

function setup(): Database {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	for (const id of ["t-1", "t-other"])
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "u1",
				interface: "web",
				host_origin: "A",
				color: 0,
				title: "a title",
				summary: "a summary",
				created_at: T0,
				last_message_at: T0,
				modified_at: T0,
				deleted: 0,
			} as never,
			"A",
		);
	insertRow(
		db,
		"messages",
		{
			id: "m-1",
			thread_id: "t-1",
			role: "user",
			content: "secret",
			created_at: T0,
			modified_at: T0,
			host_origin: "A",
			deleted: 0,
		} as never,
		"A",
	);
	insertRow(
		db,
		"semantic_memory",
		{
			id: "mem-1",
			key: "k",
			value: "secret",
			source: "t-other",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		"A",
	);
	return db;
}

function payload(extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		thread_id: "t-1",
		route_id: "route:agy:m",
		triggers: [{ message_id: "m-1" }],
		trigger_count: 1,
		repeated: { known: true, keys: ["memory:mem-1", "thread:t-other"] },
		context: { history_sources: [] },
		...extra,
	});
}

function inbox(db: Database, target = HERE): void {
	expect(
		insertDurableWork(db, {
			id: "wake-1",
			target_site_id: target,
			kind: "notify_wakeup",
			payload: payload(),
			idempotency_key: "notify:wake-1",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
			source_site: "A",
		}),
	).toBe(true);
}

const replies = (db: Database) =>
	db
		.query("SELECT target_site_id, kind, payload, ref_id FROM durable_work WHERE kind = 'error'")
		.all() as Array<{
		target_site_id: string;
		payload: string;
		ref_id: string;
	}>;

/** A row kept for its fence: still external, no text, never a native wake. */
function expectStub(raw: string | undefined): void {
	const stub = JSON.parse(raw ?? "null") as Record<string, unknown>;
	expect(isExternalNotifyWakeup(stub)).toBe(true);
	expect("payload" in stub).toBe(false);
	expect("message_id" in stub).toBe(false);
	for (const field of ["triggers", "repeated", "context"]) expect(field in stub).toBe(false);
	expect(raw).not.toContain("secret");
	expect(raw).not.toContain("m-1");
}

describe("route host inbox erasure", () => {
	it("refuses a pending wake before deleting it, and a resend finds the refusal", () => {
		const db = setup();
		inbox(db);
		expect(eraseExternalWakes(db, { messageIds: ["m-1"] }, { siteId: HERE })).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		const link = readExternalWakeTurn(db, "wake-1");
		expect(link?.state).toBe("refused");
		expect(JSON.parse(link?.outcome ?? "{}").body.reason).toBe("erased");
		const [reply] = replies(db);
		expect(reply.target_site_id).toBe("A");
		expect(reply.ref_id).toBe("wake-1");
		expect(JSON.parse(reply.payload)).toMatchObject({
			code: "external_wake_refused",
			reason: "erased",
			retriable: false,
		});
	});

	it("refuses a processing wake whose link is claimed; the held claim can then start no turn", () => {
		const db = setup();
		inbox(db);
		const claimed = claimLocalDurableWork(db, HERE);
		expect(readExternalWakeTurn(db, "wake-1")?.state).toBe("claimed");
		expect(eraseExternalWakes(db, { keys: ["memory:mem-1"] }, { siteId: HERE })).toBe(1);
		expect(readExternalWakeTurn(db, "wake-1")?.state).toBe("refused");
		const turn = openExternalTurn(
			db,
			[{ id: "wake-1", claimToken: claimed?.claim_token ?? "" }],
			{ thread_id: "t-1", model_id: "m", route_id: "route:agy:m", session_id: "s" },
			HERE,
		);
		expect(turn).toBeNull();
		expect(readExternalWakeTurn(db, "wake-1")?.turn_id).toBeNull();
	});
	it.each(["open", "finished", "refused"])(
		"leaves a wake whose link is %s, without its text",
		(state) => {
			const db = setup();
			inbox(db);
			claimLocalDurableWork(db, HERE);
			db.run("UPDATE external_wake_turns SET state = ?, outcome = '{}' WHERE wake_id = 'wake-1'", [
				state,
			]);
			expect(eraseExternalWakes(db, { threadId: "t-1" }, { siteId: HERE })).toBe(0);
			expect(getDurableWork(db, "wake-1")?.claim_state).toBe("processing");
			expectStub(getDurableWork(db, "wake-1")?.payload);
			expect(readExternalWakeTurn(db, "wake-1")?.state).toBe(state);
			expect(replies(db)).toEqual([]);
		},
	);

	it.each(["R", "other-spoke"])(
		"keeps a consumed row addressed to %s as a stub with no text",
		(target) => {
			const db = setup();
			inbox(db, target);
			db.run("UPDATE durable_work SET claim_state = 'consumed' WHERE id = 'wake-1'");
			expect(eraseExternalWakes(db, { threadId: "t-1" }, { siteId: HERE })).toBe(0);
			const row = getDurableWork(db, "wake-1");
			expect(row?.claim_state).toBe("consumed");
			expect(row?.idempotency_key).toBe("notify:wake-1");
			expectStub(row?.payload);
			expect(replies(db)).toEqual([]);
		},
	);

	it("refuses a dead-lettered inbox wake like a pending one", () => {
		const db = setup();
		inbox(db);
		db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'x' WHERE id = 'wake-1'",
		);
		expect(eraseExternalWakes(db, { messageIds: ["m-1"] }, { siteId: HERE })).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeTurn(db, "wake-1")?.state).toBe("refused");
		expect(replies(db)).toHaveLength(1);
	});

	it.each(["open", "finished"])(
		"a dead-lettered wake whose link is %s loses its text, keeps its link and gets no reply",
		(state) => {
			const db = setup();
			inbox(db);
			claimLocalDurableWork(db, HERE);
			db.run("UPDATE external_wake_turns SET state = ?, outcome = '{}' WHERE wake_id = 'wake-1'", [
				state,
			]);
			db.run("UPDATE durable_work SET claim_state = 'dead_letter' WHERE id = 'wake-1'");
			const before = readExternalWakeTurn(db, "wake-1");
			expect(eraseExternalWakes(db, { keys: ["memory:mem-1"] }, { siteId: HERE })).toBe(0);
			const row = getDurableWork(db, "wake-1");
			expect(row?.claim_state).toBe("dead_letter");
			expectStub(row?.payload);
			expect(readExternalWakeTurn(db, "wake-1")).toEqual(before);
			expect(replies(db)).toEqual([]);
		},
	);

	it("a malformed notify_wakeup row breaks neither the trigger probe nor the erasure", () => {
		const db = setup();
		inbox(db);
		db.run(
			"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, expires_at, claim_state, attempt_count, created_at) VALUES ('bad', 'R', 'notify_wakeup', 'not json', 'notify:bad', 'z', 'pending', 0, 'c')",
		);
		expect(() => updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A")).not.toThrow();
		expect(drainExternalWakeErasures(db, HERE)).toBe(1);
		expect(getDurableWork(db, "bad")?.payload).toBe("not json");
	});

	it("an inbox wake without route_id is still external: the probe records its erasure and it is refused", () => {
		const db = setup();
		const { route_id: _dropped, ...rest } = JSON.parse(payload()) as Record<string, unknown>;
		expect(
			insertDurableWork(db, {
				id: "wake-1",
				target_site_id: HERE,
				kind: "notify_wakeup",
				payload: JSON.stringify(rest),
				idempotency_key: "notify:wake-1",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				source_site: "A",
			}),
		).toBe(true);
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		expect(db.query("SELECT kind, source_id FROM external_wake_erasures").all()).toEqual([
			{ kind: "message", source_id: "m-1" },
		]);
		expect(drainExternalWakeErasures(db, HERE)).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeTurn(db, "wake-1")?.state).toBe("refused");
	});

	it("a native wake naming the message never matches", () => {
		const db = setup();
		expect(
			insertDurableWork(db, {
				id: "native",
				target_site_id: HERE,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1", payload: { note: "m-1" } }),
				idempotency_key: "notify:native",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				source_site: "A",
			}),
		).toBe(true);
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		expect(db.query("SELECT kind FROM external_wake_erasures").all()).toEqual([]);
		expect(eraseExternalWakes(db, { threadId: "t-1", messageIds: ["m-1"] }, { siteId: HERE })).toBe(
			0,
		);
		expect(getDurableWork(db, "native")?.claim_state).toBe("pending");
	});

	it("a trigger created with older text is replaced on an existing database", () => {
		const db = setup();
		const old = [
			["external_wake_erasures_message_insert", "AFTER INSERT ON messages"],
			["external_wake_sends_thread_deleted", "AFTER UPDATE OF deleted ON threads"],
			["external_wake_send_keys_entry_deleted", "AFTER DELETE ON external_wake_sends"],
		];
		for (const [name, on] of old) {
			db.run(`DROP TRIGGER ${name}`);
			db.run(`CREATE TRIGGER ${name} ${on} BEGIN SELECT 'old text'; END`);
		}
		applyExternalWakeErasuresSchema(db);
		applyExternalWakeSendKeysSchema(db);
		applyExternalWakeSendsRetention(db);
		for (const [name] of old) {
			const row = db
				.query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
				.get(name) as { sql: string } | null;
			expect(row?.sql).toBeDefined();
			expect(row?.sql).not.toContain("old text");
		}
	});

	it("the hub's forwarded copy is deleted with no reply and no link", () => {
		const db = setup();
		inbox(db, "other-spoke");
		expect(eraseExternalWakes(db, { threadId: "t-1" }, { siteId: HERE })).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeTurn(db, "wake-1")).toBeNull();
		expect(replies(db)).toEqual([]);
	});

	it("an unrelated erasure leaves the inbox wake", () => {
		const db = setup();
		inbox(db);
		expect(eraseExternalWakes(db, { keys: ["memory:unrelated"] }, { siteId: HERE })).toBe(0);
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("pending");
	});

	it("announces a reply only after the erasure's transaction commits", () => {
		const db = setup();
		inbox(db);
		const seen: boolean[] = [];
		const bus = new TypedEventEmitter();
		bus.on("durable_work:written", () => seen.push(db.inTransaction));
		setDurableWorkEventBus(bus);
		try {
			updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
			const collected: Array<{ id: string; target_site_id: string }> = [];
			db.transaction(() => {
				eraseExternalWakes(db, { messageIds: ["m-1"] }, { siteId: HERE, replies: collected });
			})();
			expect(seen).toEqual([]);
			expect(collected).toHaveLength(1);
			db.run("DELETE FROM external_wake_turns");
			db.run("DELETE FROM durable_work");
			inbox(db);
			seen.length = 0; // the inbox insert announces itself
			db.run(
				"INSERT OR IGNORE INTO external_wake_erasures (kind, source_id) VALUES ('message', 'm-1')",
			);
			expect(drainExternalWakeErasures(db, HERE)).toBe(1);
			expect(seen).toEqual([false]);
		} finally {
			setDurableWorkEventBus(null);
		}
	});

	it("the refusal, the delete and the record clear commit together or not at all", () => {
		const db = setup();
		inbox(db);
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		db.run(
			"CREATE TRIGGER boom BEFORE DELETE ON external_wake_erasures BEGIN SELECT RAISE(ABORT, 'boom'); END",
		);
		expect(() => drainExternalWakeErasures(db, HERE)).toThrow("boom");
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("pending");
		expect(readExternalWakeTurn(db, "wake-1")).toBeNull();
		expect(replies(db)).toEqual([]);
	});
});

describe("erasure that arrived before its wake", () => {
	it("is derived from the synced rows already here", () => {
		const db = setup();
		expect(externalWakeSourcesErased(db, payload())).toBe(false);
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		expect(externalWakeSourcesErased(db, payload())).toBe(true);
	});

	it("a deleted memory, a deleted thread, and a thread with no text are erasures", () => {
		const a = setup();
		softDelete(a, "semantic_memory", "mem-1", "A");
		expect(externalWakeSourcesErased(a, payload())).toBe(true);
		const b = setup();
		softDelete(b, "threads", "t-1", "A");
		expect(externalWakeSourcesErased(b, payload())).toBe(true);
		const c = setup();
		updateRow(c, "threads", "t-other", { summary: null, title: null }, "A");
		expect(externalWakeSourcesErased(c, payload())).toBe(true);
	});

	it("a missing row is not proof of erasure", () => {
		const db = setup();
		expect(
			externalWakeSourcesErased(
				db,
				payload({
					triggers: [{ message_id: "m-missing" }],
					repeated: { known: true, keys: ["memory:x", "thread:y"] },
				}),
			),
		).toBe(false);
	});

	it("a wake claimed after its erasure is refused as erased by the claim-time check", () => {
		const db = setup();
		updateRow(db, "messages", "m-1", { content: "[redacted]" }, "A");
		inbox(db);
		expect(externalWakeSourcesErased(db, getDurableWork(db, "wake-1")?.payload ?? "")).toBe(true);
	});
});

describe("starting host: a late refusal", () => {
	function queued(db: Database): void {
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('R', 'R', '0.0.391', 'x', 0, 1)",
		);
		expect(
			queueExternalWake(
				db,
				{
					id: "wake-1",
					target_site_id: "R",
					kind: "notify_wakeup",
					payload: payload(),
					idempotency_key: "notify:wake-1",
					expires_at: new Date(Date.now() + 60_000).toISOString(),
				},
				{ thread_id: "t-1", turn_kind: "message", owner_id: null },
				{ hubSiteId: null, minVersion: "0.0.391" },
			),
		).toBe(true);
	}

	it("an erasure refusal after acknowledgement settles erased, never a redirect", () => {
		const db = setup();
		queued(db);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		expect(
			recordExternalWakeRefusal(db, "wake-1", { code: "external_wake_refused", reason: "erased" }),
		).toBe("erased");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("erased");
		// A later plain refusal does not turn it into a redirectable one.
		expect(recordExternalWakeRefusal(db, "wake-1", { code: "external_wake_refused" })).toBe(
			"erased",
		);
	});

	it("a stale refusal (step 5) never permits a redirect of the same content", () => {
		const db = setup();
		queued(db);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		expect(
			recordExternalWakeRefusal(db, "wake-1", { code: "external_wake_refused", reason: "stale" }),
		).not.toBe("not_accepted");
	});

	it("a refusal without the reason (an older host) is a plain refusal", () => {
		const db = setup();
		queued(db);
		db.run("UPDATE external_wake_sends SET state = 'sending'");
		expect(recordExternalWakeRefusal(db, "wake-1", { code: "external_wake_refused" })).toBe(
			"not_accepted",
		);
	});
});
