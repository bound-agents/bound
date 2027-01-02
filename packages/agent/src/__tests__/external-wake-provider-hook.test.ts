import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	endExternalTurn,
	type HeldWork,
	insertRow,
	openExternalTurn,
	readExternalWakeTurn,
} from "@bound/core";
import { ModelRouter } from "@bound/llm";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import { type ExternalTurnProvider, RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

// #1085 piece 14f: a route host with an external-turn provider hands an accepted wake to
// the provider's start, with the claim that lets openExternalTurn acknowledge it.

const SITE = "route-site";
const T0 = "2026-01-01T00:00:00.000Z";
const LOST_CLAIM = "Lost durable relay claim before acknowledgement";
let db: Database;
let logged: string[];
const logger: Logger = {
	info: () => {},
	debug: () => {},
	warn: (msg: string) => {
		logged.push(msg);
	},
	error: (msg: string) => {
		logged.push(msg);
	},
};

beforeEach(() => {
	logged = [];
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	insertRow(
		db,
		"threads",
		{
			id: "thread-x",
			user_id: "u",
			interface: "web",
			host_origin: SITE,
			created_at: T0,
			last_message_at: T0,
			modified_at: T0,
		} as never,
		SITE,
	);
});
afterEach(() => db.close());

const wake = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	thread_id: "thread-x",
	model: "gemini-4-neon",
	route_id: "site-a:antigravity:gemini-4-neon",
	thinking_level: "high",
	triggers: [],
	trigger_count: 0,
	repeated: { known: true, keys: [], hashes: {} },
	owner_user_id: "u",
	agent: { kind: "main" },
	tools: [{ name: "memory" }],
	file_read_scope: "all",
	context: {
		identity: "p",
		stable: "s",
		project: null,
		history: [],
		history_sources: [],
		varying: "",
	},
	...extra,
});

function queueWake(payload: Record<string, unknown> = wake()): string {
	const id = randomUUID();
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, ?, 'notify_wakeup', ?, ?, 'pending', 0, ?, ?, ?, ?)`,
		[
			id,
			SITE,
			JSON.stringify(payload),
			id,
			now,
			new Date(Date.now() + 60000).toISOString(),
			SITE,
			now,
		],
	);
	return id;
}

function processor(provider: ExternalTurnProvider | null): RelayProcessor {
	const p = new RelayProcessor(
		db,
		SITE,
		new Map<string, MCPClient>(),
		new ModelRouter(new Map(), "m"),
		logger,
		new TypedEventEmitter(),
	);
	p.setExternalTurnProvider(provider);
	return p;
}

const pass = (p: RelayProcessor) =>
	(p as unknown as { processPendingDurableWork: () => Promise<void> }).processPendingDurableWork();

const answers = (id: string) =>
	db
		.query<{ kind: string; payload: string }, [string]>(
			"SELECT kind, payload FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error')",
		)
		.all(id);

const workState = (id: string) =>
	db
		.query<{ claim_state: string }, [string]>("SELECT claim_state FROM durable_work WHERE id = ?")
		.get(id)?.claim_state;

const turnStatus = (id: string) =>
	db.query<{ status: string }, [string]>("SELECT status FROM turns WHERE id = ?").get(id)?.status;

const openIn = (held: readonly HeldWork[]) =>
	openExternalTurn(
		db,
		held,
		{
			thread_id: "thread-x",
			model_id: "gemini-4-neon",
			route_id: "site-a:antigravity:gemini-4-neon",
			session_id: "session-1",
		},
		SITE,
	);

const noStop = async () => false;

describe("external-turn provider acceptance (piece 14f)", () => {
	it("without a provider, a complete wake keeps the unsupported refusal", async () => {
		const p = processor(null);
		const id = queueWake();
		await pass(p);
		const rows = answers(id);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.kind).toBe("error");
		expect(JSON.parse(rows[0]?.payload ?? "{}")).toMatchObject({
			error: "external wake unsupported: no external-turn provider on this host",
			code: "external_wake_refused",
			retriable: false,
		});
		expect(readExternalWakeTurn(db, id)?.state).toBe("refused");
		expect(workState(id)).toBe("consumed");
	});

	it("a wake that fails a receiver check is refused and never reaches the provider", async () => {
		let calls = 0;
		const p = processor({
			start: async () => {
				calls++;
			},
			stop: noStop,
		});
		const id = queueWake(wake({ thread_id: "thread-absent" }));
		await pass(p);
		expect(calls).toBe(0);
		expect(String(JSON.parse(answers(id)[0]?.payload ?? "{}").error)).toMatch(/thread/);
		expect(readExternalWakeTurn(db, id)?.state).toBe("refused");
	});

	it("hands the claimed wake to start; a turn it opens and ends is answered once, acked once", async () => {
		const seen: Array<Parameters<ExternalTurnProvider["start"]>[0]> = [];
		const opened: Array<string | null> = [];
		const p = processor({
			start: async (w) => {
				seen.push(w);
				const turnId = openIn(w.held);
				opened.push(turnId);
				if (turnId) endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE);
			},
			stop: noStop,
		});
		const id = queueWake();
		await pass(p);
		await waitFor(() => answers(id).length > 0);
		await pass(p);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.wakeId).toBe(id);
		expect(seen[0]?.payload.thread_id).toBe("thread-x");
		expect(seen[0]?.held).toEqual([{ id, claimToken: expect.any(String) }]);
		expect(opened).toEqual([id]);
		const rows = answers(id);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.kind).toBe("result");
		expect(JSON.parse(rows[0]?.payload ?? "{}").status).toBe("ok");
		expect(readExternalWakeTurn(db, id)?.state).toBe("finished");
		expect(workState(id)).toBe("consumed");
		expect(logged).not.toContain(LOST_CLAIM);
	});

	it("a start that throws before the turn opens is refused once and its row is consumed", async () => {
		let calls = 0;
		const p = processor({
			start: async () => {
				calls++;
				throw new Error("harness failed: detail-xyz");
			},
			stop: noStop,
		});
		const id = queueWake();
		await pass(p);
		await waitFor(() => answers(id).length > 0);
		await pass(p);
		await pass(p);
		expect(calls).toBe(1);
		const rows = answers(id);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.kind).toBe("error");
		const body = JSON.parse(rows[0]?.payload ?? "{}");
		expect(body).toMatchObject({ code: "external_wake_refused", retriable: false });
		expect(JSON.stringify(body)).not.toContain("detail-xyz");
		expect(readExternalWakeTurn(db, id)?.state).toBe("refused");
		expect(workState(id)).toBe("consumed");
	});

	it("a start that resolves without opening a turn is refused the same way", async () => {
		const p = processor({ start: async () => {}, stop: noStop });
		const id = queueWake();
		await pass(p);
		await waitFor(() => answers(id).length > 0);
		expect(answers(id)).toHaveLength(1);
		expect(readExternalWakeTurn(db, id)?.state).toBe("refused");
		expect(workState(id)).toBe("consumed");
	});

	it("a start that throws after opening its turn settles the turn interrupted, answered once", async () => {
		const p = processor({
			start: async (w) => {
				openIn(w.held);
				throw new Error("lost the harness");
			},
			stop: noStop,
		});
		const id = queueWake();
		await pass(p);
		await waitFor(() => answers(id).length > 0);
		await pass(p);
		const rows = answers(id);
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]?.payload ?? "{}").status).toBe("interrupted");
		expect(readExternalWakeTurn(db, id)?.state).toBe("finished");
		expect(turnStatus(id)).toBe("aborted");
		expect(workState(id)).toBe("consumed");
	});

	it("the relay lane does not wait for the turn; the answer follows when it ends", async () => {
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const p = processor({
			start: async (w) => {
				const turnId = openIn(w.held);
				await gate;
				if (turnId) endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE);
			},
			stop: noStop,
		});
		const id = queueWake();
		await pass(p);
		expect(readExternalWakeTurn(db, id)?.state).toBe("open");
		expect(answers(id)).toHaveLength(0);
		release();
		await waitFor(() => answers(id).length > 0);
		expect(answers(id)).toHaveLength(1);
		expect(readExternalWakeTurn(db, id)?.state).toBe("finished");
	});

	it("a stop for the running turn goes to the provider's stop", async () => {
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const stops: unknown[] = [];
		let stopped = false;
		const p = processor({
			start: async (w) => {
				const turnId = openIn(w.held);
				await gate;
				// A confirmed stop means the turn writes nothing more (ExternalTurnStopper).
				if (turnId && !stopped) endExternalTurn(db, turnId, { status: "ok", prompts: [] }, SITE);
			},
			stop: async (target) => {
				stops.push(target);
				stopped = true;
				release();
				return true;
			},
		});
		const id = queueWake();
		await pass(p);
		const own = (
			p as unknown as { stopOwnExternalWake: (w: string, t: string) => Promise<unknown> }
		).stopOwnExternalWake.bind(p);
		expect(await own(id, "thread-x")).toMatchObject({ status: "applied", run_stopped: true });
		expect(stops).toEqual([{ wakeId: id, turnId: id }]);
		await waitFor(() => answers(id).length > 0);
		await new Promise((r) => setTimeout(r, 20));
		const rows = answers(id);
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]?.payload ?? "{}").status).toBe("aborted");
		expect(turnStatus(id)).toBe("aborted");
	});

	it("a stop that waits for start to return ends the turn aborted, with no interruption notice", async () => {
		let abort = () => {};
		const aborted = new Promise<void>((r) => {
			abort = r;
		});
		let running: Promise<void> = Promise.resolve();
		const p = processor({
			start: (w) => {
				running = (async () => {
					openIn(w.held);
					await aborted;
				})();
				return running;
			},
			stop: async () => {
				abort();
				await running;
				return true;
			},
		});
		const id = queueWake();
		await pass(p);
		expect(readExternalWakeTurn(db, id)?.state).toBe("open");
		const own = (
			p as unknown as { stopOwnExternalWake: (w: string, t: string) => Promise<unknown> }
		).stopOwnExternalWake.bind(p);
		expect(await own(id, "thread-x")).toMatchObject({ status: "applied", run_stopped: true });
		await waitFor(() => answers(id).length > 0);
		await new Promise((r) => setTimeout(r, 20));
		const rows = answers(id);
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]?.payload ?? "{}").status).toBe("aborted");
		expect(turnStatus(id)).toBe("aborted");
		const alerts = db
			.query<{ n: number }, [string]>(
				"SELECT count(*) AS n FROM messages WHERE thread_id = ? AND role = 'alert'",
			)
			.get("thread-x")?.n;
		expect(alerts).toBe(0);
	});
});
