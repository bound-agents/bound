import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, LLMRefusalError, ModelRouter } from "@bound/llm";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";

/**
 * Same-model route failover for every route-failure class (#265, spec §7.1).
 * Two local routes serve one logical model ("m1"). The first route fails with
 * a classified route error; the turn must back that route off and complete on
 * the second route within the same turn. Rate limits (429/529) already failed
 * over; 402/quota, auth, 5xx, driver-bug 400 and transport errors did not.
 */

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

class FailingBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly makeError: () => unknown) {}
	// biome-ignore lint/correctness/useYield: throws before the first yield
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		throw this.makeError();
	}
	capabilities() {
		return CAPS;
	}
}

class TextBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly text: string) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: this.text };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}
	capabilities() {
		return CAPS;
	}
}

function makeRouter(a: LLMBackend, b?: LLMBackend): ModelRouter {
	const backends = new Map<string, LLMBackend>([["route-a", a]]);
	const configs = new Map<string, BackendConfig>([
		["route-a", { id: "route-a", provider: "openai-compatible", model: "m1", logicalModel: "m1" }],
	]);
	if (b) {
		backends.set("route-b", b);
		configs.set("route-b", {
			id: "route-b",
			provider: "openai-compatible",
			model: "m1",
			logicalModel: "m1",
		});
	}
	const now = Date.now();
	return new ModelRouter(backends, "route-a", undefined, configs, undefined, () => now);
}

describe("MainAgentLoop same-model route failover (#265, §7.1)", () => {
	let tmpDir: string;
	let db: Database;
	let threadId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "route-failover-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	beforeEach(() => {
		threadId = randomUUID();
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
		} as unknown as AppContext;
	}

	const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

	function makeLoop(router: ModelRouter) {
		return new MainAgentLoop(makeCtx(), sandbox, router, {
			threadId,
			userId: "test-user",
			modelId: "m1",
		});
	}

	it.each([429, 503])("recovers from a transient %i on a single route (#803)", async (status) => {
		const backend = new (class extends TextBackend {
			override async *chat(): AsyncGenerator<StreamChunk> {
				if (this.calls === 0) {
					this.calls++;
					throw new LLMError("Try again", "openai-compatible", status, undefined, 1);
				}
				yield* super.chat();
			}
		})("recovered");
		const router = makeRouter(backend);
		const result = await makeLoop(router).run();
		expect(result.error).toBeUndefined();
		expect(backend.calls).toBe(2);
		expect(router.getRouteHealthState("route-a").status).toBe("healthy");
	});

	it("backs off once after exhausting the sole route's brief throttle retry budget (#803)", async () => {
		const backend = new FailingBackend(() => new LLMError("Throttled", "test", 429, undefined, 1));
		const router = makeRouter(backend);
		const result = await makeLoop(router).run();
		expect(result.error).toContain("Throttled");
		expect(backend.calls).toBe(4);
		expect(router.getRouteHealthState("route-a")).toMatchObject({
			status: "backoff",
			last_error_kind: "rate_limit",
			consecutive_failures: 1,
		});
	});

	it.each([
		new LLMError("Throttled", "test", 429, undefined, 60_000),
		new LLMError("Monthly quota exceeded", "test", 429, undefined, 1),
	])("does not retry a long throttle or quota cap on a sole route: %s (#803)", async (error) => {
		const backend = new FailingBackend(() => error);
		const result = await makeLoop(makeRouter(backend)).run();
		expect(result.error).toContain(error.message);
		expect(backend.calls).toBe(1);
	});

	// [label, error factory, expected route-health kind, calls on the failing
	// route]. Transient kinds (5xx, transport) first spend the same-route retry
	// budget (MAX_SILENCE_RETRIES = 3) so a blip keeps its prompt cache; every
	// other kind fails over on the first failure.
	const cases: Array<[string, () => unknown, string, number]> = [
		["429 throttling", () => new LLMError("Throttled", "test", 429, undefined, 1), "rate_limit", 1],
		[
			"402 payment/quota exhaustion",
			() => new LLMError("Weekly usage limit reached", "opencode-go", 402),
			"rate_limit",
			1,
		],
		[
			"quota message without a status",
			() => new Error("usage limit reached for 5 hour window"),
			"rate_limit",
			1,
		],
		["401 auth failure", () => new LLMError("Unauthorized", "chatgpt-oauth", 401), "auth", 1],
		["403 auth failure", () => new LLMError("Forbidden", "bedrock", 403), "auth", 1],
		["500 server error", () => new LLMError("Internal Server Error", "zai", 500), "server", 4],
		[
			"driver-bug 400",
			() => new LLMError("Bad Request — invalid tool schema", "zai", 400),
			"driver_bug",
			1,
		],
		["transport error", () => new Error("socket hang up"), "transport", 4],
		[
			"Bedrock data-retention model unavailability (#651)",
			() =>
				new LLMError(
					"ai-sdk request failed: The model returned the following errors: data retention mode 'default' is not available for this model",
					"bedrock",
					400,
				),
			"model_unavailable",
			1,
		],
	];

	for (const [label, makeError, kind, failingCalls] of cases) {
		it(`fails over to the next route for the same model on ${label}`, async () => {
			const failing = new FailingBackend(makeError);
			const healthy = new TextBackend("served by route-b");
			const router = makeRouter(failing, healthy);

			const result = await makeLoop(router).run();

			expect(result.error).toBeUndefined();
			expect(failing.calls).toBe(failingCalls);
			expect(healthy.calls).toBe(1);
			const state = router.getRouteHealthState("route-a");
			expect(state.status).toBe("backoff");
			if (state.status === "backoff") {
				expect(state.last_error_kind).toBe(kind);
			}
			expect(router.getRouteHealthState("route-b").status).toBe("healthy");
		}, 20_000);
	}

	it("cools an unavailable-model route down so the next turn skips it without a 400 (#651)", async () => {
		const unavailable = new FailingBackend(
			() =>
				new LLMError(
					"ValidationException: data retention mode 'default' is not available for this model",
					"bedrock",
					400,
				),
		);
		const healthy = new TextBackend("served by route-b");
		const router = makeRouter(unavailable, healthy);

		const first = await makeLoop(router).run();
		expect(first.error).toBeUndefined();
		expect(unavailable.calls).toBe(1);
		expect(healthy.calls).toBe(1);
		const state = router.getRouteHealthState("route-a");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") {
			expect(state.last_error_kind).toBe("model_unavailable");
			// Cooled down at the ceiling, not the 30s first-failure step.
			expect(state.next_trial_at - Date.now()).toBeGreaterThan(60 * 60 * 1000);
		}
		// No driver-bug advisory: this is route unavailability, not a malformed request.
		const advisories = db
			.query("SELECT COUNT(*) AS n FROM advisories WHERE evidence LIKE '%data retention%'")
			.get() as { n: number };
		expect(advisories.n).toBe(0);

		threadId = randomUUID();
		const second = await makeLoop(router).run();
		expect(second.error).toBeUndefined();
		expect(unavailable.calls).toBe(1);
		expect(healthy.calls).toBe(2);
	}, 20_000);

	it("does not fail over on a model refusal", async () => {
		const refusing = new FailingBackend(
			() =>
				new LLMRefusalError(
					"declined",
					"anthropic",
					{
						vendor: "anthropic",
						category: "safety",
						raw_reason: "refusal",
						substitutable: false,
					} as never,
					400,
				),
		);
		const healthy = new TextBackend("should not run");
		const router = makeRouter(refusing, healthy);

		await makeLoop(router).run();

		expect(healthy.calls).toBe(0);
		expect(router.getRouteHealthState("route-a").status).toBe("healthy");
	});

	it("keeps the full error chain when every route fails", async () => {
		const a = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
		const b = new FailingBackend(() => new LLMError("Unauthorized: token expired", "ocgo", 401));
		const router = makeRouter(a, b);

		const result = await makeLoop(router).run();

		expect(result.error).toBeDefined();
		expect(a.calls).toBe(1);
		expect(b.calls).toBe(1);
		// The final error names both failed routes and both causes.
		expect(result.error).toContain("route-a");
		expect(result.error).toContain("Weekly usage limit reached");
		expect(result.error).toContain("route-b");
		expect(result.error).toContain("token expired");
		expect(router.getRouteHealthState("route-a").status).toBe("backoff");
		expect(router.getRouteHealthState("route-b").status).toBe("backoff");
	});

	it("names the refusing route in a single-route quota notice (#667)", async () => {
		const a = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
		const backends = new Map<string, LLMBackend>([["route-a", a]]);
		const configs = new Map<string, BackendConfig>([
			[
				"route-a",
				{ id: "route-a", provider: "openai-compatible", model: "m1", logicalModel: "m1" },
			],
		]);
		const router = new ModelRouter(backends, "route-a", undefined, configs);
		const routeId = router.getRouteId("route-a") ?? "route-a";

		const result = await makeLoop(router).run();

		expect(a.calls).toBe(1);
		expect(result.error).toContain("Weekly usage limit reached");
		expect(result.error).toContain(`[route ${routeId}]`);
	});

	it("keeps the local route's cause when failover lands on a remote route that also fails", async () => {
		// One local route on this host plus one remote route on a peer: the usual
		// two-host cluster shape. The peer does not advertise work_spool_capable,
		// so the relay attempt fails fast with a typed routing error.
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 0, ?, ?, 0)",
			[
				"remote-site",
				"remote-host",
				JSON.stringify([
					{
						id: "m1",
						logical_model: "m1",
						route_id: "remote-site:openai-compatible:m1",
						capabilities: CAPS,
					},
				]),
				now,
				now,
			],
		);
		try {
			const a = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
			const backends = new Map<string, LLMBackend>([["route-a", a]]);
			const configs = new Map<string, BackendConfig>([
				[
					"route-a",
					{ id: "route-a", provider: "openai-compatible", model: "m1", logicalModel: "m1" },
				],
			]);
			const router = new ModelRouter(backends, "route-a", undefined, configs);

			const result = await makeLoop(router).run();

			expect(result.error).toBeDefined();
			expect(a.calls).toBe(1);
			// Both the local route's usage cap and the remote attempt are named.
			expect(result.error).toContain("route-a");
			expect(result.error).toContain("Weekly usage limit reached");
			expect(result.error).toContain("remote-site:openai-compatible:m1");
			expect(result.error).toContain("work_spool_capable");
			expect(router.getRouteHealthState("route-a").status).toBe("backoff");
		} finally {
			db.run("DELETE FROM hosts WHERE site_id = ?", ["remote-site"]);
		}
	}, 20_000);

	it("records a terminal failure exactly once (no double backoff)", async () => {
		const a = new FailingBackend(() => new LLMError("Bad Request", "zai", 400));
		const b = new FailingBackend(() => new LLMError("Bad Request", "zai", 400));
		const router = makeRouter(a, b);

		await makeLoop(router).run();

		for (const id of ["route-a", "route-b"]) {
			const state = router.getRouteHealthState(id);
			expect(state.status).toBe("backoff");
			if (state.status === "backoff") expect(state.consecutive_failures).toBe(1);
		}
	});

	describe("another spoke's routes rank first (#684)", () => {
		const REMOTE_ROUTE = "remote-site:openai-compatible:m1";

		function seedRemoteSpoke(localRouteId: string) {
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 0, ?, ?, 0)",
				[
					"remote-site",
					"remote-host",
					JSON.stringify([
						{ id: "m1", logical_model: "m1", route_id: REMOTE_ROUTE, capabilities: CAPS },
					]),
					now,
					now,
				],
			);
			db.run(
				"INSERT INTO model_routing_rules (logical_model, route_order, fallback_policy, deleted, modified_at) VALUES (?, ?, NULL, 0, ?)",
				["m1", JSON.stringify([REMOTE_ROUTE, localRouteId]), now],
			);
		}

		function clearRemoteSpoke() {
			db.run("DELETE FROM hosts WHERE site_id = ?", ["remote-site"]);
			db.run("DELETE FROM model_routing_rules WHERE logical_model = ?", ["m1"]);
		}

		it("serves the turn on the healthy local route after the remote spoke's route fails, on every turn", async () => {
			const local = new TextBackend("served locally");
			const backends = new Map<string, LLMBackend>([["route-a", local]]);
			const configs = new Map<string, BackendConfig>([
				[
					"route-a",
					{ id: "route-a", provider: "openai-compatible", model: "m1", logicalModel: "m1" },
				],
			]);
			const router = new ModelRouter(backends, "route-a", undefined, configs);
			seedRemoteSpoke(router.getRouteId("route-a") ?? "route-a");
			try {
				// First turn: the remote route ranks first, fails before output, and the
				// same turn continues on the local route without a user bump.
				const first = await makeLoop(router).run();
				expect(first.error).toBeUndefined();
				expect(local.calls).toBe(1);

				// A fresh turn on the same thread after local success is served again,
				// whether or not it re-tries the cooling remote route first.
				const second = await makeLoop(router).run();
				expect(second.error).toBeUndefined();
				expect(local.calls).toBe(2);
			} finally {
				clearRemoteSpoke();
			}
		}, 20_000);
	});

	it("names ineligible routes the chain never tried, with their reasons (#684)", async () => {
		const a = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
		const b = new TextBackend("cooling, never called");
		const router = makeRouter(a, b);
		// route-b is already cooling when the turn starts, so the walk skips it.
		router.recordRouteFailure("route-b", { errorKind: "rate_limit", retryAfterMs: 600_000 });
		const routeB = router.getRouteId("route-b") ?? "route-b";

		const result = await makeLoop(router).run();

		expect(a.calls).toBe(1);
		expect(b.calls).toBe(0);
		expect(result.error).toContain("Weekly usage limit reached");
		expect(result.error).toContain("[not tried: ");
		expect(result.error).toMatch(new RegExp(`not tried: [^\\]]*${routeB}: backoff until \\d{4}-`));
	});

	it("names a warming-up route the chain never tried (#684)", async () => {
		const a = new FailingBackend(() => new LLMError("Unauthorized", "zai", 401));
		const b = new TextBackend("warming, never called");
		const router = makeRouter(a, b);
		router.markNotReady("route-b");
		const routeB = router.getRouteId("route-b") ?? "route-b";

		const result = await makeLoop(router).run();

		expect(b.calls).toBe(0);
		expect(result.error).toContain(`${routeB}: backend warming up`);
	});

	it("omits the not-tried section when every route was tried", async () => {
		const a = new FailingBackend(() => new LLMError("Weekly usage limit reached", "zai", 402));
		const b = new FailingBackend(() => new LLMError("Unauthorized: token expired", "ocgo", 401));
		const result = await makeLoop(makeRouter(a, b)).run();
		expect(result.error).toContain("all 2 routes failed");
		expect(result.error).not.toContain("not tried");
	});

	it("does not walk same-window routes on a prompt-too-long rejection (#748)", async () => {
		const tooLong = new FailingBackend(
			() => new LLMError("prompt is too long: 1206928 tokens > 1000000 maximum", "bedrock", 400),
		);
		const other = new TextBackend("same window, must not run");
		const router = makeRouter(tooLong, other);

		const result = await makeLoop(router).run();

		expect(tooLong.calls).toBe(1);
		expect(other.calls).toBe(0);
		expect(router.getRouteHealthState("route-a").status).toBe("healthy");
		expect(result.error).toContain("prompt is too long");
		expect(result.error).toContain("exceeded the model's context window");
		const advisories = db
			.query(
				"SELECT COUNT(*) AS n FROM advisories WHERE thread_id = ? AND type = 'route_driver_bug'",
			)
			.get(threadId) as { n: number };
		expect(advisories.n).toBe(0);
	});

	it("moves a prompt-too-long rejection from a 200k route to a 1M route, never another 200k route (#748)", async () => {
		class NarrowFailing extends FailingBackend {
			override capabilities() {
				return { ...CAPS, max_context: 200_000 };
			}
		}
		class WindowBackend extends TextBackend {
			constructor(
				text: string,
				private readonly window: number,
			) {
				super(text);
			}
			override capabilities() {
				return { ...CAPS, max_context: this.window };
			}
		}
		const tooLong = new NarrowFailing(
			() => new LLMError("prompt is too long: 210000 tokens > 200000 maximum", "bedrock", 400),
		);
		const sameWindow = new WindowBackend("same 200k window, must not run", 200_000);
		const wide = new WindowBackend("served on the 1M window", 1_000_000);
		// RouteIds as production mints them, so the walk can exclude the rejecting
		// route without recording a health failure against it.
		const ids = ["route-a", "route-b", "route-c"];
		const cfg = (id: string): BackendConfig => ({
			id,
			provider: "openai-compatible",
			model: "m1",
			logicalModel: "m1",
		});
		const router = new ModelRouter(
			new Map<string, LLMBackend>([
				["route-a", tooLong],
				["route-b", sameWindow],
				["route-c", wide],
			]),
			"route-a",
			undefined,
			new Map(ids.map((id) => [id, cfg(id)])),
			undefined,
			Date.now,
			new Map(
				ids.map((id) => [
					id,
					{
						routeId: `site:openai-compatible:${id}` as never,
						reasoningOrigin: "site:openai-compatible",
					},
				]),
			),
		);

		const result = await makeLoop(router).run();

		expect(result.error).toBeUndefined();
		expect(tooLong.calls).toBe(1);
		expect(sameWindow.calls).toBe(0);
		expect(wide.calls).toBe(1);
		expect(router.getRouteHealthState("site:openai-compatible:route-a").status).toBe("healthy");
		const advisories = db
			.query(
				"SELECT COUNT(*) AS n FROM advisories WHERE thread_id = ? AND type = 'route_driver_bug'",
			)
			.get(threadId) as { n: number };
		expect(advisories.n).toBe(0);
	});

	it("headlines a prompt-too-long cause ahead of an earlier route's quota error (#748)", async () => {
		const quota = new FailingBackend(
			() => new LLMError("You have exceeded your monthly quota", "github-copilot", 402),
		);
		const tooLong = new FailingBackend(
			() => new LLMError("prompt is too long: 1206928 tokens > 1000000 maximum", "bedrock", 400),
		);

		const result = await makeLoop(makeRouter(quota, tooLong)).run();

		const error = result.error ?? "";
		expect(error.indexOf("prompt is too long")).toBeGreaterThanOrEqual(0);
		expect(error.indexOf("prompt is too long")).toBeLessThan(error.indexOf("monthly quota"));
		expect(error).toContain("all 2 routes failed");
	});
});
