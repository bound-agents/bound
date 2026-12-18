import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter, makeRouteId } from "@bound/llm";
import { relaySchema, TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";

/**
 * #684 regression: a loop runs on spoke A (the spoke its client is attached
 * to). The logical model's preferred routes live on spoke B — two Bedrock
 * routes that throttle and a Copilot route that is quota-exhausted or already
 * excluded — and A has a healthy eligible local route. When B exhausts before
 * any output is committed, control returns to A's remaining eligible routes
 * inside the same turn: no user bump, no duplicated output, no tool replay.
 * Explicit pins stay pinned, and with no eligible local route the terminal
 * error records why each untried route was excluded.
 */

const SITE_A = "spoke-a";
const SITE_B = "spoke-b";
const B_BEDROCK_1 = `${SITE_B}:bedrock:m1-east`;
const B_BEDROCK_2 = `${SITE_B}:bedrock:m1-west`;
const B_COPILOT = `${SITE_B}:github-copilot:m1`;
const A_LOCAL = makeRouteId(SITE_A, "openai-compatible", "codex");
const TWELVE_DAYS_MS = 12 * 24 * 60 * 60 * 1000;

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

const USAGE = {
	input_tokens: 10,
	output_tokens: 5,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};
/** Loop-end summary extraction shares the routes; tests count only turn inference. */
function isSummaryRequest(system: unknown): boolean {
	return typeof system === "string" && system.startsWith("You are maintaining a running summary");
}
type Answer = { kind: "error" | "stream_end"; payload: unknown };

const throttled = (): Answer => ({
	kind: "error",
	payload: {
		error: "ThrottlingException: Too many requests, please wait before trying again.",
		retriable: true,
		provider: "bedrock",
		status_code: 429,
	},
});

const quotaExhausted = (): Answer => {
	const resetsAt = Date.now() + TWELVE_DAYS_MS;
	return {
		kind: "error",
		payload: {
			error: "You have exceeded your monthly quota",
			retriable: false,
			provider: "github-copilot",
			status_code: 402,
			retry_after_ms: TWELVE_DAYS_MS,
			resets_at: resetsAt,
		},
	};
};

const toolUseAnswer = (id: string): Answer => ({
	kind: "stream_end",
	payload: {
		seq: 0,
		chunks: [
			{ type: "tool_use_start", id, name: "bash" },
			{ type: "tool_use_args", id, partial_json: '{"command":"echo once"}' },
			{ type: "tool_use_end", id },
			{ type: "done", usage: USAGE },
		],
	},
});

/** Local route on A: yields one scripted response per call, then plain text. */
class ScriptedBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly script: Array<() => AsyncGenerator<StreamChunk>> = []) {}
	/** Summary extraction calls, kept out of `calls` (it runs fire-and-forget after the loop). */
	summaryCalls = 0;
	async *chat(params?: { system?: string }): AsyncGenerator<StreamChunk> {
		if (isSummaryRequest(params?.system)) {
			this.summaryCalls++;
			yield { type: "text" as const, content: "summary" };
			yield { type: "done" as const, usage: USAGE };
			return;
		}
		const step = this.script[this.calls];
		this.calls++;
		if (step) {
			yield* step();
			return;
		}
		yield { type: "text" as const, content: `served by A (${this.calls})` };
		yield { type: "done" as const, usage: USAGE };
	}
	capabilities() {
		return CAPS;
	}
}

function localToolUse(id: string): () => AsyncGenerator<StreamChunk> {
	return async function* () {
		yield { type: "tool_use_start" as const, id, name: "bash" };
		yield { type: "tool_use_args" as const, id, partial_json: '{"command":"echo once"}' };
		yield { type: "tool_use_end" as const, id };
		yield { type: "done" as const, usage: USAGE };
	};
}

function makeRouter(backend: LLMBackend): ModelRouter {
	return new ModelRouter(
		new Map<string, LLMBackend>([["codex", backend]]),
		"codex",
		undefined,
		new Map<string, BackendConfig>([
			["codex", { id: "codex", provider: "openai-compatible", model: "m1", logicalModel: "m1" }],
		]),
		undefined,
		Date.now,
		new Map([["codex", { routeId: A_LOCAL, reasoningOrigin: `${SITE_A}:openai-compatible` }]]),
	);
}

describe("#684: exhaustion on spoke B returns control to spoke A's eligible routes", () => {
	let db: Database;
	let threadId: string;
	let eventBus: TypedEventEmitter;
	let execCalls: number;
	const responders: Array<ReturnType<typeof setInterval>> = [];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		eventBus = new TypedEventEmitter();
		execCalls = 0;
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
			[
				SITE_B,
				"spoke-b-host",
				JSON.stringify(
					[B_BEDROCK_1, B_BEDROCK_2, B_COPILOT].map((routeId) => ({
						id: "m1",
						logical_model: "m1",
						route_id: routeId,
						capabilities: CAPS,
					})),
				),
				now,
				now,
			],
		);
		// The client is attached to A: the loop and its session live here.
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint) VALUES (?, 'test-user', 'boundless', ?, ?, ?, ?, 0, 'm1')",
			[threadId, SITE_A, now, now, now],
		);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, deleted, modified_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
			[randomUUID(), "conn-a", threadId, SITE_A, now, now],
		);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "m1",
				route_order: JSON.stringify([B_BEDROCK_1, B_BEDROCK_2, B_COPILOT, A_LOCAL]),
				fallback_policy: null,
				deleted: 0,
				modified_at: now,
			},
			SITE_A,
		);
	});

	afterEach(() => {
		for (const handle of responders.splice(0)) clearInterval(handle);
		db.close();
	});

	/** Spoke B's executor: answer the n-th request to `routeId` with `answers[n]` (last repeats). */
	function serveOnB(routeId: string, answers: Array<() => Answer>): void {
		serveOn(SITE_B, SITE_A, routeId, answers);
	}

	/** `executor`'s relay executor answering requests that `requester` sent for `routeId`. */
	function serveOn(
		executor: string,
		requester: string,
		routeId: string,
		answers: Array<() => Answer>,
	): void {
		const seen = new Set<string>();
		responders.push(
			setInterval(() => {
				const rows = db
					.query(
						"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ? ORDER BY created_at",
					)
					.all(executor) as Array<{ stream_id: string; payload: string }>;
				for (const row of rows) {
					if (seen.has(row.stream_id)) continue;
					if (JSON.parse(row.payload).route_id !== routeId) continue;
					const answer = answers[Math.min(seen.size, answers.length - 1)];
					seen.add(row.stream_id);
					const { kind, payload } = answer();
					const now = new Date();
					db.prepare(
						`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
						 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
					).run(
						randomUUID(),
						requester,
						kind,
						JSON.stringify(payload),
						`stream:${row.stream_id}:${kind}:0`,
						now.toISOString(),
						new Date(now.getTime() + 300_000).toISOString(),
						now.toISOString(),
						row.stream_id,
						executor,
					);
					eventBus.emit("relay:inbox", { stream_id: row.stream_id, kind });
				}
			}, 20),
		);
	}

	function requestsTo(routeId: string, executor: string = SITE_B): number {
		const rows = db
			.query("SELECT payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?")
			.all(executor) as Array<{ payload: string }>;
		return rows.filter((row) => {
			const payload = JSON.parse(row.payload);
			return payload.route_id === routeId && !isSummaryRequest(payload.system);
		}).length;
	}

	function makeLoop(router: ModelRouter, modelId = "m1", streamed?: StreamChunk[]): MainAgentLoop {
		return makeLoopOn(SITE_A, router, { modelId, streamed });
	}

	function makeLoopOn(
		siteId: string,
		router: ModelRouter,
		opts: { modelId?: string; streamed?: StreamChunk[]; firstTokenTimeoutMs?: number } = {},
	): MainAgentLoop {
		const relay = relaySchema.parse({
			first_token_timeout_ms: opts.firstTokenTimeoutMs ?? 1000,
			inference_timeout_ms: 3000,
		});
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus,
			hostName: `${siteId}-host`,
			siteId,
			optionalConfig: { sync: { ok: true, value: { relay } } },
		} as unknown as AppContext;
		const sandbox = {
			exec: async () => {
				execCalls++;
				return { stdout: "once", stderr: "", exitCode: 0 };
			},
		};
		const streamed = opts.streamed;
		return new MainAgentLoop(ctx, sandbox, router, {
			threadId,
			userId: "test-user",
			modelId: opts.modelId ?? "m1",
			connectionId: "conn-a",
			...(streamed ? { onStreamChunk: (chunk: StreamChunk) => streamed.push(chunk) } : {}),
		});
	}

	function addUserMessage(content: string): void {
		const at = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "user",
				content,
				model_id: null,
				tool_name: null,
				created_at: at,
				modified_at: at,
				host_origin: SITE_A,
				deleted: 0,
			},
			SITE_A,
		);
	}

	function rows(role: string): Array<{ content: string }> {
		return db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = ? ORDER BY created_at")
			.all(threadId, role) as Array<{ content: string }>;
	}

	function okTurnRoutes(): Array<string | null> {
		return (
			db
				.query(
					"SELECT route_id FROM turns WHERE thread_id = ? AND status = 'ok' ORDER BY created_at",
				)
				.all(threadId) as Array<{ route_id: string | null }>
		).map((row) => row.route_id);
	}

	it("mid-loop continuation: B served the tool call, then exhausts; A serves the continuation", async () => {
		serveOnB(B_BEDROCK_1, [() => toolUseAnswer("call-b-1"), throttled]);
		serveOnB(B_BEDROCK_2, [throttled]);
		serveOnB(B_COPILOT, [quotaExhausted]);
		const local = new ScriptedBackend();
		const router = makeRouter(local);
		const streamed: StreamChunk[] = [];
		addUserMessage("run the command");

		const result = await makeLoop(router, "m1", streamed).run();

		expect(result.error).toBeUndefined();
		expect(rows("alert")).toHaveLength(0);
		// The tool ran exactly once; the continuation did not replay it.
		expect(execCalls).toBe(1);
		expect(result.toolCallsMade).toBe(1);
		expect(rows("tool_result")).toHaveLength(1);
		// B was walked route by route before control came back to A.
		expect(requestsTo(B_BEDROCK_1)).toBe(2);
		expect(requestsTo(B_BEDROCK_2)).toBe(1);
		expect(requestsTo(B_COPILOT)).toBe(1);
		expect(local.calls).toBe(1);
		// One answer, streamed and persisted once.
		const texts = streamed.filter((c) => c.type === "text");
		expect(texts).toHaveLength(1);
		const assistant = rows("assistant").filter((r) => r.content.includes("served by A"));
		expect(assistant).toHaveLength(1);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
		expect(router.getRouteHealthState(B_COPILOT).status).toBe("backoff");
	}, 30_000);

	it("mid-loop continuation with Copilot already excluded: A serves after the two Bedrock throttles", async () => {
		serveOnB(B_BEDROCK_1, [() => toolUseAnswer("call-b-2"), throttled]);
		serveOnB(B_BEDROCK_2, [throttled]);
		serveOnB(B_COPILOT, [quotaExhausted]);
		const local = new ScriptedBackend();
		const router = makeRouter(local);
		router.recordRouteFailure(B_COPILOT, { errorKind: "rate_limit", retryAfterMs: TWELVE_DAYS_MS });
		addUserMessage("run the command");

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(execCalls).toBe(1);
		expect(requestsTo(B_COPILOT)).toBe(0);
		expect(requestsTo(B_BEDROCK_2)).toBe(1);
		expect(local.calls).toBe(1);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
	}, 30_000);

	it("fresh user turn after a local success: B exhausts again before output and A serves without a bump", async () => {
		serveOnB(B_BEDROCK_1, [throttled]);
		serveOnB(B_BEDROCK_2, [throttled]);
		serveOnB(B_COPILOT, [quotaExhausted]);
		// Turn 1: the local route runs a tool and answers.
		const local = new ScriptedBackend([localToolUse("call-a-1")]);
		const router = makeRouter(local);
		addUserMessage("first");

		const first = await makeLoop(router).run();
		expect(first.error).toBeUndefined();
		expect(execCalls).toBe(1);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
		const callsAfterFirst = local.calls;

		// Time passes: B's Bedrock routes recover to healthy and the thread's
		// local turn leaves its cache window, so the operator order ranks B first
		// again for the fresh turn. Copilot stays held until its quota reset.
		router.recordRouteSuccess(B_BEDROCK_1);
		router.recordRouteSuccess(B_BEDROCK_2);
		db.run("UPDATE turns SET created_at = ? WHERE thread_id = ?", [
			new Date(Date.now() - 3_600_000).toISOString(),
			threadId,
		]);
		const bedrock1Before = requestsTo(B_BEDROCK_1);
		const bedrock2Before = requestsTo(B_BEDROCK_2);
		const copilotBefore = requestsTo(B_COPILOT);
		addUserMessage("second");
		const streamed: StreamChunk[] = [];

		const second = await makeLoop(router, "m1", streamed).run();

		expect(second.error).toBeUndefined();
		expect(rows("alert")).toHaveLength(0);
		// No tool replay from turn 1, and exactly one new answer on A.
		expect(execCalls).toBe(1);
		expect(local.calls).toBe(callsAfterFirst + 1);
		expect(streamed.filter((c) => c.type === "text")).toHaveLength(1);
		// B was tried first and exhausted before output; the capped Copilot route
		// was not re-dispatched.
		expect(requestsTo(B_BEDROCK_1)).toBe(bedrock1Before + 1);
		expect(requestsTo(B_BEDROCK_2)).toBe(bedrock2Before + 1);
		expect(requestsTo(B_COPILOT)).toBe(copilotBefore);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
	}, 30_000);

	it("preserves an explicit pin on a B route: the throttle surfaces and A is never used", async () => {
		serveOnB(B_BEDROCK_1, [throttled]);
		const local = new ScriptedBackend();
		const router = makeRouter(local);
		addUserMessage("pinned");

		const result = await makeLoop(router, `m1@${B_BEDROCK_1}`).run();

		expect(result.error).toBeDefined();
		expect(result.error).toContain("ThrottlingException");
		expect(local.calls).toBe(0);
		expect(requestsTo(B_BEDROCK_2)).toBe(0);
		expect(requestsTo(B_COPILOT)).toBe(0);
	}, 30_000);

	it("records why A's route was excluded when no local route is eligible", async () => {
		serveOnB(B_BEDROCK_1, [throttled]);
		serveOnB(B_BEDROCK_2, [throttled]);
		serveOnB(B_COPILOT, [quotaExhausted]);
		const local = new ScriptedBackend();
		const router = makeRouter(local);
		router.recordRouteFailure("codex", { errorKind: "rate_limit", retryAfterMs: 3_600_000 });
		addUserMessage("nothing left");

		const result = await makeLoop(router).run();

		expect(result.error).toBeDefined();
		expect(local.calls).toBe(0);
		const error = result.error as string;
		expect(error).toContain(B_BEDROCK_1);
		expect(error).toContain(B_BEDROCK_2);
		expect(error).toContain(B_COPILOT);
		expect(error).toContain("not tried");
		expect(error).toContain(A_LOCAL);
	}, 30_000);

	it("timeout-shaped exhaustion: B accepts every request and never answers; A serves in the same turn", async () => {
		// No executor runs on B: each of its three routes hits first_token_timeout.
		const local = new ScriptedBackend();
		const router = makeRouter(local);
		const streamed: StreamChunk[] = [];
		addUserMessage("silent spoke");

		const result = await makeLoopOn(SITE_A, router, { streamed, firstTokenTimeoutMs: 300 }).run();

		expect(result.error).toBeUndefined();
		expect(rows("alert")).toHaveLength(0);
		expect(requestsTo(B_BEDROCK_1)).toBe(1);
		expect(requestsTo(B_BEDROCK_2)).toBe(1);
		expect(requestsTo(B_COPILOT)).toBe(1);
		expect(local.calls).toBe(1);
		expect(streamed.filter((c) => c.type === "text")).toHaveLength(1);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
	}, 30_000);

	it("mixed exhaustion: Bedrock throttles as error rows, Copilot's 402 surfaces as a timeout; A serves", async () => {
		serveOnB(B_BEDROCK_1, [throttled]);
		serveOnB(B_BEDROCK_2, [throttled]);
		// B_COPILOT never answers (the starved 402 from #684 comment 4).
		const local = new ScriptedBackend();
		const router = makeRouter(local);
		addUserMessage("starved quota reply");

		const result = await makeLoopOn(SITE_A, router, { firstTokenTimeoutMs: 300 }).run();

		expect(result.error).toBeUndefined();
		expect(rows("alert")).toHaveLength(0);
		expect(requestsTo(B_COPILOT)).toBe(1);
		expect(local.calls).toBe(1);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
	}, 30_000);

	it("walks both of A's local routes after B exhausts: local Copilot's quota fails over to local Codex", async () => {
		// The reported order: B Bedrock x2, B Copilot, A Copilot, A Codex.
		serveOnB(B_BEDROCK_1, [throttled]);
		serveOnB(B_BEDROCK_2, [throttled]);
		serveOnB(B_COPILOT, [quotaExhausted]);
		const A_COPILOT = makeRouteId(SITE_A, "github-copilot", "copilot-m1");
		let copilotCalls = 0;
		const localCopilot: LLMBackend = {
			async *chat(params?: { system?: string }): AsyncGenerator<StreamChunk> {
				if (!isSummaryRequest(params?.system)) copilotCalls++;
				yield* [] as StreamChunk[];
				throw new LLMError("You have exceeded your monthly quota", "github-copilot", 402);
			},
			capabilities: () => CAPS,
		};
		const codex = new ScriptedBackend();
		const router = new ModelRouter(
			new Map<string, LLMBackend>([
				["copilot-m1", localCopilot],
				["codex", codex],
			]),
			"copilot-m1",
			undefined,
			new Map<string, BackendConfig>([
				[
					"copilot-m1",
					{ id: "copilot-m1", provider: "github-copilot", model: "m1", logicalModel: "m1" },
				],
				["codex", { id: "codex", provider: "openai-compatible", model: "m1", logicalModel: "m1" }],
			]),
			undefined,
			Date.now,
			new Map([
				["copilot-m1", { routeId: A_COPILOT, reasoningOrigin: `${SITE_A}:github-copilot` }],
				["codex", { routeId: A_LOCAL, reasoningOrigin: `${SITE_A}:openai-compatible` }],
			]),
		);
		db.run("UPDATE model_routing_rules SET route_order = ? WHERE logical_model = 'm1'", [
			JSON.stringify([B_BEDROCK_1, B_BEDROCK_2, B_COPILOT, A_COPILOT, A_LOCAL]),
		]);
		const streamed: StreamChunk[] = [];
		addUserMessage("two local routes");

		const result = await makeLoop(router, "m1", streamed).run();

		expect(result.error).toBeUndefined();
		expect(rows("alert")).toHaveLength(0);
		expect(requestsTo(B_BEDROCK_1)).toBe(1);
		expect(requestsTo(B_BEDROCK_2)).toBe(1);
		expect(requestsTo(B_COPILOT)).toBe(1);
		expect(copilotCalls).toBe(1);
		expect(codex.calls).toBe(1);
		expect(streamed.filter((c) => c.type === "text")).toHaveLength(1);
		expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
	}, 30_000);

	describe("loop on the exhausting spoke B, client attached to A", () => {
		/** B's own routes: local to the loop host. A's Codex is the remote candidate. */
		function makeRouterOnB(backends: {
			bedrock1: LLMBackend;
			bedrock2: LLMBackend;
			copilot: LLMBackend;
		}): ModelRouter {
			const entries: Array<[string, string, LLMBackend, string]> = [
				["m1-east", "bedrock", backends.bedrock1, B_BEDROCK_1],
				["m1-west", "bedrock", backends.bedrock2, B_BEDROCK_2],
				["copilot-m1", "github-copilot", backends.copilot, B_COPILOT],
			];
			return new ModelRouter(
				new Map(entries.map(([id, , backend]) => [id, backend])),
				"m1-east",
				undefined,
				new Map<string, BackendConfig>(
					entries.map(([id, provider]) => [id, { id, provider, model: "m1", logicalModel: "m1" }]),
				),
				undefined,
				Date.now,
				new Map(
					entries.map(([id, provider, , routeId]) => [
						id,
						{
							routeId: routeId as ReturnType<typeof makeRouteId>,
							reasoningOrigin: `${SITE_B}:${provider}`,
						},
					]),
				),
			);
		}

		const textAnswer = (): Answer => ({
			kind: "stream_end",
			payload: {
				seq: 0,
				chunks: [
					{ type: "text", content: "served by A" },
					{ type: "done", usage: USAGE },
				],
			},
		});

		beforeEach(() => {
			// From B's side, A is the remote host advertising the Codex route.
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
				[
					SITE_A,
					"spoke-a-host",
					JSON.stringify([
						{ id: "m1", logical_model: "m1", route_id: A_LOCAL, capabilities: CAPS },
					]),
					now,
					now,
				],
			);
			serveOn(SITE_A, SITE_B, A_LOCAL, [textAnswer]);
		});

		const throwing = (makeError: () => Error): LLMBackend & { calls: number } => {
			const backend = {
				calls: 0,
				async *chat(params?: { system?: string }): AsyncGenerator<StreamChunk> {
					if (!isSummaryRequest(params?.system)) backend.calls++;
					// Fail before any chunk: a pre-output route failure.
					yield* [] as StreamChunk[];
					throw makeError();
				},
				capabilities: () => CAPS,
			};
			return backend;
		};
		const bedrockThrottle = () =>
			new LLMError(
				"ThrottlingException: Too many requests, please wait before trying again.",
				"bedrock",
				429,
			);
		const copilotQuota = () =>
			new LLMError("You have exceeded your monthly quota", "github-copilot", 402);

		it("fresh turn: B's local routes throttle and exhaust; A's route serves without a bump", async () => {
			const bedrock1 = throwing(bedrockThrottle);
			const bedrock2 = throwing(bedrockThrottle);
			const copilot = throwing(copilotQuota);
			const router = makeRouterOnB({ bedrock1, bedrock2, copilot });
			const streamed: StreamChunk[] = [];
			addUserMessage("from the client on A");

			const result = await makeLoopOn(SITE_B, router, { streamed }).run();

			expect(result.error).toBeUndefined();
			expect(rows("alert")).toHaveLength(0);
			expect(bedrock1.calls).toBe(1);
			expect(bedrock2.calls).toBe(1);
			expect(copilot.calls).toBe(1);
			expect(requestsTo(A_LOCAL, SITE_A)).toBe(1);
			expect(streamed.filter((c) => c.type === "text")).toHaveLength(1);
			expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
		}, 30_000);

		it("mid-loop continuation: B's route served the tool call, then throttles; A serves the continuation", async () => {
			let east = 0;
			const bedrock1: LLMBackend = {
				async *chat(params?: { system?: string }): AsyncGenerator<StreamChunk> {
					if (isSummaryRequest(params?.system)) throw bedrockThrottle();
					east++;
					if (east > 1) throw bedrockThrottle();
					yield* localToolUse("call-b-local")();
				},
				capabilities: () => CAPS,
			};
			const bedrock2 = throwing(bedrockThrottle);
			const copilot = throwing(copilotQuota);
			const router = makeRouterOnB({ bedrock1, bedrock2, copilot });
			addUserMessage("run the command");

			const result = await makeLoopOn(SITE_B, router).run();

			expect(result.error).toBeUndefined();
			expect(rows("alert")).toHaveLength(0);
			expect(execCalls).toBe(1);
			expect(rows("tool_result")).toHaveLength(1);
			expect(east).toBe(2);
			expect(requestsTo(A_LOCAL, SITE_A)).toBe(1);
			expect(okTurnRoutes().at(-1)).toBe(A_LOCAL);
		}, 30_000);

		it("names A's route under not tried when B exhausts its own routes and A's route is backed off", async () => {
			const bedrock1 = throwing(bedrockThrottle);
			const bedrock2 = throwing(bedrockThrottle);
			const copilot = throwing(copilotQuota);
			const router = makeRouterOnB({ bedrock1, bedrock2, copilot });
			router.recordRouteFailure(A_LOCAL, { errorKind: "rate_limit", retryAfterMs: 3_600_000 });
			addUserMessage("nothing reachable");

			const result = await makeLoopOn(SITE_B, router).run();

			expect(result.error).toBeDefined();
			expect(requestsTo(A_LOCAL, SITE_A)).toBe(0);
			const error = result.error as string;
			expect(error).toContain(B_BEDROCK_1);
			expect(error).toContain(B_BEDROCK_2);
			expect(error).toContain("not tried");
			expect(error).toContain(A_LOCAL);
		}, 30_000);
	});
});
