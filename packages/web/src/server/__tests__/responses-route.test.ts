import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type {
	BackendCapabilities,
	BackendConfig,
	ChatParams,
	LLMBackend,
	StreamChunk,
} from "@bound/llm";
import { GitHubCopilotDriver, LLMError, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createResponsesRoutes } from "../routes/responses";

// Drives the real /v1/responses route handler end-to-end: the request handler
// body, tool/tool_choice translation, non-streaming collectResponse, the
// streaming SseEmitter, the real withTransientRetry/withFailureLog wrappers,
// and error mapping. The pure translation helpers (inputToMessages, assembleOutput,
// classifyErrorType) are covered by the sibling responses-*.test.ts files; this
// file exercises everything that only runs when a request flows through the app.

const SITE_ID = "site-test";

/** Async iterable from a fixed chunk array — no generator syntax (useYield lint). */
function chunkStream(chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
	return {
		[Symbol.asyncIterator]() {
			let i = 0;
			return {
				next: () =>
					Promise.resolve(
						i < chunks.length
							? { value: chunks[i++], done: false }
							: { value: undefined as unknown as StreamChunk, done: true },
					),
			};
		},
	};
}

/** Async iterable that rejects immediately with the given error. */
function errorStream(err: Error): AsyncIterable<StreamChunk> {
	return {
		[Symbol.asyncIterator]() {
			return { next: () => Promise.reject(err) };
		},
	};
}

function doneChunk(overrides?: Partial<Extract<StreamChunk, { type: "done" }>>): StreamChunk {
	return {
		type: "done",
		usage: {
			input_tokens: 11,
			output_tokens: 7,
			cache_write_tokens: 0,
			cache_read_tokens: 3,
			estimated: false,
		},
		finish_reason: "stop",
		...overrides,
	} as StreamChunk;
}

const CAPS: BackendCapabilities = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	extended_thinking: false,
	max_context: 128_000,
};

/**
 * Minimal LLMBackend whose `chat` returns a caller-supplied stream factory, and
 * records the ChatParams it was called with so tests can assert translation.
 */
class StubBackend implements LLMBackend {
	public lastParams: ChatParams | null = null;
	public calls = 0;
	constructor(private readonly factory: (params: ChatParams) => AsyncIterable<StreamChunk>) {}
	chat(params: ChatParams): AsyncIterable<StreamChunk> {
		this.lastParams = params;
		this.calls++;
		return this.factory(params);
	}
}

/**
 * ModelRouter with a single registered local backend. `register()` uses the
 * router's own dynamic-backend primitives so resolveModel's local path resolves
 * (effective caps carry a max_context, which buildLocalResolution requires).
 */
function routerWith(modelId: string, backend: LLMBackend): ModelRouter {
	const router = new ModelRouter(new Map(), modelId);
	router.addDynamicBackend(modelId, backend, CAPS);
	return router;
}

function makeDb(): Database {
	const d = new Database(":memory:");
	// The remote-model lookup in resolveModel reads the hosts table; apply the
	// real schema so an unknown-model request resolves to a 404 error object
	// rather than throwing on a missing table (which would surface as a 500).
	applySchema(d);
	return d;
}

/** Parse an SSE body into ordered { event, data } records. */
function parseSse(body: string): Array<{ event: string; data: Record<string, unknown> }> {
	const out: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of body.split("\n\n")) {
		const lines = block.split("\n");
		let event = "";
		let data = "";
		for (const line of lines) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) data += line.slice(5).trim();
		}
		if (event && data) out.push({ event, data: JSON.parse(data) });
	}
	return out;
}

let db: Database;
const bus = new TypedEventEmitter();

beforeEach(() => {
	db = makeDb();
});
afterEach(() => {
	db.close();
});

describe("POST /v1/responses — request validation and error mapping", () => {
	it.each([false, true])(
		"returns a client error for an explicit remote decision model (stream=%s)",
		async (stream) => {
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at) VALUES (?, ?, ?, 0, ?, ?)",
				[
					"peer",
					"Peer",
					JSON.stringify([
						{ id: "judge", capabilities: { max_context: 64_000, modality: "decision" } },
					]),
					now,
					now,
				],
			);
			const backend = new StubBackend(() => chunkStream([]));
			const app = createResponsesRoutes(db, routerWith("chat", backend), bus, SITE_ID);
			const res = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "judge", input: "hi", stream }),
			});
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.error.type).toBe("invalid_request_error");
			expect(json.error.message).toContain("decision model");
			expect(backend.calls).toBe(0);
		},
	);

	it("returns 400, not 503, for an explicit warming decision backend", async () => {
		const backend = new StubBackend(() => chunkStream([]));
		const router = routerWith("chat", backend);
		router.addDynamicBackend("judge", backend, {
			...router.getEffectiveCapabilities("chat")!,
			modality: "decision",
		});
		router.markNotReady("judge");
		const app = createResponsesRoutes(db, router, bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "judge", input: "hi" }),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain("decision model");
		expect(backend.calls).toBe(0);
	});

	it("returns 503 when no model router is configured", async () => {
		const app = createResponsesRoutes(db, null, bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi" }),
		});
		expect(res.status).toBe(503);
		const json = (await res.json()) as { error: { message: string; type: string } };
		expect(json.error.type).toBe("server_error");
		expect(json.error.message).toContain("No model router");
	});

	it("returns 400 on an invalid JSON body", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", new StubBackend(chunkStream.bind(null, []))),
			bus,
			SITE_ID,
		);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{not json",
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as { error: { type: string } };
		expect(json.error.type).toBe("invalid_request_error");
	});

	it("rejects previous_response_id with a stateless 400", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", new StubBackend(() => chunkStream([]))),
			bus,
			SITE_ID,
		);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", previous_response_id: "resp_prev" }),
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as { error: { message: string } };
		expect(json.error.message).toContain("stateless");
	});

	it("rejects a conversation field with a stateless 400", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", new StubBackend(() => chunkStream([]))),
			bus,
			SITE_ID,
		);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", conversation: "conv_1" }),
		});
		expect(res.status).toBe(400);
	});

	it("returns 400 when input translation throws", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", new StubBackend(() => chunkStream([]))),
			bus,
			SITE_ID,
		);
		// function_call_output with no prior function_call → inputToMessages throws.
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				// A non-string, non-array input is rejected by inputToMessages.
				input: 42,
			}),
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as { error: { type: string } };
		expect(json.error.type).toBe("invalid_request_error");
	});

	it("returns 400 on empty input", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", new StubBackend(() => chunkStream([]))),
			bus,
			SITE_ID,
		);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: [] }),
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as { error: { message: string } };
		expect(json.error.message).toContain("input");
	});

	it("returns 404 for an unknown model", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("known", new StubBackend(() => chunkStream([]))),
			bus,
			SITE_ID,
		);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "does-not-exist" }),
		});
		expect(res.status).toBe(404);
		const json = (await res.json()) as { error: { type: string; message: string } };
		expect(json.error.type).toBe("invalid_request_error");
		expect(json.error.message).toContain("does-not-exist");
	});
});

describe("POST /v1/responses — non-streaming", () => {
	it("collects a text stream into a single Response object with usage and output", async () => {
		const backend = new StubBackend(() =>
			chunkStream([{ type: "text", content: "Hello world" } as StreamChunk, doneChunk()]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m" }),
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			object: string;
			status: string;
			model: string;
			output: Array<{ type: string; content?: Array<{ text: string }> }>;
			usage: { input_tokens: number; output_tokens: number; total_tokens: number };
		};
		expect(json.object).toBe("response");
		expect(json.status).toBe("completed");
		expect(json.model).toBe("m");
		expect(json.output).toHaveLength(1);
		expect(json.output[0].type).toBe("message");
		expect(json.output[0].content?.[0].text).toBe("Hello world");
		expect(json.usage.input_tokens).toBe(11);
		expect(json.usage.output_tokens).toBe(7);
		expect(json.usage.total_tokens).toBe(18);
	});

	it("passes instructions as system and clamps max_output_tokens by the backend cap", async () => {
		const backend = new StubBackend(() =>
			chunkStream([{ type: "text", content: "ok" } as StreamChunk, doneChunk()]),
		);
		// Cap the backend at 100 output tokens so a larger request is clamped.
		const router = new ModelRouter(new Map(), "m");
		router.addDynamicBackend("m", backend, CAPS, 100);
		const app = createResponsesRoutes(db, router, bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				input: "hi",
				model: "m",
				instructions: "You are terse.",
				max_output_tokens: 5000,
				temperature: 0.3,
				top_p: 0.9,
			}),
		});
		expect(res.status).toBe(200);
		expect(backend.lastParams?.system).toBe("You are terse.");
		expect(backend.lastParams?.max_tokens).toBe(100); // clamped to cap
		expect(backend.lastParams?.temperature).toBe(0.3);
		expect(backend.lastParams?.top_p).toBe(0.9);
	});

	it("translates Responses-flat tools and tool_choice into ToolDefinition + chat params", async () => {
		const backend = new StubBackend(() =>
			chunkStream([{ type: "text", content: "ok" } as StreamChunk, doneChunk()]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				input: "run it",
				model: "m",
				tools: [
					{
						type: "function",
						name: "shell_exec",
						description: "run a shell command",
						parameters: { type: "object", properties: { cmd: { type: "string" } } },
					},
					{ type: "web_search" }, // non-function tool → dropped
				],
				tool_choice: { type: "function", name: "shell_exec" },
			}),
		});
		expect(res.status).toBe(200);
		const tools = backend.lastParams?.tools;
		expect(tools).toHaveLength(1);
		expect(tools?.[0]).toMatchObject({
			type: "function",
			function: { name: "shell_exec", description: "run a shell command" },
		});
		expect(backend.lastParams?.tool_choice).toEqual({ type: "tool", toolName: "shell_exec" });
	});

	it("echoes tool_choice string choices through to chat params", async () => {
		const backend = new StubBackend(() =>
			chunkStream([{ type: "text", content: "ok" } as StreamChunk, doneChunk()]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				input: "x",
				model: "m",
				tools: [{ type: "function", name: "t" }],
				tool_choice: "required",
			}),
		});
		expect(res.status).toBe(200);
		expect(backend.lastParams?.tool_choice).toBe("required");
	});

	it("emits a function_call output item for a tool-call stream", async () => {
		const backend = new StubBackend(() =>
			chunkStream([
				{ type: "tool_use_start", id: "call_1", name: "shell_exec" } as StreamChunk,
				{ type: "tool_use_args", id: "call_1", partial_json: '{"cmd":"ls"}' } as StreamChunk,
				{ type: "tool_use_end", id: "call_1" } as StreamChunk,
				doneChunk({ finish_reason: "tool-calls" }),
			]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				input: "ls",
				model: "m",
				tools: [{ type: "function", name: "shell_exec" }],
			}),
		});
		const json = (await res.json()) as {
			output: Array<{ type: string; name?: string; arguments?: string; call_id?: string }>;
		};
		expect(json.output).toHaveLength(1);
		expect(json.output[0].type).toBe("function_call");
		expect(json.output[0].name).toBe("shell_exec");
		expect(json.output[0].call_id).toBe("call_1");
		expect(json.output[0].arguments).toBe('{"cmd":"ls"}');
	});

	it("maps a context-length provider error to a 400 invalid_request_error", async () => {
		const backend = new StubBackend(() =>
			errorStream(new Error("prompt is too long: 200000 tokens")),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m" }),
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as { error: { type: string } };
		expect(json.error.type).toBe("invalid_request_error");
	});

	it("maps a generic provider error to a 502 server_error", async () => {
		const backend = new StubBackend(() => errorStream(new Error("upstream exploded")));
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m" }),
		});
		expect(res.status).toBe(502);
		const json = (await res.json()) as { error: { type: string; message: string } };
		expect(json.error.type).toBe("server_error");
		expect(json.error.message).not.toContain("upstream exploded");
	});
});

describe("POST /v1/responses — transient retry (real withTransientRetry/withFailureLog)", () => {
	it("retries a transient 529 and succeeds on the second attempt", async () => {
		let calls = 0;
		const backend = new StubBackend(() => {
			calls++;
			if (calls === 1) return errorStream(new LLMError("Overloaded", "anthropic", 529));
			return chunkStream([{ type: "text", content: "recovered" } as StreamChunk, doneChunk()]);
		});
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m" }),
		});
		expect(res.status).toBe(200);
		expect(calls).toBe(2);
		const json = (await res.json()) as { output: Array<{ content?: Array<{ text: string }> }> };
		expect(json.output[0].content?.[0].text).toBe("recovered");
	});

	it("does not retry a non-transient 400 and surfaces the error", async () => {
		let calls = 0;
		const backend = new StubBackend(() => {
			calls++;
			return errorStream(new LLMError("bad request", "openai", 400));
		});
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m" }),
		});
		expect(calls).toBe(1);
		expect(res.status).toBe(502);
	});

	describe("a stated wait (#994)", () => {
		/** Send one request without waiting, and return the retry waits asked for. */
		async function request(backend: LLMBackend) {
			const delays: number[] = [];
			const app = createResponsesRoutes(
				db,
				routerWith("m", backend),
				bus,
				SITE_ID,
				undefined,
				undefined,
				undefined,
				undefined,
				async (ms) => void delays.push(ms),
			);
			const res = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ input: "hi", model: "m" }),
			});
			return { status: res.status, text: await res.text(), delays };
		}
		const failing = (status: number, retryAfterMs: number) =>
			new StubBackend(() =>
				errorStream(new LLMError("No", "openai", status, undefined, retryAfterMs)),
			);

		it("does not wait for a long reset on a real driver's 503", async () => {
			const driver = new GitHubCopilotDriver({
				tokenManager: { getAccessToken: async () => "test" } as never,
				model: "m",
				contextWindow: 128_000,
				account: { apiEndpoint: "https://api.copilot.test", login: "test" } as never,
				fetch: (async (input: RequestInfo | URL) => {
					const url = input instanceof Request ? input.url : String(input);
					if (new URL(url).pathname === "/models") {
						const supported_endpoints = ["/chat/completions"];
						return Response.json({ data: [{ id: "m", supported_endpoints }] });
					}
					const error = { type: "overloaded_error", message: "Overloaded, resets in 2h" };
					return Response.json({ error }, { status: 503 });
				}) as unknown as typeof fetch,
			});
			const backend = new StubBackend((params) => driver.chat(params));
			const { status, text, delays } = await request(backend);
			expect(Math.max(...delays)).toBeLessThanOrEqual(30_000);
			expect(backend.calls).toBe(3);
			expect(status).toBe(502);
			expect(text).not.toContain("Overloaded");
		});

		it("retries another server error with the normal backoff", async () => {
			const backend = failing(503, 30_001);
			const { delays } = await request(backend);
			expect(backend.calls).toBe(3);
			expect(Math.max(...delays)).toBeLessThan(3_000);
		});

		it("returns a 429 with a long wait at once", async () => {
			const backend = failing(429, 30_001);
			const { status, delays } = await request(backend);
			expect(backend.calls).toBe(1);
			expect(delays).toEqual([]);
			expect(status).toBe(429);
		});

		it.each([429, 503])("still honours a short one on a %i", async (status) => {
			const backend = failing(status, 30_000);
			const { delays } = await request(backend);
			expect(backend.calls).toBe(3);
			expect(delays).toEqual([30_000, 30_000]);
		});
	});
});

describe("POST /v1/responses — route that cannot serve the model (#651)", () => {
	class CapsBackend extends StubBackend {
		capabilities(): BackendCapabilities {
			return CAPS;
		}
	}
	const retentionError = () =>
		new LLMError(
			"ai-sdk request failed: The model returned the following errors: data retention mode 'default' is not available for this model",
			"bedrock",
			400,
		);

	function twoRouteRouter(a: LLMBackend, b: LLMBackend): ModelRouter {
		const backends = new Map<string, LLMBackend>([
			["route-a", a],
			["route-b", b],
		]);
		const caps = new Map<string, BackendCapabilities>([
			["route-a", CAPS],
			["route-b", CAPS],
		]);
		const configs = new Map<string, BackendConfig>([
			["route-a", { id: "route-a", provider: "bedrock", model: "m1", logicalModel: "m1" }],
			["route-b", { id: "route-b", provider: "bedrock", model: "m1", logicalModel: "m1" }],
		]);
		return new ModelRouter(backends, "route-a", caps, configs);
	}

	const post = (app: ReturnType<typeof createResponsesRoutes>) =>
		app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m1" }),
		});

	it("fails the same request over to the next route and cools the failed route down", async () => {
		const unavailable = new CapsBackend(() => errorStream(retentionError()));
		const healthy = new CapsBackend(() =>
			chunkStream([{ type: "text", content: "ok" } as StreamChunk, doneChunk()]),
		);
		const router = twoRouteRouter(unavailable, healthy);
		const app = createResponsesRoutes(db, router, bus, SITE_ID);

		const first = await post(app);
		expect(first.status).toBe(200);
		const json = (await first.json()) as { output: Array<{ content?: Array<{ text: string }> }> };
		expect(json.output[0].content?.[0].text).toBe("ok");
		expect(unavailable.calls).toBe(1);
		expect(healthy.calls).toBe(1);
		const state = router.getRouteHealthState("route-a");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") expect(state.last_error_kind).toBe("model_unavailable");

		// The next request skips the cooled route without re-paying the 400.
		const second = await post(app);
		expect(second.status).toBe(200);
		expect(unavailable.calls).toBe(1);
		expect(healthy.calls).toBe(2);
	});

	it("surfaces the provider error when no other route serves the model", async () => {
		const a = new CapsBackend(() => errorStream(retentionError()));
		const b = new CapsBackend(() => errorStream(retentionError()));
		const app = createResponsesRoutes(db, twoRouteRouter(a, b), bus, SITE_ID);
		const res = await post(app);
		expect(res.status).toBe(502);
		expect(a.calls + b.calls).toBe(2);
		expect(await res.text()).toContain("data retention mode");
	});

	it("does not fail over an unrelated 400", async () => {
		const a = new CapsBackend(() => errorStream(new LLMError("bad request", "bedrock", 400)));
		const b = new CapsBackend(() => chunkStream([doneChunk()]));
		const app = createResponsesRoutes(db, twoRouteRouter(a, b), bus, SITE_ID);
		const res = await post(app);
		expect(res.status).toBe(502);
		expect(b.calls).toBe(0);
	});

	describe("a request with tools and an external route (#1086, R-ET20)", () => {
		const ok = () =>
			new CapsBackend(() =>
				chunkStream([{ type: "text", content: "ok" } as StreamChunk, doneChunk()]),
			);
		function modeRouter(
			routes: Array<{
				id: string;
				backend: LLMBackend;
				turnMode?: "external";
				caps?: BackendCapabilities;
			}>,
		): ModelRouter {
			return new ModelRouter(
				new Map(routes.map((r) => [r.id, r.backend])),
				routes[0]?.id ?? "",
				new Map(routes.map((r) => [r.id, r.caps ?? CAPS])),
				new Map(
					routes.map((r): [string, BackendConfig] => [
						r.id,
						{
							id: r.id,
							provider: "test",
							model: "m1",
							logicalModel: "m1",
							...(r.turnMode && { turnMode: r.turnMode }),
						},
					]),
				),
			);
		}
		const postTools = (app: ReturnType<typeof createResponsesRoutes>) =>
			app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: "hi",
					model: "m1",
					tools: [{ type: "function", name: "t" }],
				}),
			});

		it("uses a native route of the same model instead", async () => {
			const external = ok();
			const native = ok();
			const router = modeRouter([
				{ id: "route-a", backend: external, turnMode: "external" },
				{ id: "route-b", backend: native },
			]);
			const res = await postTools(createResponsesRoutes(db, router, bus, SITE_ID));
			expect(res.status).toBe(200);
			expect([external.calls, native.calls]).toEqual([0, 1]);
		});

		it("is refused as a bad request when only an external route serves the model", async () => {
			const external = ok();
			const router = modeRouter([{ id: "route-a", backend: external, turnMode: "external" }]);
			const app = createResponsesRoutes(db, router, bus, SITE_ID);
			const res = await postTools(app);
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("external harness");
			expect(external.calls).toBe(0);
			// Without tools the same route serves the call.
			expect((await post(app)).status).toBe(200);
			expect(external.calls).toBe(1);
		});

		it("does not fail over to an external route", async () => {
			const unavailable = new CapsBackend(() => errorStream(retentionError()));
			const external = ok();
			const router = modeRouter([
				{ id: "route-a", backend: unavailable },
				{ id: "route-b", backend: external, turnMode: "external" },
			]);
			const res = await postTools(createResponsesRoutes(db, router, bus, SITE_ID));
			expect(res.status).toBe(502);
			expect([unavailable.calls, external.calls]).toEqual([1, 0]);
		});

		const postBody = (app: ReturnType<typeof createResponsesRoutes>, body: unknown) =>
			app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		// Tool history without a `tools` array: the caller still runs the tools (R-ET20).
		const toolHistory = {
			model: "m1",
			input: [
				{ role: "user", content: "hi" },
				{ type: "function_call", call_id: "c1", name: "t", arguments: "{}" },
				{ type: "function_call_output", call_id: "c1", output: "42" },
			],
		};
		const withImage = {
			model: "m1",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "what is this" },
						{ type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
					],
				},
			],
		};

		it("treats tool history without tools as caller-run tools and uses a native route", async () => {
			const external = ok();
			const native = ok();
			const router = modeRouter([
				{ id: "route-a", backend: external, turnMode: "external" },
				{ id: "route-b", backend: native },
			]);
			const res = await postBody(createResponsesRoutes(db, router, bus, SITE_ID), toolHistory);
			expect(res.status).toBe(200);
			expect([external.calls, native.calls]).toEqual([0, 1]);
		});

		it("refuses tool history without tools when only an external route serves the model", async () => {
			const external = ok();
			const router = modeRouter([{ id: "route-a", backend: external, turnMode: "external" }]);
			const res = await postBody(createResponsesRoutes(db, router, bus, SITE_ID), toolHistory);
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("external harness");
			expect(external.calls).toBe(0);
		});

		it("a call with an image skips an external route without vision for a native one (R-ET14)", async () => {
			const external = ok();
			const native = ok();
			const router = modeRouter([
				{ id: "route-a", backend: external, turnMode: "external" },
				{ id: "route-b", backend: native, caps: { ...CAPS, vision: true } },
			]);
			const res = await postBody(createResponsesRoutes(db, router, bus, SITE_ID), withImage);
			expect(res.status).toBe(200);
			expect([external.calls, native.calls]).toEqual([0, 1]);
		});

		it("a call with an image is refused when only an external route serves the model (R-ET14)", async () => {
			const external = ok();
			const router = modeRouter([{ id: "route-a", backend: external, turnMode: "external" }]);
			const res = await postBody(createResponsesRoutes(db, router, bus, SITE_ID), withImage);
			expect(res.status).toBe(400);
			expect(external.calls).toBe(0);
		});

		it("still reaches a native route that does not claim tool support", async () => {
			const native = ok();
			const router = modeRouter([
				{ id: "route-a", backend: native, caps: { ...CAPS, tool_use: false } },
			]);
			const res = await postTools(createResponsesRoutes(db, router, bus, SITE_ID));
			expect(res.status).toBe(200);
			expect(native.calls).toBe(1);
		});
	});

	describe("remote routes over the relay", () => {
		const ROUTE_A = "peer-a:bedrock-main:m1";
		const ROUTE_B = "peer-b:bedrock-share:m1";

		function advertise(siteId: string, routeId: string): void {
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at, work_spool_capable) VALUES (?, ?, ?, 0, ?, ?, 1)",
				[
					siteId,
					`${siteId}.local`,
					JSON.stringify([
						{ id: "m1", route_id: routeId, logical_model: "m1", capabilities: CAPS },
					]),
					now,
					now,
				],
			);
		}

		function inferenceRequests(): Array<{ stream_id: string; target_site_id: string }> {
			return db
				.query<{ stream_id: string; target_site_id: string }, []>(
					"SELECT stream_id, target_site_id FROM durable_work WHERE kind = 'inference' ORDER BY rowid",
				)
				.all();
		}

		async function waitForRequests(
			count: number,
		): Promise<Array<{ stream_id: string; target_site_id: string }>> {
			const start = Date.now();
			while (inferenceRequests().length < count) {
				if (Date.now() - start > 5000) throw new Error(`expected ${count} relay requests`);
				await new Promise((r) => setTimeout(r, 10));
			}
			return inferenceRequests();
		}

		/** Write the executor's reply the way the spool delivers it back to this host. */
		function reply(
			streamId: string,
			sourceSite: string,
			kind: "error" | "stream_end",
			payload: unknown,
		): void {
			const now = new Date().toISOString();
			db.run(
				`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
				 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
				[
					`${streamId}-${kind}`,
					SITE_ID,
					kind,
					JSON.stringify(payload),
					`stream:${streamId}:${kind}:0`,
					now,
					new Date(Date.now() + 300_000).toISOString(),
					now,
					streamId,
					sourceSite,
				],
			);
			bus.emit("relay:inbox", { stream_id: streamId, kind });
		}

		it("cools down only the remote route that rejected and serves from the next one", async () => {
			advertise("peer-a", ROUTE_A);
			advertise("peer-b", ROUTE_B);
			const local = new StubBackend(() => chunkStream([doneChunk()]));
			const router = routerWith("other", local);
			const app = createResponsesRoutes(db, router, bus, SITE_ID);

			const pending = post(app);
			const [first] = await waitForRequests(1);
			expect(first.target_site_id).toBe("peer-a");
			reply(first.stream_id, "peer-a", "error", {
				error: retentionError().message,
				retriable: false,
				provider: "bedrock",
				status_code: 400,
			});

			const requests = await waitForRequests(2);
			const second = requests[1];
			expect(second.target_site_id).toBe("peer-b");
			reply(second.stream_id, "peer-b", "stream_end", {
				seq: 0,
				chunks: [{ type: "text", content: "served by share" }, doneChunk()],
			});

			const res = await pending;
			expect(res.status).toBe(200);
			const json = (await res.json()) as { output: Array<{ content?: Array<{ text: string }> }> };
			// The provider text from the second route survives the relay hop.
			expect(json.output[0].content?.[0].text).toBe("served by share");
			expect(local.calls).toBe(0);

			const failed = router.getRouteHealthState(ROUTE_A);
			expect(failed.status).toBe("backoff");
			if (failed.status === "backoff") expect(failed.last_error_kind).toBe("model_unavailable");
			// The route that served was never tried before the failover: no cooldown.
			expect(router.getRouteHealthState(ROUTE_B).status).toBe("healthy");

			// The next request skips the cooled route and goes straight to peer-b.
			const next = post(app);
			const afterNext = await waitForRequests(3);
			expect(afterNext[2].target_site_id).toBe("peer-b");
			reply(afterNext[2].stream_id, "peer-b", "stream_end", {
				seq: 0,
				chunks: [{ type: "text", content: "again" }, doneChunk()],
			});
			expect((await next).status).toBe(200);
		});

		it("returns to a route refused only because its host was restarting (#1075)", async () => {
			const WORKING = "peer-a:a-working:m1";
			const REFUSING = "peer-a:b-refusing:m1";
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at, work_spool_capable) VALUES (?, ?, ?, 0, ?, ?, 1)",
				[
					"peer-a",
					"peer-a.local",
					JSON.stringify(
						[WORKING, REFUSING].map((route_id) => ({
							id: "m1",
							route_id,
							logical_model: "m1",
							capabilities: CAPS,
						})),
					),
					now,
					now,
				],
			);
			const router = routerWith("other", new StubBackend(() => chunkStream([doneChunk()])));
			const pending = post(createResponsesRoutes(db, router, bus, SITE_ID));
			const answer = async (index: number, kind: "error" | "stream_end", payload: unknown) => {
				const request = (await waitForRequests(index + 1))[index];
				reply(request.stream_id, "peer-a", kind, payload);
			};
			const restarting = { error: "executor shutting down", retriable: true };
			await answer(0, "error", restarting);
			await answer(1, "error", restarting);
			// The host is back: the route that was waited on refuses for its own reason.
			await answer(2, "error", {
				error: retentionError().message,
				retriable: false,
				provider: "bedrock",
				status_code: 400,
			});
			await answer(3, "stream_end", {
				seq: 0,
				chunks: [{ type: "text", content: "served after restart" }, doneChunk()],
			});

			const res = await pending;
			expect(res.status).toBe(200);
			expect(await res.text()).toContain("served after restart");
			const routes = db
				.query<{ payload: string }, []>(
					"SELECT payload FROM durable_work WHERE kind = 'inference' ORDER BY rowid",
				)
				.all()
				.map((row) => JSON.parse(row.payload).route_id);
			expect(routes).toEqual([WORKING, REFUSING, REFUSING, WORKING]);
			expect(router.getRouteHealthState(WORKING).status).toBe("healthy");
			expect(router.getRouteHealthState(REFUSING)).toMatchObject({
				status: "backoff",
				consecutive_failures: 1,
			});
		}, 20_000);
	});
});

describe("POST /v1/responses — streaming SSE", () => {
	it("emits the text event sequence ending in response.completed", async () => {
		const backend = new StubBackend(() =>
			chunkStream([
				{ type: "text", content: "Hel" } as StreamChunk,
				{ type: "text", content: "lo" } as StreamChunk,
				doneChunk(),
			]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m", stream: true }),
		});
		expect(res.status).toBe(200);
		const events = parseSse(await res.text());
		const types = events.map((e) => e.event);
		expect(types[0]).toBe("response.created");
		expect(types[1]).toBe("response.in_progress");
		expect(types).toContain("response.output_item.added");
		expect(types).toContain("response.content_part.added");
		expect(types).toContain("response.output_text.delta");
		expect(types).toContain("response.output_text.done");
		expect(types).toContain("response.content_part.done");
		expect(types).toContain("response.output_item.done");
		expect(types[types.length - 1]).toBe("response.completed");

		// Monotonic sequence numbers.
		const seqs = events.map((e) => e.data.sequence_number as number);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);

		// Two text deltas concatenate on the completed envelope.
		const completed = events.at(-1)?.data as {
			response: {
				output: Array<{ content: Array<{ text: string }> }>;
				usage: { total_tokens: number };
			};
		};
		expect(completed.response.output[0].content[0].text).toBe("Hello");
		expect(completed.response.usage.total_tokens).toBe(18);
	});

	it("emits reasoning summary events and carries encrypted_content", async () => {
		const backend = new StubBackend(() =>
			chunkStream([
				{ type: "thinking", content: "Let me think." } as StreamChunk,
				{ type: "thinking", content: "", reasoning_encrypted_content: "ENC" } as StreamChunk,
				{ type: "text", content: "answer" } as StreamChunk,
				doneChunk(),
			]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m", stream: true }),
		});
		const events = parseSse(await res.text());
		const types = events.map((e) => e.event);
		expect(types).toContain("response.reasoning_summary_text.delta");
		expect(types).toContain("response.reasoning_summary_text.done");
		const completed = events.at(-1)?.data as {
			response: { output: Array<{ type: string; encrypted_content?: string }> };
		};
		const reasoningItem = completed.response.output.find((o) => o.type === "reasoning");
		expect(reasoningItem?.encrypted_content).toBe("ENC");
	});

	it("emits function_call_arguments events and a completed function_call item", async () => {
		const backend = new StubBackend(() =>
			chunkStream([
				{ type: "tool_use_start", id: "c1", name: "do_thing" } as StreamChunk,
				{ type: "tool_use_args", id: "c1", partial_json: '{"a":' } as StreamChunk,
				{ type: "tool_use_args", id: "c1", partial_json: "1}" } as StreamChunk,
				{ type: "tool_use_end", id: "c1" } as StreamChunk,
				doneChunk({ finish_reason: "tool-calls" }),
			]),
		);
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				input: "go",
				model: "m",
				stream: true,
				tools: [{ type: "function", name: "do_thing" }],
			}),
		});
		const events = parseSse(await res.text());
		const types = events.map((e) => e.event);
		expect(types).toContain("response.function_call_arguments.delta");
		expect(types).toContain("response.function_call_arguments.done");
		const doneEvt = events.find((e) => e.event === "response.function_call_arguments.done")
			?.data as { arguments: string };
		expect(doneEvt.arguments).toBe('{"a":1}');
		const completed = events.at(-1)?.data as {
			response: { output: Array<{ type: string; name?: string; arguments?: string }> };
		};
		const fnItem = completed.response.output.find((o) => o.type === "function_call");
		expect(fnItem?.name).toBe("do_thing");
		expect(fnItem?.arguments).toBe('{"a":1}');
	});

	it("emits response.failed with a classified error when the stream errors", async () => {
		const backend = new StubBackend(() => errorStream(new Error("context length exceeded")));
		const app = createResponsesRoutes(db, routerWith("m", backend), bus, SITE_ID);
		const res = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: "hi", model: "m", stream: true }),
		});
		const events = parseSse(await res.text());
		const failed = events.find((e) => e.event === "response.failed");
		expect(failed).toBeDefined();
		const data = failed?.data as { response: { error: { code: string; message: string } } };
		expect(data.response.error.code).toBe("invalid_request_error");
		expect(data.response.error.message).toContain("context length");
	});
});
