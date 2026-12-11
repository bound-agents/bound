import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { type LLMBackend, ModelRouter, type StreamChunk } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { runDecision } from "../decision-inference";
import { createRelayBackend } from "../relay-backend";
import type { EligibleHost } from "../relay-router";

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const REMOTE = "remote-spoke";

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});

afterEach(() => {
	db.close();
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return true;
		await new Promise((r) => setTimeout(r, 10));
	}
	return false;
}

function seedHost(models?: unknown[]): void {
	const now = new Date().toISOString();
	db.prepare(
		"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, ?, 0, 1)",
	).run(REMOTE, "remote-spoke.local", models ? JSON.stringify(models) : null, now, now);
}

const host: EligibleHost = {
	site_id: REMOTE,
	host_name: "remote-spoke.local",
	sync_url: null,
	online_at: new Date().toISOString(),
	modified_at: new Date().toISOString(),
};

function outboundInference(): { stream_id: string; payload: string } | null {
	return db
		.prepare(
			"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference' ORDER BY created_at DESC LIMIT 1",
		)
		.get() as { stream_id: string; payload: string } | null;
}

/** Seed one peer stream response for `streamId` and wake the awaiter. */
function respond(
	eventBus: TypedEventEmitter,
	streamId: string,
	kind: "stream_chunk" | "stream_end",
	chunks: StreamChunk[],
	seq = 0,
): void {
	const now = new Date().toISOString();
	const id = `${kind}-${seq}-${streamId}`;
	db.prepare(
		`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, stream_id, payload, expires_at, received_at, claim_state, attempt_count, created_at, source_site)
		 VALUES (?, 'local-spoke', ?, NULL, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
	).run(
		id,
		kind,
		`stream:${streamId}:${kind}:${id}`,
		streamId,
		JSON.stringify({ seq, chunks }),
		new Date(Date.now() + 300_000).toISOString(),
		now,
		now,
		REMOTE,
	);
	eventBus.emit("relay:inbox", { stream_id: streamId, kind });
}

const DONE: Extract<StreamChunk, { type: "done" }> = {
	type: "done",
	usage: {
		input_tokens: 800,
		output_tokens: 0,
		cache_read_tokens: 100,
		cache_write_tokens: null,
		estimated: false,
	},
	cost_usd: 0.0031,
	cost_breakdown: { input: 0.0031, output: 0, cacheRead: 0, cacheWrite: 0 },
	pricing_source: "provider_reported",
	decision: { model: "jev-1.14", id: "dec_9", answers: { ok: { type: "noul", noul: 0.4 } } },
};

const QUESTIONS = { ok: { type: "noul" as const, instructions: "Refund requested?" } };

function relayBackend(eventBus: TypedEventEmitter): LLMBackend {
	seedHost();
	return createRelayBackend({ db, eventBus, siteId: "local-spoke", logger }, [host], "jev", 5_000);
}

describe("createRelayBackend().decide()", () => {
	it("requires a threadId", async () => {
		const backend = relayBackend(new TypedEventEmitter());
		await expect(
			backend.decide?.({ threadId: "", state: "s", questions: QUESTIONS }) ?? Promise.resolve(),
		).rejects.toThrow("Relayed decision requires a Bound threadId");
	});

	it("sends an empty-segment decision carrier and rebuilds the peer's answer", async () => {
		const eventBus = new TypedEventEmitter();
		const backend = relayBackend(eventBus);
		const pending = backend.decide?.({
			threadId: "thread-r1",
			state: "the customer wants a refund",
			questions: QUESTIONS,
		});
		expect(await waitFor(() => outboundInference() !== null)).toBe(true);
		const row = outboundInference();
		if (!row) throw new Error("no outbound inference row");
		const payload = JSON.parse(row.payload) as Record<string, unknown>;
		expect(payload.threadId).toBe("thread-r1");
		expect(payload.model).toBe("jev");
		expect(payload.segments).toEqual([]);
		expect(payload.timeout_ms).toBe(5_000);
		expect(payload.decision).toEqual({
			state: "the customer wants a refund",
			questions: QUESTIONS,
		});
		expect(payload.tools).toBeUndefined();
		expect(payload.system).toBeUndefined();

		respond(eventBus, row.stream_id, "stream_end", [DONE]);
		const result = await pending;
		expect(result).toEqual({
			model: "jev-1.14",
			id: "dec_9",
			answers: { ok: { type: "noul", noul: 0.4 } },
			usage: {
				input_tokens: 800,
				output_tokens: 0,
				cache_read_tokens: 100,
				cache_write_tokens: null,
			},
			cost_usd: 0.0031,
			cost_breakdown: { input: 0.0031, output: 0, cacheRead: 0, cacheWrite: 0 },
			pricing_source: "provider_reported",
		});
	});

	it("throws a peer error chunk", async () => {
		const eventBus = new TypedEventEmitter();
		const backend = relayBackend(eventBus);
		const pending = backend.decide?.({ threadId: "thread-r2", state: "s", questions: QUESTIONS });
		const settled = pending?.then(
			() => null,
			(err: unknown) => err,
		);
		expect(await waitFor(() => outboundInference() !== null)).toBe(true);
		const row = outboundInference();
		if (!row) throw new Error("no outbound inference row");
		respond(eventBus, row.stream_id, "stream_end", [
			{ type: "error", error: "peer decision backend failed" },
		]);
		const err = await settled;
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain("peer decision backend failed");
	});

	it("throws when the stream ends without a done chunk", async () => {
		const eventBus = new TypedEventEmitter();
		const backend = relayBackend(eventBus);
		const pending = backend.decide?.({ threadId: "thread-r3", state: "s", questions: QUESTIONS });
		const settled = pending?.then(
			() => null,
			(err: unknown) => err,
		);
		expect(await waitFor(() => outboundInference() !== null)).toBe(true);
		const row = outboundInference();
		if (!row) throw new Error("no outbound inference row");
		respond(eventBus, row.stream_id, "stream_end", []);
		const err = await settled;
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain('Relayed decision for "jev" ended without a result');
	});
});

describe("runDecision remote path", () => {
	it("relays to the advertising peer and records the peer's cost on the turn", async () => {
		seedHost([{ id: "jev", capabilities: { max_context: 128_000, modality: "decision" } }]);
		const chatOnly: LLMBackend = {
			chat: async function* () {
				yield { type: "text", content: "hi" } as StreamChunk;
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				extended_thinking: false,
				max_context: 8_000,
			}),
			fallbackSupport: () => ({
				server_side_auto: false,
				publishes_allowed_targets: false,
				supports_fallback_credit: false,
			}),
		};
		const eventBus = new TypedEventEmitter();
		const router = new ModelRouter(new Map([["chat-model", chatOnly]]), "chat-model");
		const pending = runDecision(
			{
				db,
				modelRouter: router,
				siteId: "local-spoke",
				eventBus,
				logger: logger as never,
				// Local operator pricing must NOT override the peer's authoritative cost.
				backends: [{ id: "jev", price_per_m_input: 1_000 }] as never,
			},
			{ model: "jev", threadId: "thread-remote", state: "s", questions: QUESTIONS },
		);
		expect(await waitFor(() => outboundInference() !== null)).toBe(true);
		const row = outboundInference();
		if (!row) throw new Error("no outbound inference row");
		expect((JSON.parse(row.payload) as { decision?: unknown }).decision).toBeDefined();
		respond(eventBus, row.stream_id, "stream_end", [DONE]);

		const outcome = await pending;
		expect(outcome.kind).toBe("remote");
		expect(outcome.modelId).toBe("jev");
		expect(outcome.cost_usd).toBe(0.0031);
		expect(outcome.answers.ok).toEqual({ type: "noul", noul: 0.4 });

		const turn = db
			.query(
				"SELECT model_id, tokens_in, tokens_out, tokens_cache_read, cost_usd, cost_breakdown, status FROM turns WHERE thread_id = ?",
			)
			.get("thread-remote") as {
			model_id: string;
			tokens_in: number;
			tokens_out: number;
			tokens_cache_read: number;
			cost_usd: number;
			cost_breakdown: string;
			status: string;
		};
		expect(turn.model_id).toBe("jev");
		expect(turn.tokens_in).toBe(800);
		expect(turn.tokens_out).toBe(0);
		expect(turn.tokens_cache_read).toBe(100);
		expect(turn.cost_usd).toBe(0.0031);
		expect(JSON.parse(turn.cost_breakdown)).toEqual({
			input: 0.0031,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			source: "provider_reported",
		});
		expect(turn.status).toBe("ok");
	});
});
