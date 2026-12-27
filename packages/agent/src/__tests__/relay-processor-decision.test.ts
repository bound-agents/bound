import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema } from "@bound/core";
import {
	type ChatParams,
	type DecisionParams,
	type DecisionResult,
	type LLMBackend,
	LLMError,
	ModelRouter,
	type StreamChunk,
} from "@bound/llm";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const NO_FALLBACK = {
	server_side_auto: false,
	publishes_allowed_targets: false,
	supports_fallback_credit: false,
};

type Decide = (params: DecisionParams) => Promise<DecisionResult>;

function decisionBackend(decide: Decide, seen: DecisionParams[] = []): LLMBackend {
	return {
		chat: () => {
			throw new Error("decision backend has no chat()");
		},
		decide: (params) => {
			seen.push(params);
			return decide(params);
		},
		capabilities: () => ({
			streaming: false,
			tool_use: false,
			system_prompt: false,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			max_context: 128_000,
			modality: "decision",
		}),
		fallbackSupport: () => NO_FALLBACK,
	};
}

function chatBackend(seen: ChatParams[] = []): LLMBackend {
	return {
		chat: async function* (params) {
			seen.push(params);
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
		fallbackSupport: () => NO_FALLBACK,
	};
}

const ANSWER: DecisionResult = {
	model: "jev-1.14",
	id: "dec_1",
	answers: { ok: { type: "noul", noul: 0.9 } },
	usage: {
		input_tokens: 1_000,
		output_tokens: 7,
		cache_read_tokens: 200,
		cache_write_tokens: null,
	},
	cost_usd: 0.0042,
	cost_breakdown: { input: 0.0042, output: 0, cacheRead: 0, cacheWrite: 0 },
};

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	db.close();
});

interface HealthCalls {
	success: string[];
	failure: Array<{ id: string; errorKind: string }>;
}

/** `paused` starts every route in a pause, since a success on a healthy route records nothing. */
function harness(backends: Array<[string, LLMBackend]>, logicalModel?: string, paused = false) {
	const router = new ModelRouter(
		new Map(backends),
		backends[0]?.[0] ?? "",
		undefined,
		new Map(backends.map(([id]) => [id, { id, provider: "test", model: id, logicalModel }])),
		undefined,
		Date.now,
		new Map(
			backends.map(([id]) => [id, { routeId: `target-site:test:${id}`, reasoningOrigin: id }]),
		),
	);
	if (paused) for (const [id] of backends) router.recordRouteFailure(id, { errorKind: "server" });
	const health: HealthCalls = { success: [], failure: [] };
	const recordSuccess = router.recordRouteSuccess.bind(router);
	const recordFailure = router.recordRouteFailure.bind(router);
	router.recordRouteSuccess = (id) => {
		health.success.push(id);
		recordSuccess(id);
	};
	router.recordRouteFailure = (id, info) => {
		health.failure.push({ id, errorKind: info.errorKind });
		recordFailure(id, info);
	};
	const processor = new RelayProcessor(
		db,
		"target-site",
		new Map(),
		router,
		logger,
		new TypedEventEmitter(),
	);
	return { processor, health };
}

function insertWork(row: {
	id: string;
	kind: "inference" | "cancel";
	payload: string;
	streamId?: string | null;
	refId?: string | null;
}): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, stream_id, payload, expires_at, source_site, received_at, claim_state, attempt_count, created_at)
		 VALUES (?, 'target-site', ?, ?, ?, ?, ?, ?, 'target-site', ?, 'pending', 0, ?)`,
		[
			row.id,
			row.kind,
			row.refId ?? null,
			row.id,
			row.streamId ?? null,
			row.payload,
			new Date(Date.now() + 60_000).toISOString(),
			now,
			now,
		],
	);
}

function decisionRequest(model: string): string {
	return JSON.stringify({
		threadId: "thread-dec",
		model,
		segments: [],
		nowMs: 0,
		timeout_ms: 5_000,
		decision: { state: "the customer wants a refund", questions: { ok: { type: "noul" } } },
	});
}

function rows(kind: string, column: "stream_id" | "ref_id", value: string) {
	return db
		.query(`SELECT payload FROM durable_work WHERE kind = ? AND ${column} = ?`)
		.all(kind, value) as Array<{ payload: string }>;
}

describe("RelayProcessor - relayed decide()", () => {
	it("answers with one stream_end done frame: input-only usage, priced cost, decision payload", async () => {
		const seen: DecisionParams[] = [];
		const { processor, health } = harness(
			[["jev", decisionBackend(async () => ANSWER, seen)]],
			undefined,
			true,
		);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork({ id, kind: "inference", streamId, payload: decisionRequest("jev") });

		const handle = processor.start(10);
		await waitFor(() => rows("stream_end", "stream_id", streamId).length > 0, {
			message: "decision stream_end not written",
		});
		handle.stop();

		expect(seen).toHaveLength(1);
		expect(seen[0]?.threadId).toBe("thread-dec");
		expect(seen[0]?.state).toBe("the customer wants a refund");
		expect(seen[0]?.questions).toEqual({ ok: { type: "noul" } });
		expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);

		const end = JSON.parse(rows("stream_end", "stream_id", streamId)[0]?.payload ?? "{}") as {
			chunks: StreamChunk[];
		};
		expect(end.chunks).toHaveLength(1);
		const done = end.chunks[0] as Extract<StreamChunk, { type: "done" }>;
		expect(done.type).toBe("done");
		expect(done.usage).toEqual({
			input_tokens: 1_000,
			output_tokens: 0,
			cache_read_tokens: 200,
			cache_write_tokens: null,
			estimated: false,
		});
		expect(done.cost_usd).toBe(0.0042);
		expect(done.cost_breakdown).toEqual({ input: 0.0042, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(done.pricing_source).toBe("provider_reported");
		expect(done.decision).toEqual({
			model: "jev-1.14",
			id: "dec_1",
			answers: { ok: { type: "noul", noul: 0.9 } },
		});
		expect(rows("error", "ref_id", id)).toHaveLength(0);
		expect(health.success).toEqual(["jev"]);
		expect(health.failure).toEqual([]);
	});

	it("omits cost fields when no pricing layer supplies a price", async () => {
		const unpriced: DecisionResult = {
			model: "jev-1.14",
			answers: { ok: { type: "noul", noul: 0.1 } },
			usage: {
				input_tokens: 5,
				output_tokens: 0,
				cache_read_tokens: null,
				cache_write_tokens: null,
			},
		};
		const { processor } = harness([["jev", decisionBackend(async () => unpriced)]]);
		const streamId = randomUUID();
		insertWork({
			id: randomUUID(),
			kind: "inference",
			streamId,
			payload: decisionRequest("jev"),
		});
		const handle = processor.start(10);
		await waitFor(() => rows("stream_end", "stream_id", streamId).length > 0, {
			message: "decision stream_end not written",
		});
		handle.stop();
		const end = JSON.parse(rows("stream_end", "stream_id", streamId)[0]?.payload ?? "{}") as {
			chunks: Array<Extract<StreamChunk, { type: "done" }>>;
		};
		const done = end.chunks[0];
		expect(done?.cost_usd).toBeUndefined();
		expect(done?.cost_breakdown).toBeUndefined();
		expect(done?.pricing_source).toBeUndefined();
		expect(done?.decision?.id).toBeUndefined();
	});

	it("records a route failure and writes a retriable error when decide() fails", async () => {
		const { processor, health } = harness([
			[
				"jev",
				decisionBackend(async () => {
					throw new LLMError("upstream exploded", "test", 500);
				}),
			],
		]);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork({ id, kind: "inference", streamId, payload: decisionRequest("jev") });
		const handle = processor.start(10);
		await waitFor(() => rows("error", "ref_id", id).length > 0, {
			message: "decision error response not written",
		});
		handle.stop();

		const error = JSON.parse(rows("error", "ref_id", id)[0]?.payload ?? "{}") as {
			error: string;
			retriable: boolean;
		};
		expect(error.error).toContain("upstream exploded");
		expect(error.retriable).toBe(true);
		expect(rows("stream_end", "stream_id", streamId)).toHaveLength(0);
		expect(health.success).toEqual([]);
		expect(health.failure).toHaveLength(1);
		expect(health.failure[0]?.id).toBe("jev");
	});

	it("aborts on a requester cancel without touching route health", async () => {
		let started = false;
		const { processor, health } = harness([
			[
				"jev",
				decisionBackend(
					(params) =>
						new Promise<DecisionResult>((_resolve, reject) => {
							started = true;
							params.signal?.addEventListener("abort", () => {
								const err = new Error("aborted");
								err.name = "AbortError";
								reject(err);
							});
						}),
				),
			],
		]);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork({ id, kind: "inference", streamId, payload: decisionRequest("jev") });
		const handle = processor.start(10);
		await waitFor(() => started, { message: "decide() never started" });
		insertWork({ id: randomUUID(), kind: "cancel", refId: id, payload: "{}" });
		await waitFor(() => rows("error", "ref_id", id).length > 0, {
			message: "cancel did not produce an error response",
		});
		handle.stop();

		const error = JSON.parse(rows("error", "ref_id", id)[0]?.payload ?? "{}") as {
			error: string;
		};
		expect(error.error).toContain("cancelled by requester");
		expect(rows("stream_end", "stream_id", streamId)).toHaveLength(0);
		expect(health.success).toEqual([]);
		expect(health.failure).toEqual([]);
	});

	it("discards an answer that resolves after the requester cancelled", async () => {
		let release: (() => void) | undefined;
		const { processor, health } = harness([
			[
				"jev",
				decisionBackend(
					() =>
						new Promise<DecisionResult>((resolve) => {
							release = () => resolve(ANSWER);
						}),
				),
			],
		]);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork({ id, kind: "inference", streamId, payload: decisionRequest("jev") });
		const handle = processor.start(10);
		await waitFor(() => release !== undefined, { message: "decide() never started" });
		const cancelId = randomUUID();
		insertWork({ id: cancelId, kind: "cancel", refId: id, payload: "{}" });
		// Release only after the cancel row is consumed (the abort has fired).
		await waitFor(
			() =>
				(
					db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(cancelId) as {
						claim_state: string;
					} | null
				)?.claim_state === "consumed",
			{ message: "cancel row not consumed" },
		);
		release?.();
		await waitFor(() => rows("error", "ref_id", id).length > 0, {
			message: "late answer did not produce an error response",
		});
		handle.stop();
		expect(rows("stream_end", "stream_id", streamId)).toHaveLength(0);
		expect(health.success).toEqual([]);
	});

	it("rejects a decision request addressed to a chat backend", async () => {
		const { processor, health } = harness([["chat-model", chatBackend()]]);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork({ id, kind: "inference", streamId, payload: decisionRequest("chat-model") });
		const handle = processor.start(10);
		await waitFor(() => rows("error", "ref_id", id).length > 0, {
			message: "chat-backend decision error not written",
		});
		handle.stop();

		const error = JSON.parse(rows("error", "ref_id", id)[0]?.payload ?? "{}") as {
			error: string;
			retriable: boolean;
		};
		expect(error.error).toContain("is not a decision model");
		expect(error.retriable).toBe(false);
		expect(rows("stream_end", "stream_id", streamId)).toHaveLength(0);
		expect(health.success).toEqual([]);
		expect(health.failure).toEqual([]);
	});
});

describe("RelayProcessor - inference route identity and modality", () => {
	it.each([
		{ requestsDecision: false, model: "a-decision" },
		{ requestsDecision: true, model: "b-chat" },
		{ requestsDecision: false, model: "mixed", routeId: "target-site:test:a-decision" },
		{ requestsDecision: true, model: "mixed", routeId: "target-site:test:b-chat" },
	])(
		"rejects an explicit incompatible backend without calling either driver (%j)",
		async ({ requestsDecision, model, routeId }) => {
			const { chat, decide, health, error } = await dispatchMixed(requestsDecision, model, routeId);
			expect(error).toMatchObject({ retriable: false });
			expect(error?.error).toContain(
				requestsDecision ? "not a decision model" : "not a chat model",
			);
			expect(chat).toHaveLength(0);
			expect(decide).toHaveLength(0);
			expect(health).toEqual({ success: [], failure: [] });
		},
	);

	it.each([
		{ requestsDecision: false, expectedId: "b-chat" },
		{ requestsDecision: true, expectedId: "a-decision" },
		{ requestsDecision: false, expectedId: "z-chat", routeId: "target-site:test:z-chat" },
		{ requestsDecision: true, expectedId: "z-decision", routeId: "target-site:test:z-decision" },
	])(
		"dispatches compatible routes in a mixed alias and honors a selected sibling (%j)",
		async ({ requestsDecision, expectedId, routeId }) => {
			const { chat, decide, health, error } = await dispatchMixed(
				requestsDecision,
				"mixed",
				routeId,
			);
			expect(error).toBeNull();
			expect(health).toEqual({ success: [expectedId], failure: [] });
			expect(chat).toHaveLength(requestsDecision ? 0 : 1);
			expect(decide).toHaveLength(requestsDecision ? 1 : 0);
			expect((requestsDecision ? decide : chat)[0]).not.toHaveProperty("model");
		},
	);

	it("does not silently substitute a sibling for a vanished selected route", async () => {
		const { chat, decide, health, error } = await dispatchMixed(
			false,
			"mixed",
			"target-site:other:b-chat",
		);
		expect(error?.error).toContain("Model not available on this host");
		expect(chat).toHaveLength(0);
		expect(decide).toHaveLength(0);
		expect(health).toEqual({ success: [], failure: [] });
	});
});

async function dispatchMixed(requestsDecision: boolean, model: string, routeId?: string) {
	const chat: ChatParams[] = [];
	const decide: DecisionParams[] = [];
	const { processor, health } = harness(
		[
			["a-decision", decisionBackend(async () => ANSWER, decide)],
			["b-chat", chatBackend(chat)],
			["z-chat", chatBackend(chat)],
			["z-decision", decisionBackend(async () => ANSWER, decide)],
		],
		"mixed",
		true,
	);
	const id = randomUUID();
	const streamId = randomUUID();
	const body = requestsDecision
		? JSON.parse(decisionRequest(model))
		: { model, segments: [], nowMs: 0 };
	insertWork({
		id,
		kind: "inference",
		streamId,
		payload: JSON.stringify({ ...body, route_id: routeId }),
	});
	const handle = processor.start(10);
	try {
		await waitFor(
			() =>
				rows("error", "ref_id", id).length + rows("stream_end", "stream_id", streamId).length > 0,
		);
		const raw = rows("error", "ref_id", id)[0];
		return { chat, decide, health, error: raw ? JSON.parse(raw.payload) : null };
	} finally {
		handle.stop();
	}
}
