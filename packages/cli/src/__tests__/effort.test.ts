import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { RegisteredTool, ToolContext } from "@bound/agent";
import { createAgentTools, MainAgentLoop } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { type CliIO, main } from "../boundctl-main";

/**
 * Runtime reasoning effort across its four entry points (§5.6): aux `invoke`
 * `effort`, Yard `infer()` `effort`, the `effort` field a BoundAgentLoop puts
 * on a remote inference payload, and `boundctl effort show|set|clear`. Each
 * test pins explicit propagation, omission when unset, and input validation
 * where the surface validates.
 */

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	extended_thinking: false,
	max_context: 100_000,
};

/** The native tool named `name` from the registered agent tool set. */
function agentTool(ctx: ToolContext, name: string): RegisteredTool {
	const tool = createAgentTools(ctx).find((t) => t.toolDefinition.function.name === name);
	if (!tool) throw new Error(`no native tool named ${name}`);
	return tool;
}

const NOOP_LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

class CapturingBackend implements LLMBackend {
	readonly params: ChatParams[] = [];
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		this.params.push(params);
		yield { type: "text", content: "ok" };
		yield {
			type: "done",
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

function routerFor(id: string, backend: LLMBackend, config?: Partial<BackendConfig>): ModelRouter {
	return new ModelRouter(
		new Map([[id, backend]]),
		id,
		undefined,
		new Map<string, BackendConfig>([
			[id, { id, provider: "openai-compatible", model: id, logicalModel: id, ...config }],
		]),
	);
}

describe("aux invoke effort", () => {
	let db: Database;
	let ctx: ToolContext;
	type RunnerParams = Parameters<NonNullable<ToolContext["auxLoopRunner"]>>[0];
	let runs: RunnerParams[];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted)
			 VALUES ('parent-thread', 'user-1', 'boundless', 'test-site', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0)`,
		);
		runs = [];
		ctx = {
			db,
			siteId: "test-site",
			threadId: "parent-thread",
			eventBus: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} } as never,
			logger: NOOP_LOGGER,
			auxLoopRunner: async (params) => {
				runs.push(params);
				return { summary: "done" };
			},
		} as ToolContext;
	});

	afterEach(() => {
		db.close();
	});

	async function exec(input: Record<string, unknown>): Promise<string> {
		const tool = agentTool(ctx, "aux");
		if (!tool.execute) throw new Error("aux tool has no execute");
		return String(await tool.execute(input));
	}

	function seedMetadata(threadId: string): Record<string, unknown> {
		const row = db
			.query<{ metadata: string | null }, [string]>(
				"SELECT metadata FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT 1",
			)
			.get(threadId);
		return row?.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : {};
	}

	it("passes an explicit effort to the runner and records it on the durable seed", async () => {
		await exec({ action: "define", name: "tama", persona: "test" });
		await exec({ action: "invoke", name: "tama", instructions: "inspect", effort: "high" });
		expect(runs).toHaveLength(1);
		expect(runs[0]?.effort).toBe("high");
		expect(seedMetadata(runs[0]?.threadId ?? "").effort).toBe("high");
	});

	it("omits effort from the runner and the seed when the invocation sets none", async () => {
		await exec({ action: "define", name: "tama", persona: "test" });
		await exec({ action: "invoke", name: "tama", instructions: "inspect" });
		expect(runs).toHaveLength(1);
		expect(runs[0]).not.toHaveProperty("effort");
		expect(seedMetadata(runs[0]?.threadId ?? "")).not.toHaveProperty("effort");
	});

	it("rejects an effort outside the vocabulary without running the errand", async () => {
		await exec({ action: "define", name: "tama", persona: "test" });
		const out = await exec({
			action: "invoke",
			name: "tama",
			instructions: "inspect",
			effort: "extreme",
		});
		expect(out).toContain("effort");
		expect(runs).toHaveLength(0);
	});
});

describe("yard infer() effort", () => {
	let db: Database;
	let backend: CapturingBackend;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.exec("INSERT INTO host_meta (key, value) VALUES ('site_id', 'test-site')");
		backend = new CapturingBackend();
	});

	afterEach(() => {
		db.close();
	});

	async function runYard(router: ModelRouter, program: string): Promise<Record<string, unknown>> {
		const registry = new Map<string, RegisteredTool>();
		const ctx = {
			db,
			siteId: "test-site",
			eventBus: { emit: () => {} } as never,
			logger: NOOP_LOGGER,
			modelRouter: router,
			getToolRegistry: () => registry,
		} as ToolContext;
		const tool = agentTool(ctx, "yard");
		registry.set("yard", tool);
		if (!tool.execute) throw new Error("yard tool has no execute");
		const raw = await tool.execute({ program });
		const content = typeof raw === "string" ? raw : (raw as { content: string }).content;
		return JSON.parse(content) as Record<string, unknown>;
	}

	it("sends an explicit infer() effort over the static backend effort", async () => {
		const out = await runYard(
			routerFor("m1", backend, { effort: "low" }),
			`function* main() { return yield infer("m1", { prompt: "go", effort: "high" }); }`,
		);
		expect(out.result).toBe("ok");
		expect(backend.params[0]?.effort).toBe("high");
	});

	it("falls back to the static backend effort when infer() sets none", async () => {
		await runYard(
			routerFor("m1", backend, { effort: "low" }),
			`function* main() { return yield infer("m1", { prompt: "go" }); }`,
		);
		expect(backend.params[0]?.effort).toBe("low");
	});

	it("omits effort entirely when no level is configured anywhere", async () => {
		await runYard(
			routerFor("m1", backend),
			`function* main() { return yield infer("m1", { prompt: "go" }); }`,
		);
		expect(backend.params[0]).toBeDefined();
		expect(backend.params[0]?.effort).toBeUndefined();
	});

	it("throws a guest TypeError for an effort outside the vocabulary", async () => {
		const out = await runYard(
			routerFor("m1", backend),
			`function* main() {
				try { yield infer("m1", { prompt: "go", effort: "extreme" }); return "unreachable"; }
				catch (e) { return e.message; }
			}`,
		);
		expect(String(out.result)).toContain("infer() effort must be one of");
		expect(backend.params).toHaveLength(0);
	});
});

describe("BoundAgentLoop remote inference payload effort", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
			[
				"remote-site",
				"remote-host",
				JSON.stringify([
					{
						id: "remote-model",
						logical_model: "remote-model",
						route_id: "remote-site:openai-compatible:remote-model",
						capabilities: CAPS,
						reasoning: { supported: true },
					},
				]),
				now,
				now,
			],
		);
	});

	afterEach(() => {
		db.close();
	});

	/** Run one turn against the remote-only model, abort once the request row lands. */
	async function captureRemotePayload(effort?: string): Promise<Record<string, unknown>> {
		const ctx = {
			db,
			logger: NOOP_LOGGER,
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "local-host",
			siteId: "local-site",
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const abort = new AbortController();
		const threadId = randomUUID();
		const loop = new MainAgentLoop(
			ctx,
			sandbox as never,
			routerFor("local-model", new CapturingBackend()),
			{
				threadId,
				userId: "user-1",
				modelId: "remote-model",
				abortSignal: abort.signal,
				...(effort !== undefined && { effort }),
			},
		);
		const done = loop.run();
		const deadline = Date.now() + 10_000;
		let payload: string | undefined;
		while (payload === undefined && Date.now() < deadline) {
			const row = db
				.query<{ payload: string }, []>(
					"SELECT payload FROM durable_work WHERE kind = 'inference' ORDER BY rowid DESC LIMIT 1",
				)
				.get();
			if (row) payload = row.payload;
			else await new Promise((r) => setTimeout(r, 10));
		}
		abort.abort();
		await done;
		if (payload === undefined) throw new Error("no inference durable_work row was written");
		const parsed = JSON.parse(payload) as Record<string, unknown>;
		// The durable row may wrap the inference request in an envelope.
		return (
			typeof parsed.payload === "object" && parsed.payload !== null ? parsed.payload : parsed
		) as Record<string, unknown>;
	}

	it("forwards an invocation-level effort on the relay payload", async () => {
		const payload = await captureRemotePayload("xhigh");
		expect(payload.model).toBe("remote-model");
		expect(payload.effort).toBe("xhigh");
	}, 20_000);

	it("leaves effort off the relay payload when the loop carries none", async () => {
		const payload = await captureRemotePayload();
		expect(payload.model).toBe("remote-model");
		expect(payload).not.toHaveProperty("effort");
	}, 20_000);
});

describe("boundctl effort", () => {
	interface Hit {
		method: string;
		body: unknown;
	}

	function captureIO(): { io: CliIO; errors: string[] } {
		const errors: string[] = [];
		return { io: { log: () => {}, error: (m) => errors.push(m) }, errors };
	}

	async function withDaemon(
		respond: (req: Request) => Response,
		run: (url: string, hits: Hit[], logs: string[]) => Promise<void>,
	): Promise<void> {
		const hits: Hit[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "localhost",
			async fetch(req) {
				if (new URL(req.url).pathname !== "/api/routing/cluster-defaults") {
					return new Response("not found", { status: 404 });
				}
				const text = req.method === "GET" ? "" : await req.text();
				hits.push({ method: req.method, body: text ? JSON.parse(text) : undefined });
				return respond(req);
			},
		});
		const logs: string[] = [];
		const original = console.log;
		console.log = (...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		};
		try {
			await run(`http://localhost:${server.port}`, hits, logs);
		} finally {
			console.log = original;
			server.stop(true);
		}
	}

	const ok = () => Response.json({ ok: true });

	it("show prints the cluster default, sorted per-model entries, and precedence", async () => {
		await withDaemon(
			() =>
				Response.json({
					default_effort: "medium",
					model_efforts: { "z-model": "high", "a-model": "low" },
				}),
			async (url, hits, logs) => {
				const { io, errors } = captureIO();
				expect(await main(["effort", "show", "--url", url], io)).toBe(0);
				expect(errors).toEqual([]);
				expect(hits.map((h) => h.method)).toEqual(["GET"]);
				expect(logs).toEqual([
					"Cluster default effort: medium",
					"Per-model efforts:",
					"  a-model: low",
					"  z-model: high",
					"Precedence: explicit invocation > per-model > cluster default > model_backends effort.",
				]);
			},
		);
	});

	it("show reports unset values", async () => {
		await withDaemon(
			() => Response.json({ default_effort: null, model_efforts: {} }),
			async (url, _hits, logs) => {
				expect(await main(["effort", "show", "--url", url], captureIO().io)).toBe(0);
				expect(logs[0]).toBe("Cluster default effort: (unset)");
				expect(logs[1]).toBe("Per-model efforts: (none)");
			},
		);
	});

	it("show fails against a daemon that predates the effort fields", async () => {
		await withDaemon(
			() => Response.json({ default_fallback_models: [], roles: {} }),
			async (url) => {
				const { io, errors } = captureIO();
				expect(await main(["effort", "show", "--url", url], io)).toBe(1);
				expect(errors.join("\n")).toContain("does not report effort controls");
			},
		);
	});

	it("set without --model PUTs default_effort", async () => {
		await withDaemon(ok, async (url, hits, logs) => {
			expect(await main(["effort", "set", "high", "--url", url], captureIO().io)).toBe(0);
			expect(hits).toEqual([{ method: "PUT", body: { default_effort: "high" } }]);
			expect(logs).toEqual(["Cluster default effort: high"]);
		});
	});

	it("set with --model PUTs a one-entry model_efforts patch", async () => {
		await withDaemon(ok, async (url, hits, logs) => {
			expect(
				await main(["effort", "set", "low", "--model", "ergo-1-0", "--url", url], captureIO().io),
			).toBe(0);
			expect(hits).toEqual([{ method: "PUT", body: { model_efforts: { "ergo-1-0": "low" } } }]);
			expect(logs).toEqual(["Effort for ergo-1-0: low"]);
		});
	});

	it("set rejects an invalid level before any request", async () => {
		await withDaemon(ok, async (url, hits) => {
			const { io, errors } = captureIO();
			expect(await main(["effort", "set", "extreme", "--url", url], io)).toBe(1);
			expect(errors.join("\n")).toContain('Invalid effort "extreme"');
			expect(hits).toEqual([]);
		});
	});

	it("set without a level exits 1 before any request", async () => {
		await withDaemon(ok, async (url, hits) => {
			const { io, errors } = captureIO();
			expect(await main(["effort", "set", "--url", url], io)).toBe(1);
			expect(errors.join("\n")).toContain("level is required");
			expect(hits).toEqual([]);
		});
	});

	it("clear without --model PUTs default_effort: null", async () => {
		await withDaemon(ok, async (url, hits, logs) => {
			expect(await main(["effort", "clear", "--url", url], captureIO().io)).toBe(0);
			expect(hits).toEqual([{ method: "PUT", body: { default_effort: null } }]);
			expect(logs).toEqual(["Cluster default effort: cleared"]);
		});
	});

	it("clear with --model PUTs a null model_efforts entry", async () => {
		await withDaemon(ok, async (url, hits, logs) => {
			expect(
				await main(["effort", "clear", "--model", "ergo-1-0", "--url", url], captureIO().io),
			).toBe(0);
			expect(hits).toEqual([{ method: "PUT", body: { model_efforts: { "ergo-1-0": null } } }]);
			expect(logs).toEqual(["Effort for ergo-1-0: cleared"]);
		});
	});

	it("surfaces the daemon's validation error with the HTTP status", async () => {
		await withDaemon(
			() => Response.json({ error: 'model_efforts targets unknown model "nope"' }, { status: 422 }),
			async (url) => {
				const { io, errors } = captureIO();
				expect(await main(["effort", "set", "high", "--model", "nope", "--url", url], io)).toBe(1);
				const text = errors.join("\n");
				expect(text).toContain("Setting effort failed (HTTP 422)");
				expect(text).toContain("unknown model");
			},
		);
	});

	it("prints the family usage for an unknown subcommand", async () => {
		const { io, errors } = captureIO();
		await main(["effort", "bogus"], io);
		expect(errors.join("\n")).toContain("Usage: boundctl effort");
	});
});
