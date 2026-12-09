import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow, recordTurn } from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter, makeRouteId } from "@bound/llm";
import { relaySchema } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { resolveModel } from "../model-resolution";

/**
 * Remote→local same-model failover (§7.1, R-RT7/R-RT8). An operator
 * route_order can rank a remote route above an eligible local route for the
 * same logical model, and thread stickiness can keep reusing a remote route.
 * When that remote attempt fails before any model output, the turn must walk
 * on to the next ranked route — including a local one — instead of treating
 * "remote hosts exhausted" as "all routes exhausted". Each route is visited at
 * most once per turn, and a failure after output never replays elsewhere.
 */

const SITE = "local-site";
const REMOTE_SITE = "remote-site";
const REMOTE_ROUTE = `${REMOTE_SITE}:openai-compatible:m1`;
const LOCAL_A = makeRouteId(SITE, "openai-compatible", "route-a");
const LOCAL_B = makeRouteId(SITE, "openai-compatible", "route-b");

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
	constructor(
		private readonly makeError: () => unknown,
		private readonly partialText?: string,
	) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		if (this.partialText !== undefined) {
			yield { type: "text" as const, content: this.partialText };
		}
		throw this.makeError();
	}
	capabilities() {
		return CAPS;
	}
}

function makeRouter(backends: Array<[string, LLMBackend]>): ModelRouter {
	const map = new Map<string, LLMBackend>(backends);
	const configs = new Map<string, BackendConfig>(
		backends.map(([id]) => [
			id,
			{ id, provider: "openai-compatible", model: "m1", logicalModel: "m1" },
		]),
	);
	const routeIdentities = new Map(
		backends.map(([id]) => [
			id,
			{
				routeId: makeRouteId(SITE, "openai-compatible", id),
				reasoningOrigin: `${SITE}:openai-compatible`,
			},
		]),
	);
	return new ModelRouter(
		map,
		backends[0][0],
		undefined,
		configs,
		undefined,
		Date.now,
		routeIdentities,
	);
}

describe("MainAgentLoop remote→local same-model failover (§7.1)", () => {
	let db: Database;
	let threadId: string;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		// A peer advertising m1 that is NOT work_spool_capable: every relay
		// attempt to it fails fast, before any model output, with a typed
		// routing error — the same pre-output failure class as a first-token
		// timeout, without waiting on a real deadline.
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 0, ?, ?, 0)",
			[
				REMOTE_SITE,
				"remote-host",
				JSON.stringify([
					{ id: "m1", logical_model: "m1", route_id: REMOTE_ROUTE, capabilities: CAPS },
				]),
				now,
				now,
			],
		);
	});

	afterEach(() => {
		db.close();
	});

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

	function makeLoop(router: ModelRouter) {
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "local-host",
			siteId: SITE,
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx, sandbox, router, {
			threadId,
			userId: "test-user",
			modelId: "m1",
		});
	}

	function latestTurnRoute(): string | null {
		const row = db
			.query(
				"SELECT route_id FROM turns WHERE thread_id = ? AND status = 'ok' ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { route_id: string | null } | null;
		return row?.route_id ?? null;
	}

	it("fails over from a remote-first route that fails pre-output to the local route", async () => {
		setRouteOrder([REMOTE_ROUTE, LOCAL_A]);
		const local = new TextBackend("served locally");
		const router = makeRouter([["route-a", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(local.calls).toBe(1);
		expect(latestTurnRoute()).toBe(LOCAL_A);
	}, 20_000);

	it("excludes a sticky remote route that failed this turn and serves locally", async () => {
		// Ranked order prefers local, but the thread's last ok turn ran on the
		// remote route, so stickiness picks it first.
		setRouteOrder([LOCAL_A, REMOTE_ROUTE]);
		recordTurn(
			db,
			{
				thread_id: threadId,
				model_id: "m1",
				tokens_in: 10,
				tokens_out: 5,
				tokens_cache_write: null,
				tokens_cache_read: null,
				created_at: new Date().toISOString(),
				route_id: REMOTE_ROUTE,
			},
			SITE,
		);
		const local = new TextBackend("served locally");
		const router = makeRouter([["route-a", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(local.calls).toBe(1);
		expect(latestTurnRoute()).toBe(LOCAL_A);
	}, 20_000);

	it("walks remote → local → local and stops when every route failed, without cycling", async () => {
		setRouteOrder([REMOTE_ROUTE, LOCAL_A, LOCAL_B]);
		const a = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
		const b = new FailingBackend(() => new LLMError("Unauthorized: token expired", "ocgo", 401));
		const router = makeRouter([
			["route-a", a],
			["route-b", b],
		]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeDefined();
		expect(a.calls).toBe(1);
		expect(b.calls).toBe(1);
		// Every route's cause is named in the terminal chain.
		expect(result.error).toContain(REMOTE_ROUTE);
		expect(result.error).toContain("work_spool_capable");
		expect(result.error).toContain(LOCAL_A);
		expect(result.error).toContain("Weekly usage limit reached");
		expect(result.error).toContain(LOCAL_B);
		expect(result.error).toContain("token expired");
	}, 20_000);

	it("does not replay on another route once the failing route delivered output", async () => {
		const a = new FailingBackend(
			() => new LLMError("Weekly usage limit reached", "zai", 402),
			"partial answer",
		);
		const b = new TextBackend("should not run");
		const router = makeRouter([
			["route-a", a],
			["route-b", b],
		]);
		// Remove the remote route from this case: only local ordering matters.
		setRouteOrder([LOCAL_A, LOCAL_B]);
		db.run("UPDATE hosts SET deleted = 1 WHERE site_id = ?", [REMOTE_SITE]);

		await makeLoop(router).run();

		expect(a.calls).toBe(1);
		expect(b.calls).toBe(0);
		// The failure still backs the route off.
		expect(router.getRouteHealthState("route-a").status).toBe("backoff");
	}, 20_000);
});

/**
 * Realistic regressions for the failover contract: spool-capable remote hosts
 * that accept the relay request and never answer (a real first-token timeout),
 * a local stream that delivers output before a transient 5xx, an interleaved
 * remote → local → remote ranking, and a replacement route whose context
 * window differs from the failed one.
 */
describe("MainAgentLoop failover — delivery, ranking, timeout, rebuild", () => {
	let db: Database;
	let threadId: string;
	const SITE_A = "remote-a";
	const SITE_B = "remote-b";
	const ROUTE_A = `${SITE_A}:openai-compatible:m1`;
	const ROUTE_B = `${SITE_B}:openai-compatible:m1`;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
	});

	afterEach(() => {
		db.close();
	});

	/** A spool-capable peer advertising m1 that never consumes its requests. */
	function addSilentRemote(siteId: string, routeId: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
			[
				siteId,
				`${siteId}-host`,
				JSON.stringify([{ id: "m1", logical_model: "m1", route_id: routeId, capabilities: CAPS }]),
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

	function makeLoop(router: ModelRouter, onStreamChunk?: (chunk: unknown) => void) {
		const relay = relaySchema.parse({ first_token_timeout_ms: 150, inference_timeout_ms: 1500 });
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "local-host",
			siteId: SITE,
			optionalConfig: { sync: { ok: true, value: { relay } } },
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx, sandbox, router, {
			threadId,
			userId: "test-user",
			modelId: "m1",
			...(onStreamChunk ? { onStreamChunk } : {}),
		});
	}

	it("never retries or fails over a local call that streamed output before a transient 5xx", async () => {
		const a = new FailingBackend(
			() => new LLMError("Internal server error", "openai-compatible", 500),
			"partial",
		);
		const b = new TextBackend("should not run");
		const router = makeRouter([
			["route-a", a],
			["route-b", b],
		]);
		setRouteOrder([LOCAL_A, LOCAL_B]);
		const streamed: string[] = [];

		const result = await makeLoop(router, (chunk) => streamed.push(JSON.stringify(chunk))).run();

		expect(result.error).toBeDefined();
		expect(a.calls).toBe(1);
		expect(b.calls).toBe(0);
		expect(streamed.filter((c) => c.includes("partial"))).toHaveLength(1);
	}, 20_000);

	it("keeps the ordinary same-route retry for a pre-output transient 5xx", async () => {
		let calls = 0;
		const flaky: LLMBackend = {
			async *chat() {
				calls++;
				if (calls === 1) throw new LLMError("Internal server error", "openai-compatible", 500);
				yield { type: "text" as const, content: "recovered" };
				yield { type: "done" as const, usage: USAGE };
			},
			capabilities: () => CAPS,
		};
		const other = new TextBackend("should not run");
		const router = makeRouter([
			["route-a", flaky],
			["route-b", other],
		]);
		setRouteOrder([LOCAL_A, LOCAL_B]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(calls).toBe(2);
		expect(other.calls).toBe(0);
	}, 20_000);

	it("excludes a timed-out spool-capable remote at once and serves locally", async () => {
		addSilentRemote(SITE_A, ROUTE_A);
		setRouteOrder([ROUTE_A, LOCAL_A]);
		const local = new TextBackend("served locally");
		const router = makeRouter([["route-a", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(local.calls).toBe(1);
	}, 20_000);

	it("honors interleaved ranking remote A → local → remote B", async () => {
		addSilentRemote(SITE_A, ROUTE_A);
		addSilentRemote(SITE_B, ROUTE_B);
		setRouteOrder([ROUTE_A, LOCAL_A, ROUTE_B]);
		const local = new TextBackend("served locally");
		const router = makeRouter([["route-a", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		// The local route outranks B, so B is never dispatched to.
		expect(inferenceRequestsTo(SITE_B)).toBe(0);
		expect(local.calls).toBe(1);
	}, 20_000);

	it("walks remote A → local → remote B once each when every route fails", async () => {
		addSilentRemote(SITE_A, ROUTE_A);
		addSilentRemote(SITE_B, ROUTE_B);
		setRouteOrder([ROUTE_A, LOCAL_A, ROUTE_B]);
		const local = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
		const router = makeRouter([["route-a", local]]);

		const result = await makeLoop(router).run();

		expect(result.error).toBeDefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(local.calls).toBe(1);
		expect(inferenceRequestsTo(SITE_B)).toBe(1);
	}, 20_000);

	it("rebuilds the frame for a replacement route with a smaller context window", async () => {
		class RecordingBackend implements LLMBackend {
			calls = 0;
			messageCounts: number[] = [];
			constructor(
				private readonly maxContext: number,
				private readonly fail: boolean,
			) {}
			async *chat(params: { messages: unknown[] }): AsyncGenerator<StreamChunk> {
				this.calls++;
				this.messageCounts.push(params.messages.length);
				if (this.fail) throw new LLMError("Weekly usage limit reached", "zai", 402);
				yield { type: "text" as const, content: "served small" };
				yield { type: "done" as const, usage: USAGE };
			}
			capabilities() {
				return { ...CAPS, max_context: this.maxContext };
			}
		}
		const big = new RecordingBackend(1_000_000, true);
		const small = new RecordingBackend(24_000, false);
		const router = makeRouter([
			["route-a", big],
			["route-b", small],
		]);
		setRouteOrder([LOCAL_A, LOCAL_B]);
		// History far larger than route-b's window but well inside route-a's.
		const filler = "lorem ipsum dolor sit amet ".repeat(400);
		const base = Date.now() - 600_000;
		for (let i = 0; i < 60; i++) {
			insertRow(
				db,
				"messages",
				{
					id: randomUUID(),
					thread_id: threadId,
					role: i % 2 === 0 ? "user" : "assistant",
					content: `${i}: ${filler}`,
					model_id: null,
					tool_name: null,
					created_at: new Date(base + i * 1000).toISOString(),
					modified_at: new Date(base + i * 1000).toISOString(),
					host_origin: SITE,
					deleted: 0,
				},
				SITE,
			);
		}

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(big.calls).toBe(1);
		expect(small.calls).toBe(1);
		// The replacement call carries a frame budgeted for its own window.
		expect(small.messageCounts[0]).toBeLessThan(big.messageCounts[0]);
	}, 20_000);

	it("never substitutes another logical model while failing over from a timed-out remote", async () => {
		// Real repro: remote m1 (tools-capable) times out pre-output; the only
		// local m1 route lacks tool_use; a local m2 route has it. The failover
		// walk must stay on m1 and end, not capability-substitute onto m2 with
		// substituted_from null.
		addSilentRemote(SITE_A, ROUTE_A);
		const M1_LOCAL = makeRouteId(SITE, "openai-compatible", "m1-local");
		setRouteOrder([ROUTE_A, M1_LOCAL]);
		class CapsBackend extends TextBackend {
			constructor(
				text: string,
				private readonly toolUse: boolean,
			) {
				super(text);
			}
			override capabilities() {
				return { ...CAPS, tool_use: this.toolUse };
			}
		}
		const m1NoTools = new CapsBackend("m1 without tools", false);
		const m2Tools = new CapsBackend("served by m2", true);
		const entries: Array<[string, LLMBackend, string]> = [
			["m1-local", m1NoTools, "m1"],
			["m2-local", m2Tools, "m2"],
		];
		const router = new ModelRouter(
			new Map<string, LLMBackend>(entries.map(([id, backend]) => [id, backend])),
			"m1-local",
			undefined,
			new Map<string, BackendConfig>(
				entries.map(([id, , logical]) => [
					id,
					{ id, provider: "openai-compatible", model: logical, logicalModel: logical },
				]),
			),
			undefined,
			Date.now,
			new Map(
				entries.map(([id]) => [
					id,
					{
						routeId: makeRouteId(SITE, "openai-compatible", id),
						reasoningOrigin: `${SITE}:openai-compatible`,
					},
				]),
			),
		);
		const relay = relaySchema.parse({ first_token_timeout_ms: 150, inference_timeout_ms: 1500 });
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "local-host",
			siteId: SITE,
			optionalConfig: { sync: { ok: true, value: { relay } } },
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const loop = new MainAgentLoop(ctx, sandbox, router, {
			threadId,
			userId: "test-user",
			modelId: "m1",
			tools: [
				{
					type: "function",
					function: {
						name: "read",
						description: "Read a file",
						parameters: { type: "object", properties: {}, required: [] },
					},
				},
			],
		});

		const result = await loop.run();

		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(result.error).toBeDefined();
		expect(m2Tools.calls).toBe(0);
		expect(m1NoTools.calls).toBe(0);
		const okTurns = db
			.query("SELECT COUNT(*) AS cnt FROM turns WHERE thread_id = ? AND status = 'ok'")
			.get(threadId) as { cnt: number };
		expect(okTurns.cnt).toBe(0);
	}, 20_000);

	/** A loop on its own thread, so stickiness from an earlier turn cannot pick the route. */
	function makeLoopOnThread(router: ModelRouter, ownThreadId: string): MainAgentLoop {
		const relay = relaySchema.parse({ first_token_timeout_ms: 150, inference_timeout_ms: 1500 });
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "local-host",
			siteId: SITE,
			optionalConfig: { sync: { ok: true, value: { relay } } },
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx, sandbox, router, {
			threadId: ownThreadId,
			userId: "test-user",
			modelId: "m1",
		});
	}

	it("cools a timed-out remote route down so the next loop serves locally without re-dispatching", async () => {
		// Incident 2026-12-09: route_order ranks remote MSI above the local route.
		// The remote heartbeats but never emits a token, so every attempt burns the
		// first-token deadline. After the first timeout the loop host must remember
		// the remote route's failure: a fresh loop (next turn, another thread,
		// summary extraction) goes straight to the local route.
		addSilentRemote(SITE_A, ROUTE_A);
		setRouteOrder([ROUTE_A, LOCAL_A]);
		const local = new TextBackend("served locally");
		const router = makeRouter([["route-a", local]]);

		const first = await makeLoopOnThread(router, threadId).run();
		expect(first.error).toBeUndefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(router.getRouteHealthState(ROUTE_A).status).toBe("backoff");

		const second = await makeLoopOnThread(router, randomUUID()).run();
		expect(second.error).toBeUndefined();
		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(local.calls).toBe(2);
	}, 20_000);

	it("still dispatches to a cooled-down remote route when it is the only route", async () => {
		addSilentRemote(SITE_A, ROUTE_A);
		// The only local backend serves another logical model, so ROUTE_A is m1's sole route.
		const router = new ModelRouter(
			new Map<string, LLMBackend>([["m2-local", new TextBackend("unrelated")]]),
			"m2-local",
			undefined,
			new Map<string, BackendConfig>([
				[
					"m2-local",
					{ id: "m2-local", provider: "openai-compatible", model: "m2", logicalModel: "m2" },
				],
			]),
		);
		router.recordRouteFailure(ROUTE_A, { errorKind: "transport" });

		const resolution = resolveModel("m1", router, db, SITE);

		expect(resolution.kind).toBe("remote");
	});

	it("fails summary extraction over from a timed-out remote route to the local route", async () => {
		// The 22:00Z leg: loop-end summary/memory extraction resolved the same
		// remote-first order and relayed to MSI with no local fallback.
		addSilentRemote(SITE_A, ROUTE_A);
		setRouteOrder([ROUTE_A, LOCAL_A]);
		const local = new TextBackend("summary served locally");
		const router = makeRouter([["route-a", local]]);
		const loop = makeLoopOnThread(router, threadId) as unknown as {
			acquireSummaryBackend(modelId: string): LLMBackend | null;
		};

		const backend = loop.acquireSummaryBackend("m1");
		expect(backend).not.toBeNull();
		const chunks: StreamChunk[] = [];
		for await (const chunk of (backend as LLMBackend).chat({
			threadId,
			messages: [{ role: "user", content: "summarize" }],
		})) {
			chunks.push(chunk);
		}

		expect(inferenceRequestsTo(SITE_A)).toBe(1);
		expect(local.calls).toBe(1);
		expect(chunks.some((c) => c.type === "text" && c.content === "summary served locally")).toBe(
			true,
		);
		expect(router.getRouteHealthState(ROUTE_A).status).toBe("backoff");
	}, 20_000);
});
