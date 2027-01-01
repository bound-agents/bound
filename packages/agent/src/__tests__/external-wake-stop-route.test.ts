import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	claimLocalDurableWork,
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
});
