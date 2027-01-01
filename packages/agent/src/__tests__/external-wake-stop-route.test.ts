import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	claimLocalDurableWork,
	EXTERNAL_WAKE_ANSWER_TTL_MS,
	EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR,
	insertDurableWork,
	readExternalWakeTurn,
} from "@bound/core";
import { ModelRouter } from "@bound/llm";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";

// Piece 13 step 7 (R-ET73): thread_cancel with a wake_id stops only that wake.

const SITE = "route-host";
const STARTER = "starter";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db: Database;

beforeEach(() => {
	db = new (require("bun:sqlite").Database)(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const site of [STARTER, "other-host"])
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.393', 'x', 0, 1)",
			[site, site],
		);
});
afterEach(() => db.close());

function processor(): { p: RelayProcessor; cancels: unknown[] } {
	const p = new RelayProcessor(
		db,
		SITE,
		new Map<string, MCPClient>(),
		new ModelRouter(new Map(), "m"),
		logger,
		new TypedEventEmitter(),
	);
	const cancels: unknown[] = [];
	p.setThreadCancelConsumer({
		cancel: (request) => {
			cancels.push(request);
			return { found: true, run_stopped: true, stopped: ["x"] };
		},
	});
	return { p, cancels };
}

async function send(p: RelayProcessor, payload: Record<string, unknown>, source = STARTER) {
	const id = randomUUID();
	const entry = {
		id,
		source_site_id: source,
		kind: "thread_cancel",
		ref_id: null,
		idempotency_key: id,
		stream_id: null,
		payload: JSON.stringify({
			cancel_id: randomUUID(),
			thread_id: "th1",
			deadline: new Date(Date.now() + 15_000).toISOString(),
			...payload,
		}),
		expires_at: new Date(Date.now() + 15_000).toISOString(),
		received_at: new Date().toISOString(),
		processed: 0,
		trace_context: null,
	};
	await (p as unknown as { handleThreadCancel: (e: unknown) => Promise<null> }).handleThreadCancel(
		entry,
	);
	const row = db
		.query("SELECT kind, payload FROM durable_work WHERE ref_id = ? AND kind = 'result'")
		.get(id) as { payload: string } | null;
	return JSON.parse(JSON.parse(row?.payload ?? "{}").stdout ?? "{}");
}

function openTurn(wakeId: string, status: string, source: string | null = STARTER): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at) VALUES (?, 'th1', ?, 'open', 't-1', ?)",
		[wakeId, source, now],
	);
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, status, host_origin) VALUES ('t-1', 'th1', 'm', 0, 0, ?, ?, ?)",
		[now, status, SITE],
	);
}

describe("thread_cancel with a wake_id", () => {
	it("records the stop on the wake's link and never stops the thread", async () => {
		const { p, cancels } = processor();
		const answer = await send(p, { wake_id: "w1" });
		expect(answer).toEqual({ status: "applied", run_stopped: true, stopped: ["w1"] });
		expect(cancels).toHaveLength(0);
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({
			state: "refused",
			source_site: STARTER,
		});
	});

	it("without a wake_id behaves as before", async () => {
		const { p, cancels } = processor();
		const answer = await send(p, {});
		expect(answer).toEqual({ status: "applied", run_stopped: true, stopped: ["x"] });
		expect(cancels).toHaveLength(1);
	});

	it("a wrong sender is not confirmed and changes nothing", async () => {
		const { p, cancels } = processor();
		openTurn("w1", "open");
		const answer = await send(p, { wake_id: "w1" }, "other-host");
		expect(answer.status).toBe("failed");
		expect(cancels).toHaveLength(0);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
	});

	it("a running turn with no stop hook is unconfirmed and stays open", async () => {
		const { p, cancels } = processor();
		openTurn("w1", "open");
		const answer = await send(p, { wake_id: "w1" });
		expect(answer.status).toBe("failed");
		expect(cancels).toHaveLength(0);
		expect(db.query("SELECT status FROM turns WHERE id = 't-1'").get()).toEqual({ status: "open" });
	});

	it("a running turn the hook confirms stopped is ended once through the end path", async () => {
		const { p } = processor();
		const calls: string[] = [];
		p.setExternalTurnStopper({
			stop: async ({ turnId }) => {
				calls.push(turnId);
				return true;
			},
		});
		openTurn("w1", "open");
		const answer = await send(p, { wake_id: "w1" });
		expect(answer).toEqual({ status: "applied", run_stopped: true, stopped: ["w1"] });
		expect(calls).toEqual(["t-1"]);
		expect(db.query("SELECT status FROM turns WHERE id = 't-1'").get()).toEqual({
			status: "aborted",
		});
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		const again = await send(p, { wake_id: "w1" });
		expect(again.status).toBe("applied");
		expect(calls).toHaveLength(1);
	});

	it("a running turn the hook does not confirm is unconfirmed and stays open", async () => {
		const { p } = processor();
		p.setExternalTurnStopper({ stop: async () => false });
		openTurn("w1", "open");
		expect((await send(p, { wake_id: "w1" })).status).toBe("failed");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
	});

	it("answers a repeated cancel_id with a wake_id from its cached answer", async () => {
		const { p } = processor();
		const calls: string[] = [];
		let confirm = false;
		p.setExternalTurnStopper({
			stop: async ({ turnId }) => {
				calls.push(turnId);
				return confirm;
			},
		});
		openTurn("w1", "open");
		const cancelId = randomUUID();
		expect((await send(p, { wake_id: "w1", cancel_id: cancelId })).status).toBe("failed");
		confirm = true;
		expect((await send(p, { wake_id: "w1", cancel_id: cancelId })).status).toBe("failed");
		expect(calls).toHaveLength(1);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
	});

	it("past the deadline an ended wake is still confirmed and unchanged", async () => {
		const { p } = processor();
		openTurn("w1", "ok");
		const answer = await send(p, { wake_id: "w1", deadline: "2000-01-01T00:00:00.000Z" });
		expect(answer.status).toBe("applied");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("open");
	});

	it("only_if_unstarted leaves a running turn alone and never calls the provider", async () => {
		const { p, cancels } = processor();
		const calls: string[] = [];
		p.setExternalTurnStopper({
			stop: async ({ turnId }) => {
				calls.push(turnId);
				return true;
			},
		});
		openTurn("w1", "open");
		const answer = await send(p, { wake_id: "w1", only_if_unstarted: true });
		expect(answer).toEqual({ status: "applied", run_stopped: false, stopped: [], wake: "running" });
		expect(calls).toHaveLength(0);
		expect(cancels).toHaveLength(0);
		expect(db.query("SELECT status FROM turns WHERE id = 't-1'").get()).toEqual({ status: "open" });
	});

	it("only_if_unstarted voids an unarrived wake and reports an ended one", async () => {
		const { p } = processor();
		expect(await send(p, { wake_id: "w1", only_if_unstarted: true })).toEqual({
			status: "applied",
			run_stopped: true,
			stopped: ["w1"],
			wake: "void",
		});
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		openTurn("w2", "ok");
		db.run("UPDATE external_wake_turns SET thread_id = 'th1' WHERE wake_id = 'w2'");
		expect((await send(p, { wake_id: "w2", only_if_unstarted: true })).wake).toBe("ended");
	});

	// Item 1 (decision): an ended or refused wake gets its stored answer written again, to its
	// starting host only, through the repeat-answer path. No turn, no notice, no link change.
	const answers = () =>
		db
			.query(
				"SELECT target_site_id, payload, expires_at, claim_state FROM durable_work WHERE ref_id = 'w1' AND kind IN ('result', 'error') ORDER BY created_at",
			)
			.all() as Array<{ target_site_id: string; payload: string; expires_at: string }>;
	const notices = () => (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;

	it("only_if_unstarted writes a finished wake's stored answer again, once while it lives", async () => {
		const { p, cancels } = processor();
		const body = { wake_id: "w1", turn_id: "t-1", status: "ok", final_message_id: "m-9" };
		openTurn("w1", "ok");
		db.run(
			"UPDATE external_wake_turns SET state = 'finished', outcome = ?, settled_at = 'x' WHERE wake_id = 'w1'",
			[JSON.stringify({ kind: "result", body })],
		);
		const before = readExternalWakeTurn(db, "w1");
		const started = Date.now();
		const answer = await send(p, { wake_id: "w1", only_if_unstarted: true }, STARTER);
		expect(answer.wake).toBe("ended");
		const rows = answers();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.target_site_id).toBe(STARTER);
		expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual(body);
		const ttl = Date.parse(rows[0]?.expires_at ?? "") - started;
		expect(ttl).toBeGreaterThan(EXTERNAL_WAKE_ANSWER_TTL_MS - 60_000);
		// Item 3: the same question delivered twice writes one answer; a later question writes a new one.
		const cancelId = randomUUID();
		db.run("DELETE FROM durable_work");
		await send(p, { wake_id: "w1", only_if_unstarted: true, cancel_id: cancelId }, STARTER);
		await send(p, { wake_id: "w1", only_if_unstarted: true, cancel_id: cancelId }, STARTER);
		expect(answers()).toHaveLength(1);
		// Restarted route host (no cached answer): the question's own key still fences it.
		const fresh = processor().p;
		await send(fresh, { wake_id: "w1", only_if_unstarted: true, cancel_id: cancelId }, STARTER);
		expect(answers()).toHaveLength(1);
		// A later question is not fenced by an older copy, even a dead-lettered one.
		db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'expired' WHERE ref_id = 'w1'",
		);
		await send(p, { wake_id: "w1", only_if_unstarted: true }, STARTER);
		expect(
			answers()
				.map((r) => (r as { claim_state?: string }).claim_state)
				.sort(),
		).toEqual(["dead_letter", "pending"]);
		expect(readExternalWakeTurn(db, "w1")).toEqual(before);
		expect(notices()).toBe(0);
		expect(cancels).toHaveLength(0);
	});

	it("only_if_unstarted answers a refused wake with its refusal and an open link whose turn ended", async () => {
		const { p } = processor();
		const refusal = { error: "external wake unsupported: no external-turn provider on this host" };
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at) VALUES ('w1', 'th1', ?, 'refused', ?, 'x', 'x')",
			[STARTER, JSON.stringify({ kind: "error", body: refusal })],
		);
		expect((await send(p, { wake_id: "w1", only_if_unstarted: true })).wake).toBe("refused");
		expect(answers().map((r) => JSON.parse(r.payload))).toEqual([refusal]);
		db.run("DELETE FROM external_wake_turns");
		db.run("DELETE FROM durable_work");
		openTurn("w1", "ok");
		expect((await send(p, { wake_id: "w1", only_if_unstarted: true })).wake).toBe("ended");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(answers().map((r) => JSON.parse(r.payload))).toEqual([
			{ wake_id: "w1", turn_id: "t-1", status: "ok", final_message_id: null },
		]);
		expect(notices()).toBe(0);
	});

	it("only_if_unstarted writes no answer for a voided wake or without the flag", async () => {
		const { p } = processor();
		expect((await send(p, { wake_id: "w1", only_if_unstarted: true })).wake).toBe("void");
		expect(answers()).toHaveLength(0);
		openTurn("w2", "ok");
		await send(p, { wake_id: "w2" });
		expect(
			db
				.query("SELECT COUNT(*) AS n FROM durable_work WHERE idempotency_key = 'response:w2'")
				.get(),
		).toEqual({ n: 0 });
	});

	// Item 6: nothing is inserted and no `wake` is named, so the starting host does nothing.
	it("only_if_unstarted on a thread soft-deleted here inserts no link and names no wake", async () => {
		const { p } = processor();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('th1', 'u', 'web', 'x', 0, 'x', 'x', 'x', 0)",
		);
		openTurn("w1", "ok");
		db.run("UPDATE threads SET deleted = 1 WHERE id = 'th1'");
		expect(readExternalWakeTurn(db, "w1")).toBeNull();
		const answer = await send(p, { wake_id: "w1", only_if_unstarted: true });
		expect(answer).toEqual({ status: "applied", run_stopped: false, stopped: [] });
		expect(db.query("SELECT COUNT(*) AS n FROM external_wake_turns").get()).toEqual({ n: 0 });
		expect(answers()).toHaveLength(0);
	});

	// Item 5: an open link whose turn record is missing is settled interrupted and answered.
	it("only_if_unstarted settles an open link with no turn record interrupted and answers it", async () => {
		const { p } = processor();
		openTurn("w1", "open");
		db.run("DELETE FROM turns");
		expect((await send(p, { wake_id: "w1", only_if_unstarted: true })).wake).toBe("ended");
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("finished");
		expect(answers().map((r) => JSON.parse(r.payload).status)).toEqual(["interrupted"]);
	});
});

// Review item 1: a wake whose route host is this host is stopped in process, through the same
// route-side path, with this host as the sender.
describe("a stop for a wake this host routes to itself", () => {
	const own = (p: RelayProcessor) =>
		(
			p as unknown as { stopOwnExternalWake: (w: string, t: string) => Promise<unknown> }
		).stopOwnExternalWake.bind(p);

	it("records an unstarted wake stopped, with no relay row", async () => {
		const { p, cancels } = processor();
		expect(await own(p)("w1", "th1")).toEqual({
			status: "applied",
			run_stopped: true,
			stopped: ["w1"],
		});
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "refused", source_site: SITE });
		expect(cancels).toHaveLength(0);
		expect(db.query("SELECT COUNT(*) AS n FROM durable_work").get()).toEqual({ n: 0 });
	});

	it("stops an open turn through the provider hook, for a link with no source", async () => {
		const { p } = processor();
		const calls: string[] = [];
		p.setExternalTurnStopper({
			stop: async ({ turnId }) => {
				calls.push(turnId);
				return true;
			},
		});
		openTurn("w1", "open", null);
		expect(await own(p)("w1", "th1")).toMatchObject({ status: "applied", run_stopped: true });
		expect(calls).toEqual(["t-1"]);
		expect(db.query("SELECT status FROM turns WHERE id = 't-1'").get()).toEqual({
			status: "aborted",
		});
	});

	it("another host still cannot stop a wake whose link has no source", async () => {
		const { p } = processor();
		p.setExternalTurnStopper({ stop: async () => true });
		openTurn("w1", "open", null);
		expect((await send(p, { wake_id: "w1" }, "other-host")).status).toBe("failed");
		expect(db.query("SELECT status FROM turns WHERE id = 't-1'").get()).toEqual({ status: "open" });
	});
});

// Item 2 (decision): a stop recorded before the wake arrived, from a host other than the
// wake's source_site, is void; the wake is handled as a first claim and the mismatch logged.
describe("a wake arriving after a stop recorded for it", () => {
	const WAKE_PAYLOAD = JSON.stringify({
		thread_id: "th1",
		route_id: "route:agy:m",
		triggers: [{ message_id: "m-1" }],
		trigger_count: 1,
		repeated: { known: true, keys: [] },
		context: { history_sources: [] },
	});

	async function arrive(p: RelayProcessor): Promise<void> {
		insertDurableWork(db, {
			id: "w1",
			target_site_id: SITE,
			kind: "notify_wakeup",
			payload: WAKE_PAYLOAD,
			idempotency_key: "notify:w1",
			source_site: STARTER,
		});
		const claimed = claimLocalDurableWork(db, SITE, "notify_wakeup");
		expect(claimed?.id).toBe("w1");
		const handler = (p as unknown as { handleNotifyWakeup: (e: unknown) => Promise<null> })
			.handleNotifyWakeup;
		await handler
			.call(p, {
				id: "w1",
				source_site_id: STARTER,
				kind: "notify_wakeup",
				ref_id: null,
				idempotency_key: "notify:w1",
				stream_id: null,
				payload: WAKE_PAYLOAD,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				received_at: new Date().toISOString(),
				processed: 0,
				trace_context: null,
			})
			.catch(() => null);
	}

	const errorOf = () => JSON.parse(readExternalWakeTurn(db, "w1")?.outcome ?? "{}").body?.error;

	it("a stop from another host: the wake is a first claim, the mismatch is logged without text", async () => {
		const warnings: Array<{ msg: string; ctx: unknown }> = [];
		const p = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			new ModelRouter(new Map(), "m"),
			{ ...logger, warn: (msg: string, ctx?: unknown) => warnings.push({ msg, ctx }) },
			new TypedEventEmitter(),
		);
		await send(p, { wake_id: "w1" }, "other-host");
		await arrive(p);
		const link = readExternalWakeTurn(db, "w1");
		expect(link?.source_site).toBe(STARTER);
		expect(errorOf()).not.toBe(EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR);
		const logged = warnings.find((w) => w.msg.includes("stop from a host"));
		expect(logged?.ctx).toEqual({ wakeId: "w1", source: STARTER, stopSenders: ["other-host"] });
		expect(JSON.stringify(logged)).not.toContain("m-1");
	});

	it("a stop from the real starting host still refuses the wake", async () => {
		const { p } = processor();
		await send(p, { wake_id: "w1" });
		await arrive(p);
		expect(readExternalWakeTurn(db, "w1")?.state).toBe("refused");
		expect(errorOf()).toBe(EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR);
	});

	// Item 4: the repeated-wake path as on main: a dead-lettered answer under response:<wake id>
	// fences the resend and is not queued again.
	it("a repeated wake with a dead-lettered answer here leaves it dead, as on main", async () => {
		const { p } = processor();
		const body = { wake_id: "w1", turn_id: "t-1", status: "ok", final_message_id: null };
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at) VALUES ('w1', 'th1', ?, 'finished', ?, 'x', 'x')",
			[STARTER, JSON.stringify({ kind: "result", body })],
		);
		insertDurableWork(db, {
			id: "old-answer",
			target_site_id: STARTER,
			kind: "result",
			payload: JSON.stringify(body),
			idempotency_key: "response:w1",
			ref_id: "w1",
			source_site: SITE,
		});
		db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'expired' WHERE id = 'old-answer'",
		);
		await arrive(p);
		expect(
			db
				.query("SELECT id, claim_state FROM durable_work WHERE ref_id = 'w1' AND kind = 'result'")
				.all(),
		).toEqual([{ id: "old-answer", claim_state: "dead_letter" }]);
	});
});
