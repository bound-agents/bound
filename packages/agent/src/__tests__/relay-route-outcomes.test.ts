import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	classifyTurnRouteAttribution,
	insertRow,
	listTurnsByThread,
} from "@bound/core";
import type { BackendConfig, LLMBackend, ModelDeclinedOutcome, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter, makeRouteId } from "@bound/llm";
import { ROUTING_DEFAULT_FALLBACK_MODELS_KEY, relaySchema, TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { resolveModel } from "../model-resolution";

/**
 * Per-attempt relay route outcomes (#720, #684). One relay stream can walk
 * several remote routes; each attempt keeps its own cause, error class, reset
 * metadata, and delivery state, so route health and the terminal chain never
 * attribute the last route's error to every route the stream consumed.
 */

const SITE = "local-site";
const SITE_A = "remote-a";
const SITE_B = "remote-b";
const ROUTE_A = `${SITE_A}:openai-compatible:m1`;
const ROUTE_B = `${SITE_B}:opencode-go:m1`;
const LOCAL_C = makeRouteId(SITE, "openai-compatible", "route-c");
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

class TextBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly text: string) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: this.text };
		yield { type: "done" as const, usage: USAGE };
	}
	capabilities() {
		return CAPS;
	}
}

class FailingBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly makeError: () => unknown) {}
	// biome-ignore lint/correctness/useYield: throws before yielding by design
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		throw this.makeError();
	}
	capabilities() {
		return CAPS;
	}
}

/** 200-shaped substitutable refusal: a `content-filter` done chunk with a declined outcome. */
class RefusingBackend implements LLMBackend {
	calls = 0;
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		const declined: ModelDeclinedOutcome = {
			kind: "model-declined",
			vendor: "anthropic",
			category: "cyber",
			raw_reason: "refusal",
			explanation: "classifier declined",
			substitutable: true,
		};
		yield {
			type: "done" as const,
			usage: USAGE,
			finish_reason: "content-filter" as const,
			declined,
		};
	}
	capabilities() {
		return CAPS;
	}
}

function makeRouter(backends: Array<[string, LLMBackend, string?]>): ModelRouter {
	return new ModelRouter(
		new Map<string, LLMBackend>(backends.map(([id, backend]) => [id, backend])),
		backends[0][0],
		undefined,
		new Map<string, BackendConfig>(
			backends.map(([id, , logical]) => [
				id,
				{
					id,
					provider: "openai-compatible",
					model: logical ?? "m1",
					logicalModel: logical ?? "m1",
				},
			]),
		),
		undefined,
		Date.now,
		new Map(
			backends.map(([id]) => [
				id,
				{
					routeId: makeRouteId(SITE, "openai-compatible", id),
					reasoningOrigin: `${SITE}:openai-compatible`,
				},
			]),
		),
	);
}

describe("relay per-attempt route outcomes (#720, #684)", () => {
	let db: Database;
	let threadId: string;
	let eventBus: TypedEventEmitter;
	const responders: Array<ReturnType<typeof setInterval>> = [];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		eventBus = new TypedEventEmitter();
	});

	afterEach(() => {
		for (const handle of responders.splice(0)) clearInterval(handle);
		db.close();
	});

	function addRemote(siteId: string, routes: string[]): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
			[
				siteId,
				`${siteId}-host`,
				JSON.stringify(
					routes.map((routeId) => ({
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
	}

	function setRouteOrder(order: string[]): void {
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "m1",
				route_order: JSON.stringify(order),
				fallback_policy: null,
				deleted: 0,
				modified_at: new Date().toISOString(),
			},
			SITE,
		);
	}

	function inferenceRequestsTo(siteId: string): number {
		return (
			db
				.query(
					"SELECT COUNT(*) AS cnt FROM durable_work WHERE kind = 'inference' AND target_site_id = ?",
				)
				.get(siteId) as { cnt: number }
		).cnt;
	}

	type Answer = { kind: "error" | "stream_chunk" | "stream_end"; payload: unknown };

	/**
	 * Answer every inference request to `routeId`. A list of answers is written
	 * one row per poll tick, so a chunk is consumed before the error after it.
	 */
	function respond(siteId: string, routeId: string, answer: () => Answer | Answer[]): void {
		const queues = new Map<string, Answer[]>();
		responders.push(
			setInterval(() => {
				const rows = db
					.query(
						"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?",
					)
					.all(siteId) as Array<{ stream_id: string; payload: string }>;
				for (const row of rows) {
					if (JSON.parse(row.payload).route_id !== routeId) continue;
					if (!queues.has(row.stream_id)) {
						const answers = answer();
						queues.set(row.stream_id, Array.isArray(answers) ? [...answers] : [answers]);
					}
					const next = queues.get(row.stream_id)?.shift();
					if (!next) continue;
					const { kind, payload } = next;
					const now = new Date();
					db.prepare(
						`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
						 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
					).run(
						randomUUID(),
						SITE,
						kind,
						JSON.stringify(payload),
						`stream:${row.stream_id}:${kind}:${randomUUID()}`,
						now.toISOString(),
						new Date(now.getTime() + 300_000).toISOString(),
						now.toISOString(),
						row.stream_id,
						siteId,
					);
					eventBus.emit("relay:inbox", { stream_id: row.stream_id, kind });
				}
			}, 20),
		);
	}

	/** A metadata-only first chunk, then a monthly-quota 402 (#768). */
	function contentlessThenQuota(): Answer[] {
		return [
			{ kind: "stream_chunk", payload: { seq: 0, chunks: [{ type: "text", content: "" }] } },
			{
				kind: "error",
				payload: {
					error: "Payment Required — You have exceeded your monthly quota",
					retriable: false,
					provider: "github-copilot",
					status_code: 402,
				},
			},
		];
	}

	function servedBy(text: string): () => Answer {
		return () => ({
			kind: "stream_end",
			payload: {
				seq: 0,
				chunks: [
					{ type: "text", content: text },
					{ type: "done", usage: USAGE },
				],
			},
		});
	}

	function setFallbackModels(models: string[]): void {
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
				value: JSON.stringify(models),
				modified_at: new Date().toISOString(),
			},
			SITE,
		);
	}

	function turnRows(id = threadId) {
		return db
			.query(
				"SELECT route_id, status, substituted_from, cost_breakdown FROM turns WHERE thread_id = ? ORDER BY created_at",
			)
			.all(id) as Array<{
			route_id: string | null;
			status: string;
			substituted_from: string | null;
			cost_breakdown: string | null;
		}>;
	}

	function quotaAnswer(resetsAt: number) {
		return () => ({
			kind: "error" as const,
			payload: {
				error: `OpenCode Go usage limit reached (usage limit resets at ${new Date(resetsAt).toISOString()})`,
				retriable: true,
				provider: "opencode-go",
				status_code: 429,
				retry_after_ms: resetsAt - Date.now(),
				resets_at: resetsAt,
			},
		});
	}

	function makeLoop(router: ModelRouter, ownThreadId = threadId, modelId = "m1"): MainAgentLoop {
		const relay = relaySchema.parse({ first_token_timeout_ms: 150, inference_timeout_ms: 1500 });
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus,
			hostName: "local-host",
			siteId: SITE,
			optionalConfig: { sync: { ok: true, value: { relay } } },
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx, sandbox, router, {
			threadId: ownThreadId,
			userId: "test-user",
			modelId,
		});
	}

	it("A times out, B returns a quota reset, local C serves: A and B keep their own cause and cooldown", async () => {
		addRemote(SITE_A, [ROUTE_A]);
		addRemote(SITE_B, [ROUTE_B]);
		setRouteOrder([ROUTE_A, ROUTE_B, LOCAL_C]);
		const resetsAt = Date.now() + TWELVE_DAYS_MS;
		respond(SITE_B, ROUTE_B, quotaAnswer(resetsAt));
		const local = new TextBackend("served locally");
		const router = makeRouter([["route-c", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(inferenceRequestsTo(SITE_B)).toBe(1);
		expect(local.calls).toBe(1);
		const [served] = listTurnsByThread(db, threadId);
		expect(served).toMatchObject({ status: "ok", route_id: LOCAL_C, relay_target: null });
		expect(classifyTurnRouteAttribution(served)).toBe("verified");
		const a = router.getRouteHealthState(ROUTE_A);
		const b = router.getRouteHealthState(ROUTE_B);
		expect(a.status).toBe("backoff");
		expect(b.status).toBe("backoff");
		if (a.status !== "backoff" || b.status !== "backoff") throw new Error("unreachable");
		expect(a.last_error_kind).toBe("transport");
		expect(b.last_error_kind).toBe("rate_limit");
		// A cools on the exponential schedule; B waits out the provider's reset.
		expect(a.next_trial_at - Date.now()).toBeLessThan(60_000);
		expect(b.next_trial_at).toBeGreaterThan(resetsAt - 60_000);
	}, 20_000);

	it("names each consumed remote route with its own cause in the terminal chain", async () => {
		addRemote(SITE_A, [ROUTE_A]);
		addRemote(SITE_B, [ROUTE_B]);
		setRouteOrder([ROUTE_A, ROUTE_B, LOCAL_C]);
		respond(SITE_B, ROUTE_B, quotaAnswer(Date.now() + TWELVE_DAYS_MS));
		const local = new FailingBackend(() => new LLMError("Internal server error", "x", 500));
		const router = makeRouter([["route-c", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeDefined();
		const error = result.error as string;
		expect(error).toContain(`${ROUTE_A}: Remote inference timed out before-response`);
		expect(error).toContain(`${ROUTE_B}: OpenCode Go usage limit reached`);
		expect(error).toContain(`${LOCAL_C}:`);
		// A's timeout is not relabeled with B's quota error.
		expect(error).not.toContain(`${ROUTE_A}: OpenCode Go usage limit`);
	}, 20_000);

	it("records the route that actually served the turn, not the first candidate", async () => {
		addRemote(SITE_A, [ROUTE_A]);
		addRemote(SITE_B, [ROUTE_B]);
		setRouteOrder([ROUTE_A, ROUTE_B, LOCAL_C]);
		respond(SITE_B, ROUTE_B, () => ({
			kind: "stream_end",
			payload: {
				seq: 0,
				chunks: [
					{ type: "text", content: "served by B" },
					{ type: "done", usage: USAGE },
				],
			},
		}));
		const local = new TextBackend("should not run");
		const router = makeRouter([["route-c", local]]);
		router.recordRouteFailure(ROUTE_B, { errorKind: "transport" });
		// Expire B's cooldown so it is half-open and admitted for the trial.
		const health = router as unknown as {
			routeHealth: { states: Map<string, { next_trial_at: number }> };
		};
		const bState = health.routeHealth.states.get(ROUTE_B);
		if (bState) bState.next_trial_at = Date.now() - 1;

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(local.calls).toBe(0);
		const row = db
			.query("SELECT route_id FROM turns WHERE thread_id = ? AND status = 'ok' LIMIT 1")
			.get(threadId) as { route_id: string | null } | null;
		expect(row?.route_id).toBe(ROUTE_B);
		expect(router.getRouteHealthState(ROUTE_B).status).toBe("healthy");
		expect(router.getRouteHealthState(ROUTE_A).status).toBe("backoff");
	}, 20_000);

	it("a second invocation before the quota reset never re-dispatches to the capped remote route", async () => {
		addRemote(SITE_B, [ROUTE_B]);
		respond(SITE_B, ROUTE_B, quotaAnswer(Date.now() + TWELVE_DAYS_MS));
		// The only local backend serves another logical model: ROUTE_B is m1's sole route.
		const router = makeRouter([["m2-local", new TextBackend("unrelated"), "m2"]]);

		const first = await makeLoop(router).run();
		expect(first.error).toBeDefined();
		expect(inferenceRequestsTo(SITE_B)).toBe(1);
		const [failed] = listTurnsByThread(db, threadId);
		expect(failed).toMatchObject({ status: "error", route_id: ROUTE_B, relay_target: null });
		expect(classifyTurnRouteAttribution(failed)).toBe("uncertain");
		const state = router.getRouteHealthState(ROUTE_B);
		expect(state.status).toBe("backoff");

		const second = await makeLoop(router, randomUUID()).run();
		expect(inferenceRequestsTo(SITE_B)).toBe(1);
		expect(second.error).toBeDefined();
		expect(second.error).toContain("resets at");

		const resolution = resolveModel("m1", router, db, SITE);
		expect(resolution.kind).toBe("error");
		if (resolution.kind === "error") expect(resolution.error).toContain(ROUTE_B);
	}, 20_000);

	it("a refusal walk listing the capped model as a fallback skips it with the reset and never dispatches it", async () => {
		addRemote(SITE_B, [ROUTE_B]);
		respond(SITE_B, ROUTE_B, quotaAnswer(Date.now() + TWELVE_DAYS_MS));
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
				value: JSON.stringify(["m1"]),
				modified_at: new Date().toISOString(),
			},
			SITE,
		);
		// m0 is served locally and refuses; its fallback m1 has only the remote ROUTE_B.
		const refusing = new RefusingBackend();
		const router = makeRouter([["m0-local", refusing, "m0"]]);

		// Cap ROUTE_B with a real usage-limit response.
		const first = await makeLoop(router).run();
		expect(first.error).toBeDefined();
		expect(inferenceRequestsTo(SITE_B)).toBe(1);

		const walkThread = randomUUID();
		await makeLoop(router, walkThread, "m0").run();

		expect(refusing.calls).toBe(1);
		// The walk resolves m1 with claimTrial and sameLogicalModelOnly; the capped
		// route is not re-admitted, so nothing new is dispatched to it.
		expect(inferenceRequestsTo(SITE_B)).toBe(1);
		const alert =
			(
				db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'alert' LIMIT 1")
					.get(walkThread) as { content: string } | null
			)?.content ?? "";
		expect(alert).toContain("No eligible fallback model was available (skipped m1: ");
		expect(alert).toContain(ROUTE_B);
		expect(alert).toContain("resets at");
	}, 20_000);

	it("keeps same-host routes independent through the loop: streams, causes, cooldowns, resets (#735)", async () => {
		const A1 = `${SITE_A}:openai-compatible:m1`;
		const A2 = `${SITE_A}:opencode-go:m1`;
		const A3 = `${SITE_A}:anthropic:m1`;
		addRemote(SITE_A, [A1, A2, A3]);
		setRouteOrder([A1, A2, A3]);
		const resetsAt = Date.now() + TWELVE_DAYS_MS;
		// A1 never answers (first-token timeout), A2 returns a quota reset, A3 serves.
		respond(SITE_A, A2, quotaAnswer(resetsAt));
		respond(SITE_A, A3, servedBy("served by A3"));
		const router = makeRouter([["m2-local", new TextBackend("unrelated"), "m2"]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		const requests = db
			.query(
				"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?",
			)
			.all(SITE_A) as Array<{ stream_id: string; payload: string }>;
		expect(requests.map((r) => JSON.parse(r.payload).route_id).sort()).toEqual([A1, A2, A3].sort());
		expect(new Set(requests.map((r) => r.stream_id)).size).toBe(3);

		const a1 = router.getRouteHealthState(A1);
		const a2 = router.getRouteHealthState(A2);
		if (a1.status !== "backoff" || a2.status !== "backoff") throw new Error("expected backoff");
		expect(a1.last_error_kind).toBe("transport");
		expect(a2.last_error_kind).toBe("rate_limit");
		// Only A2 carries the provider reset; A1 cools on the exponential schedule.
		expect(a1.next_trial_at - Date.now()).toBeLessThan(60_000);
		expect(a2.next_trial_at).toBeGreaterThan(resetsAt - 60_000);
		expect(router.getRouteHealthState(A3).status).toBe("healthy");
		// The turn records the delivering sibling, not the first candidate.
		expect(turnRows().map((row) => [row.route_id, row.status])).toEqual([[A3, "ok"]]);
		// #736: the relay saw A3 deliver, so the row carries independent evidence.
		expect(JSON.parse(turnRows()[0]?.cost_breakdown ?? "{}").route_source).toBe("delivered");

		// A second loop on another thread skips both cooled siblings and goes straight to A3.
		const second = await makeLoop(router, randomUUID()).run();
		expect(second.error).toBeUndefined();
		const after = db
			.query("SELECT payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?")
			.all(SITE_A) as Array<{ payload: string }>;
		// Unordered SELECT (UUID primary key): compare per-route counts.
		const counts = new Map<string, number>();
		for (const r of after) {
			const id = JSON.parse(r.payload).route_id as string;
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		expect(Object.fromEntries(counts)).toEqual({ [A1]: 1, [A2]: 1, [A3]: 2 });
		expect(router.getRouteHealthState(A1).status).toBe("backoff");
		expect(router.getRouteHealthState(A2).status).toBe("backoff");
	}, 20_000);

	it("fails over past a route whose contentless first chunk precedes a quota error (#768)", async () => {
		addRemote(SITE_A, [ROUTE_A]);
		addRemote(SITE_B, [ROUTE_B]);
		setRouteOrder([ROUTE_A, ROUTE_B]);
		respond(SITE_A, ROUTE_A, contentlessThenQuota);
		respond(SITE_B, ROUTE_B, servedBy("served by B"));
		const router = makeRouter([["m2-local", new TextBackend("unrelated"), "m2"]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(inferenceRequestsTo(SITE_B)).toBe(1);
		expect(turnRows().map((row) => [row.route_id, row.status])).toEqual([[ROUTE_B, "ok"]]);
		expect(router.getRouteHealthState(ROUTE_A).status).toBe("backoff");
	}, 20_000);

	it("summary backs off same-host siblings after empty chunks and quota, then serves locally", async () => {
		const sibling = `${SITE_A}:opencode-go:m1`;
		addRemote(SITE_A, [ROUTE_A, sibling]);
		setRouteOrder([ROUTE_A, sibling, LOCAL_C]);
		respond(SITE_A, ROUTE_A, contentlessThenQuota);
		const resetsAt = Date.now() + TWELVE_DAYS_MS;
		respond(SITE_A, sibling, () => [contentlessThenQuota()[0], quotaAnswer(resetsAt)()]);
		const local = new TextBackend("local summary");
		const router = makeRouter([["route-c", local]]);
		const loop = makeLoop(router) as unknown as {
			acquireSummaryBackend(id: string): LLMBackend | null;
		};
		const backend = loop.acquireSummaryBackend("m1");
		if (!backend) throw new Error("expected summary backend");
		const chunks = await Array.fromAsync(
			backend.chat({ threadId, messages: [{ role: "user", content: "summarize" }] }),
		);
		expect(chunks.find((chunk) => chunk.type === "text")).toEqual({
			type: "text",
			content: "local summary",
		});
		expect(inferenceRequestsTo(SITE_A)).toBe(2);
		expect(local.calls).toBe(1);
		expect(router.getRouteHealthState(ROUTE_A)).toMatchObject({
			status: "backoff",
			last_error_kind: "rate_limit",
		});
		const second = router.getRouteHealthState(sibling);
		if (second.status !== "backoff") throw new Error("expected quota backoff for sibling");
		expect(second.last_error_kind).toBe("rate_limit");
		expect(second.next_trial_at).toBeGreaterThan(resetsAt - 60_000);
		expect(router.getRouteHealthState(LOCAL_C).status).toBe("healthy");
	}, 20_000);

	it("advances the refusal walk past a substitute whose only route sends a contentless chunk then 402 (#768)", async () => {
		addRemote(SITE_A, [ROUTE_A]);
		respond(SITE_A, ROUTE_A, contentlessThenQuota);
		setFallbackModels(["m1", "m2"]);
		const refusing = new RefusingBackend();
		const fallback = new TextBackend("served by m2");
		const router = makeRouter([
			["m0-local", refusing, "m0"],
			["m2-local", fallback, "m2"],
		]);

		const result = await makeLoop(router, threadId, "m0").run();

		expect(result.error).toBeUndefined();
		expect(refusing.calls).toBe(1);
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(fallback.calls).toBe(1);
		const rows = turnRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.substituted_from).toBe("m0");
		// The refused attempt and the failed substitute route stay visible on the turn row.
		const attempts = JSON.parse(rows[0]?.cost_breakdown ?? "{}").attempts as Array<{
			model_id: string;
			outcome: string;
		}>;
		expect(attempts.map((a) => [a.model_id, a.outcome])).toEqual([
			["m0", "refusal"],
			["m1", "route-error"],
			["m2", "ok"],
		]);
	}, 20_000);

	it("records a refused attempt on the turn row when the walk ends in an error (#768)", async () => {
		addRemote(SITE_A, [ROUTE_A]);
		respond(SITE_A, ROUTE_A, contentlessThenQuota);
		setFallbackModels(["m1"]);
		const router = makeRouter([["m0-local", new RefusingBackend(), "m0"]]);

		const result = await makeLoop(router, threadId, "m0").run();

		expect(result.error).toBeDefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		const rows = turnRows();
		expect(rows.length).toBeGreaterThan(0);
		const text = rows.map((row) => row.cost_breakdown ?? "").join("\n");
		expect(text).toContain('"refusal"');
	}, 20_000);

	it("keeps demote-then-fallback for a transport cooldown on the only remote route", () => {
		addRemote(SITE_B, [ROUTE_B]);
		const router = makeRouter([["m2-local", new TextBackend("unrelated"), "m2"]]);
		router.recordRouteFailure(ROUTE_B, { errorKind: "transport" });
		expect(resolveModel("m1", router, db, SITE).kind).toBe("remote");
	});

	it("keeps an explicit pin on a reset-backed remote route", () => {
		addRemote(SITE_B, [ROUTE_B]);
		const router = makeRouter([["m2-local", new TextBackend("unrelated"), "m2"]]);
		router.recordRouteFailure(ROUTE_B, { errorKind: "rate_limit", retryAfterMs: TWELVE_DAYS_MS });
		expect(resolveModel("m1", router, db, SITE, {}, { pin: { routeId: ROUTE_B } }).kind).toBe(
			"remote",
		);
	});

	it("leaves a reset-backed route out of a mixed remote run but keeps its siblings", () => {
		const ROUTE_B2 = `${SITE_B}:openai-compatible:m1`;
		addRemote(SITE_B, [ROUTE_B, ROUTE_B2]);
		const router = makeRouter([["m2-local", new TextBackend("unrelated"), "m2"]]);
		router.recordRouteFailure(ROUTE_B, { errorKind: "rate_limit", retryAfterMs: TWELVE_DAYS_MS });
		router.recordRouteFailure(ROUTE_B2, { errorKind: "transport" });
		const resolution = resolveModel("m1", router, db, SITE);
		expect(resolution.kind).toBe("remote");
		if (resolution.kind === "remote") {
			expect(resolution.hosts.map((host) => host.routeId)).toEqual([ROUTE_B2]);
		}
	});
});
