import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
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

	/** Answer every inference request to `routeId` with one response row. */
	function respond(
		siteId: string,
		routeId: string,
		answer: () => { kind: "error" | "stream_end"; payload: unknown },
	): void {
		const seen = new Set<string>();
		responders.push(
			setInterval(() => {
				const rows = db
					.query(
						"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?",
					)
					.all(siteId) as Array<{ stream_id: string; payload: string }>;
				for (const row of rows) {
					if (seen.has(row.stream_id)) continue;
					if (JSON.parse(row.payload).route_id !== routeId) continue;
					seen.add(row.stream_id);
					const { kind, payload } = answer();
					const now = new Date();
					db.prepare(
						`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
						 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
					).run(
						randomUUID(),
						SITE,
						kind,
						JSON.stringify(payload),
						`stream:${row.stream_id}:${kind}:0`,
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
