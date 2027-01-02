import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { ModelRouter } from "@bound/llm";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import { type ExternalTurnProvider, RelayProcessor } from "../relay-processor";

// #1085 R-ET74, R-ET155 to R-ET158: a notification that reaches the route host while the
// thread's external turn runs there is offered to the harness as a further prompt first.
// Taken: no native turn and no held row. Refused, thrown or unsupported: held as before.

const SITE = "route-host";
const STARTER = "starter";
const THREAD = "th-steer";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db: Database;

beforeEach(() => {
	db = new (require("bun:sqlite").Database)(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});
afterEach(() => db.close());

function openTurn(): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at) VALUES ('w1', ?, ?, 'open', 't-1', ?)",
		[THREAD, STARTER, now],
	);
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, status, host_origin) VALUES ('t-1', ?, 'turn-model', 0, 0, ?, 'open', ?)",
		[THREAD, now, SITE],
	);
}

type Steer = NonNullable<ExternalTurnProvider["steer"]>;

function processor(steer?: Steer): RelayProcessor {
	const p = new RelayProcessor(
		db,
		SITE,
		new Map<string, MCPClient>(),
		new ModelRouter(new Map(), "m"),
		logger,
		new TypedEventEmitter(),
	);
	p.setExternalTurnProvider({
		start: async () => {},
		stop: async () => true,
		...(steer && { steer }),
	});
	return p;
}

async function notify(
	p: RelayProcessor,
	content = "steer me",
	notification: Record<string, unknown> = { type: "proactive", content },
): Promise<void> {
	const id = randomUUID();
	await (p as unknown as { handleNotifyWakeup: (e: unknown) => Promise<null> }).handleNotifyWakeup({
		id,
		source_site_id: STARTER,
		kind: "notify_wakeup",
		ref_id: null,
		idempotency_key: `notify:${id}`,
		stream_id: null,
		payload: JSON.stringify({
			thread_id: THREAD,
			payload: notification,
		}),
		expires_at: new Date(Date.now() + 60_000).toISOString(),
		received_at: new Date().toISOString(),
		processed: 0,
		trace_context: null,
	});
}

const queued = () =>
	(
		db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE json_extract(payload, '$.thread_id') = ?",
			)
			.get(THREAD) as { n: number }
	).n;

describe("route-host steering of a running external turn", () => {
	it("a steer the harness accepts queues nothing and starts no native turn (R-ET155)", async () => {
		openTurn();
		const calls: Array<{ threadId: string; prompt: Parameters<Steer>[1] }> = [];
		const p = processor(async (threadId, prompt) => {
			calls.push({ threadId, prompt });
			return { accepted: true };
		});
		await notify(p, "look at this");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.threadId).toBe(THREAD);
		expect(calls[0]?.prompt.text).toContain("look at this");
		expect(calls[0]?.prompt.messageId).toBeTruthy();
		// The running turn's model, since the notification names none.
		expect(calls[0]?.prompt.model).toBe("turn-model");
		expect(queued()).toBe(0);
	});

	it("a refused steer is held for the turn as before (R-ET156)", async () => {
		openTurn();
		const p = processor(async () => ({ accepted: false, reason: "busy" }));
		await notify(p);
		expect(queued()).toBe(1);
	});

	it("a steer that throws is held for the turn as before", async () => {
		openTurn();
		const p = processor(async () => {
			throw new Error("harness gone");
		});
		await notify(p);
		expect(queued()).toBe(1);
	});

	it("a provider without steer holds the notification (R-ET157)", async () => {
		openTurn();
		await notify(processor());
		expect(queued()).toBe(1);
	});

	it("no running external turn: steer is never called and the notification is ordinary (R-ET158)", async () => {
		let called = 0;
		const p = processor(async () => {
			called++;
			return { accepted: true };
		});
		await notify(p);
		expect(called).toBe(0);
		expect(queued()).toBe(1);
	});

	it("a typed payload such as a background result is never steered and is stored as a row", async () => {
		openTurn();
		let called = 0;
		const p = processor(async () => {
			called++;
			return { accepted: true };
		});
		await notify(p, "", {
			type: "background_result",
			aux_thread: "aux-1",
			content: { report: "the aux report" },
		});
		expect(called).toBe(0);
		expect(queued()).toBe(1);
	});
});
