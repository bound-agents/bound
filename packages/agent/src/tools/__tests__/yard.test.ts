import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { applyMetricsSchema, applySchema, ExecutorTimeoutError, ThreadExecutor } from "@bound/core";
import type { BackendCapabilities, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import type { RegisteredTool, ToolContext } from "../../types.js";
import { createYardTool } from "../yard.js";

/**
 * Yard native tool (slice 2): registry-backed tool dispatch, local model
 * inference through resolveModel, budget limits, and nested-call inheritance.
 * The QuickJS driver itself is covered by yard/__tests__/driver.test.ts; these
 * tests pin the wiring — the YardHost implementation over ToolContext.
 */

function textBackend(reply: string | ((params: ChatParams) => string)): LLMBackend {
	return {
		async *chat(params: ChatParams): AsyncIterable<StreamChunk> {
			const text = typeof reply === "function" ? reply(params) : reply;
			yield { type: "text", content: text };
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
		},
		capabilities(): BackendCapabilities {
			return {
				streaming: true,
				tool_use: false,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				extended_thinking: false,
				max_context: 100_000,
			};
		},
	};
}

function makeRouter(backends: Record<string, LLMBackend>, defaultId: string): ModelRouter {
	return new ModelRouter(new Map(Object.entries(backends)), defaultId);
}

describe("createYardTool", () => {
	let db: Database;
	let ctx: ToolContext;
	let registry: Map<string, RegisteredTool>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.exec("INSERT INTO host_meta (key, value) VALUES ('site_id', 'test-site')");
		registry = new Map();
		ctx = {
			db,
			siteId: "test-site",
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			modelRouter: makeRouter({ "test-model": textBackend("classified") }, "test-model"),
			getToolRegistry: () => registry,
		};
	});

	function invoke(input: Record<string, unknown>) {
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		if (!tool.execute) throw new Error("yard tool has no execute");
		return tool
			.execute(input)
			.then((r) => (typeof r === "string" ? r : (r as { content: string }).content));
	}

	it("registers as a builtin named yard with a description carrying the guest reference", () => {
		const tool = createYardTool(ctx);
		expect(tool.kind).toBe("builtin");
		expect(tool.toolDefinition.function.name).toBe("yard");
		const description = tool.toolDefinition.function.description;
		// The shipped description must teach the full guest syntax (design
		// plan: complete reference, not a summary).
		for (const marker of ["function* main", "tool(", "infer(", "aux(", "all(", "sequence("]) {
			expect(description).toContain(marker);
		}
		// The no-backgrounding rule must be taught up front: a guest that
		// passes background: true gets a runtime rejection (deferred results
		// have no resolution path inside a yard run), so the description has
		// to steer programs to all() for concurrency instead.
		expect(description).toContain("background");
		expect(description).toMatch(/background:\s*true.*(reject|fail|not)/i);
		expect(description).not.toContain('tool("bms_read"');
	});

	it("keeps the description a crisp contract that points to yard-recipes", () => {
		const description = createYardTool(ctx).toolDefinition.function.description ?? "";
		// Recipes live in the skill, not the tool contract.
		expect(description).toContain("yard-recipes");
		// infer() has no tools; nested yard omits budget.
		expect(description).toMatch(/model has no tools/i);
		expect(description).toMatch(/must omit `budget`/);
		// No multi-stage worked programs or fan-out overstatement.
		expect((description.match(/function\* main/g) ?? []).length).toBeLessThanOrEqual(2);
		expect(description).not.toMatch(/dozens of concurrent aux agents/i);
		expect(description).not.toContain("REVIEW GATE");
		expect(description).not.toMatch(/\b(HIGH-LEVEL|WHOLE|FIRST|NO tools)\b/);
		expect(description.split("\n").length).toBeLessThan(40);
	});

	it("normalizes a JSON-string input into a value for the guest", async () => {
		// Models routinely emit nested object params as JSON *text* rather than a
		// nested object (same class as the tavily list-arg serialization). The
		// schema is z.any(), so a string passes validation, then the driver
		// JSON.stringify()s it and the guest JSON.parse()s it straight back to a
		// string — faithfully round-tripping the wrong thing. Observed live: the
		// guest saw typeof input === "string" with Object.keys() returning
		// character indices, so input.field was undefined.
		const raw = await invoke({
			program:
				"function* main(input) { return { t: typeof input, alpha: input.alpha, deep: input.nested.deep }; }",
			input: '{"alpha": 1, "nested": {"deep": true}}',
		});
		const parsed = JSON.parse(raw) as { result: { t: string; alpha: number; deep: boolean } };
		expect(parsed.result.t).toBe("object");
		expect(parsed.result.alpha).toBe(1);
		expect(parsed.result.deep).toBe(true);
	});

	it("passes a genuine object input through unchanged", async () => {
		const raw = await invoke({
			program: "function* main(input) { return { t: typeof input, alpha: input.alpha }; }",
			input: { alpha: 7 },
		});
		const parsed = JSON.parse(raw) as { result: { t: string; alpha: number } };
		expect(parsed.result.t).toBe("object");
		expect(parsed.result.alpha).toBe(7);
	});

	it("keeps a non-JSON string input as a string", async () => {
		// Only strings that parse to an object/array are treated as marshalling
		// artifacts. A plain scalar string is a legitimate input value.
		const raw = await invoke({
			program: "function* main(input) { return { t: typeof input, v: input }; }",
			input: "hello",
		});
		const parsed = JSON.parse(raw) as { result: { t: string; v: string } };
		expect(parsed.result.t).toBe("string");
		expect(parsed.result.v).toBe("hello");
	});

	it("keeps a numeric-looking string input as a string", async () => {
		const raw = await invoke({
			program: "function* main(input) { return { t: typeof input, v: input }; }",
			input: "42",
		});
		const parsed = JSON.parse(raw) as { result: { t: string; v: string } };
		expect(parsed.result.t).toBe("string");
		expect(parsed.result.v).toBe("42");
	});

	it("runs a pure program and returns result + usage + trace_id", async () => {
		const raw = await invoke({
			program: "function* main(input) { return input.n * 2; }",
			input: { n: 21 },
		});
		const out = JSON.parse(raw);
		expect(out.result).toBe(42);
		expect(typeof out.trace_id).toBe("string");
		expect(out.usage.tool_calls).toBe(0);
		expect(out.usage.elapsed_ms).toBeGreaterThanOrEqual(0);
	});

	it("dispatches yielded tool effects through the registry", async () => {
		const seen: unknown[] = [];
		registry.set("fake_search", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "fake_search", description: "x", parameters: {} },
			},
			execute: async (input) => {
				seen.push(input);
				return JSON.stringify(["a", "b", "c"]);
			},
		});
		const raw = await invoke({
			program: `function* main() {
				const hits = yield tool("fake_search", { pattern: "x" });
				return hits.length;
			}`,
		});
		expect(JSON.parse(raw).result).toBe(3);
		expect(seen).toEqual([{ pattern: "x" }]);
	});

	it("dispatches sandbox-kind tools through the ordinary sandbox runner", async () => {
		const seen: Array<{ command: string; timeout?: number; cwd?: string }> = [];
		ctx.executeSandboxTool = async (command, timeout, cwd) => {
			seen.push({ command, timeout, cwd });
			return { stdout: '["a","b"]', stderr: "", exitCode: 0 };
		};
		registry.set("bms_bash", {
			kind: "sandbox",
			toolDefinition: {
				type: "function",
				function: { name: "bms_bash", description: "x", parameters: {} },
			},
		});
		const raw = await invoke({
			program: `function* main() {
				const hits = yield tool("bms_bash", { command: "search", timeout: 1000, cwd: "/x" });
				return hits.length;
			}`,
		});
		expect(JSON.parse(raw).result).toBe(2);
		expect(seen).toEqual([{ command: "search", timeout: 1000, cwd: "/x" }]);
	});

	it("rejects background: true on any tool before dispatching it (#384)", async () => {
		let ran = false;
		ctx.executeSandboxTool = async () => {
			ran = true;
			return { stdout: "ok", stderr: "", exitCode: 0 };
		};
		registry.set("bms_bash", {
			kind: "sandbox",
			toolDefinition: {
				type: "function",
				function: { name: "bms_bash", description: "x", parameters: {} },
			},
		});
		const raw = await invoke({
			program: `function* main() {
				try {
					yield tool("bms_bash", { command: "build", background: true });
					return "ran";
				} catch (e) {
					return String(e);
				}
			}`,
		});
		const result = JSON.parse(raw).result as string;
		expect(result).toContain("background: true is not supported inside yard");
		expect(ran).toBe(false);
	});

	it("returns non-JSON tool output to the guest as a string", async () => {
		registry.set("plain", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "plain", description: "x", parameters: {} },
			},
			execute: async () => "just some text",
		});
		const raw = await invoke({
			program: `function* main() { return yield tool("plain", {}); }`,
		});
		expect(JSON.parse(raw).result).toBe("just some text");
	});

	it("rejects a tool effect naming a tool absent from the registry", async () => {
		const raw = await invoke({
			program: `function* main() {
				try {
					yield tool("no_such_tool", {});
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
		});
		expect(JSON.parse(raw).result).toMatch(/caught:.*no_such_tool/);
	});

	it("dispatches client-kind tools through the awaitable client runner", async () => {
		const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
		ctx.executeClientTool = async (name, args) => {
			seen.push({ name, args });
			return { content: '{"path":"README.md","lines":2}', isError: false };
		};
		registry.set("boundless_read", {
			kind: "client",
			toolDefinition: {
				type: "function",
				function: { name: "boundless_read", description: "x", parameters: {} },
			},
		});
		const raw = await invoke({
			program: `function* main() {
				return yield tool("boundless_read", { file_path: "README.md" });
			}`,
		});
		expect(JSON.parse(raw).result).toEqual({ path: "README.md", lines: 2 });
		expect(seen).toEqual([{ name: "boundless_read", args: { file_path: "README.md" } }]);
	});

	it("throws client-tool errors into the guest generator", async () => {
		ctx.executeClientTool = async () => ({ content: "Error: denied", isError: true });
		registry.set("boundless_read", {
			kind: "client",
			toolDefinition: {
				type: "function",
				function: { name: "boundless_read", description: "x", parameters: {} },
			},
		});
		const raw = await invoke({
			program: `function* main() {
				try { yield tool("boundless_read", {}); return "unreachable"; }
				catch (e) { return e.message; }
			}`,
		});
		expect(JSON.parse(raw).result).toContain("denied");
	});

	it("dispatches infer() through the model router and counts usage", async () => {
		const raw = await invoke({
			program: `function* main() {
				return yield infer("test-model", { prompt: "Classify." });
			}`,
		});
		const out = JSON.parse(raw);
		expect(out.result).toBe("classified");
		expect(out.usage.inference_calls).toBe(1);
		expect(out.usage.inference_tokens).toBeGreaterThan(0);
	});

	it("returns schema-validated JSON from infer() with a schema", async () => {
		ctx.modelRouter = makeRouter(
			{ "test-model": textBackend('{"label": "bug", "confidence": 0.9}') },
			"test-model",
		);
		const raw = await invoke({
			program: `function* main() {
				return yield infer("test-model", {
					prompt: "Classify.",
					schema: {
						type: "object",
						properties: { label: { type: "string" }, confidence: { type: "number" } },
						required: ["label"],
					},
				});
			}`,
		});
		expect(JSON.parse(raw).result).toEqual({ label: "bug", confidence: 0.9 });
	});

	it("passes the schema to the backend as outputSchema on every attempt, and none without a schema (R-ET12)", async () => {
		const seen: Array<ChatParams["outputSchema"]> = [];
		const schema = {
			type: "object",
			properties: { label: { type: "string" } },
			required: ["label"],
		};
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend((params) => {
					seen.push(params.outputSchema);
					return seen.length === 1 ? "not json" : '{"label": "bug"}';
				}),
			},
			"test-model",
		);
		const raw = await invoke({
			program: `function* main(input) {
				const typed = yield infer("test-model", { prompt: "Classify.", schema: input.schema });
				const plain = yield infer("test-model", { prompt: "Say hi." });
				return { typed, plain };
			}`,
			input: { schema },
		});
		// Native validation and the repair re-ask are unchanged: two typed attempts.
		expect(JSON.parse(raw).result.typed).toEqual({ label: "bug" });
		expect(seen).toEqual([schema, schema, undefined]);
	});

	it("sends no outputSchema for a schema that is not a plain object (R-ET12)", async () => {
		const seen: Array<ChatParams["outputSchema"]> = [];
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend((params) => {
					seen.push(params.outputSchema);
					return "true";
				}),
			},
			"test-model",
		);
		await invoke({
			program: `function* main() {
				const a = yield infer("test-model", { prompt: "x", schema: true });
				const b = yield infer("test-model", { prompt: "x", schema: [1] });
				return { a, b };
			}`,
		});
		expect(seen).toHaveLength(2);
		expect(seen).toEqual([undefined, undefined]);
	});

	it("fails the infer() effect once schema repair attempts are exhausted, with a raw excerpt", async () => {
		const prompts: string[] = [];
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend((params) => {
					prompts.push(String(params.messages[0]?.content));
					return '{"confidence": 0.9}';
				}),
			},
			"test-model",
		);
		const raw = await invoke({
			program: `function* main() {
				try {
					yield infer("test-model", {
						prompt: "Classify.",
						schema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
					});
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
		});
		const out = JSON.parse(raw);
		// Default schema_retries is 1: the original attempt plus one re-ask.
		expect(prompts).toHaveLength(2);
		expect(out.result).toMatch(/caught:.*violates the requested schema/i);
		expect(out.result).toMatch(/after 2 attempts/);
		expect(out.result).toContain('{\\"confidence\\": 0.9}');
		// Both attempts' tokens are counted (15 per textBackend reply).
		expect(out.usage.inference_tokens).toBe(30);
		expect(out.usage.inference_calls).toBe(1);
	});

	it("re-asks once with the validation error and raw excerpt, then returns the repaired JSON", async () => {
		const prompts: string[] = [];
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend((params) => {
					prompts.push(String(params.messages[0]?.content));
					return prompts.length === 1 ? "Sure! Here is the label: bug" : '{"label": "bug"}';
				}),
			},
			"test-model",
		);
		const raw = await invoke({
			program: `function* main() {
				return yield infer("test-model", {
					prompt: "Classify the issue.",
					schema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
				});
			}`,
		});
		const out = JSON.parse(raw);
		expect(out.result).toEqual({ label: "bug" });
		expect(prompts).toHaveLength(2);
		const reask = prompts[1] ?? "";
		// The re-ask re-sends the original request...
		expect(reask).toContain("Classify the issue.");
		expect(reask).toContain("JSON Schema");
		// ...plus why the previous reply failed and what it said.
		expect(reask).toContain("Your previous reply failed:");
		expect(reask).toContain("not valid JSON");
		expect(reask).toContain("Sure! Here is the label: bug");
		expect(reask).toMatch(/reply with ONLY a JSON value/i);
		expect(out.usage.inference_tokens).toBe(30);
	});

	it("passes the validator's violations into the re-ask", async () => {
		const prompts: string[] = [];
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend((params) => {
					prompts.push(String(params.messages[0]?.content));
					return prompts.length === 1 ? '{"confidence": 0.9}' : '{"label": "bug"}';
				}),
			},
			"test-model",
		);
		const raw = await invoke({
			program: `function* main() {
				return yield infer("test-model", {
					prompt: "Classify.",
					schema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
				});
			}`,
		});
		expect(JSON.parse(raw).result).toEqual({ label: "bug" });
		expect(prompts[1]).toContain("violates the requested schema");
		expect(prompts[1]).toContain("label");
	});

	it("makes a single attempt when schema_retries is 0", async () => {
		let calls = 0;
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend(() => {
					calls++;
					return "not json";
				}),
			},
			"test-model",
		);
		const raw = await invoke({
			program: `function* main() {
				try {
					yield infer("test-model", { prompt: "p", schema: { type: "object" }, schema_retries: 0 });
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
		});
		const out = JSON.parse(raw);
		expect(calls).toBe(1);
		expect(out.result).toMatch(/caught:.*not valid JSON.*after 1 attempt\b/);
		expect(out.result).toContain("not json");
	});

	it("honors schema_retries: 2 and ignores it without a schema", async () => {
		let calls = 0;
		ctx.modelRouter = makeRouter(
			{
				"test-model": textBackend(() => {
					calls++;
					return "not json";
				}),
			},
			"test-model",
		);
		const raw = await invoke({
			program: `function* main() {
				const text = yield infer("test-model", { prompt: "p", schema_retries: 2 });
				try {
					yield infer("test-model", { prompt: "p", schema: { type: "object" }, schema_retries: 2 });
				} catch (e) {
					return text + " | " + e.message;
				}
			}`,
		});
		expect(calls).toBe(4);
		expect(JSON.parse(raw).result).toMatch(/^not json \| .*after 3 attempts/);
	});

	it("settles a claimed half-open local trial to healthy after a successful infer() (#361, R-RT12)", async () => {
		let nowMs = 1_000_000;
		const router = new ModelRouter(
			new Map([["test-model", textBackend("classified")]]),
			"test-model",
			undefined,
			undefined,
			undefined,
			() => nowMs,
		);
		router.recordRouteFailure("test-model", { errorKind: "server" });
		nowMs += 30_000; // expire the backoff window → half_open
		expect(router.getRouteHealthState("test-model").status).toBe("half_open");
		ctx.modelRouter = router;

		const raw = await invoke({
			program: `function* main() { return yield infer("test-model", { prompt: "Classify." }); }`,
		});
		expect(JSON.parse(raw).result).toBe("classified");
		// The completed infer turn recorded a route success through the settlement
		// wrapper → the recovering route is healthy again and the slot is released.
		expect(router.getRouteHealthState("test-model").status).toBe("healthy");
	});

	function halfOpenRouter(backend: LLMBackend) {
		let nowMs = 1_000_000;
		const router = new ModelRouter(
			new Map([["test-model", backend]]),
			"test-model",
			undefined,
			undefined,
			undefined,
			() => nowMs,
		);
		router.recordRouteFailure("test-model", { errorKind: "server" });
		nowMs += 30_000; // expire the backoff window → half_open
		expect(router.getRouteHealthState("test-model").status).toBe("half_open");
		return router;
	}

	it("settles a claimed half-open trial to backoff when the infer() stream fails (#361)", async () => {
		const failing: LLMBackend = {
			...textBackend("unused"),
			// biome-ignore lint/correctness/useYield: fails before the first yield
			async *chat(): AsyncIterable<StreamChunk> {
				throw new LLMError("upstream 500", "openai-compatible", 500);
			},
		};
		const router = halfOpenRouter(failing);
		ctx.modelRouter = router;

		const raw = await invoke({
			program: `function* main() { return yield infer("test-model", { prompt: "Classify." }); }`,
		});
		expect(raw).toMatch(/upstream 500/);
		// The failed trial settled as a route failure: backed off again, slot freed.
		expect(router.getRouteHealthState("test-model").status).toBe("backoff");
	});

	it("releases a claimed half-open trial when an infer() stream is aborted by the deadline (#361)", async () => {
		const hanging: LLMBackend = {
			...textBackend("unused"),
			async *chat(params: ChatParams): AsyncIterable<StreamChunk> {
				await new Promise<void>((resolve) => {
					if (params.signal?.aborted) return resolve();
					params.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				const err = new Error("aborted");
				err.name = "AbortError";
				throw err;
			},
		};
		const router = halfOpenRouter(hanging);
		ctx.modelRouter = router;

		const raw = await invoke({
			program: `function* main() { return yield infer("test-model", { prompt: "Classify." }); }`,
			budget: { timeout_seconds: 1, concurrency: 2 },
		});
		expect(raw).toMatch(/Error:.*(deadline|timeout|timed out|abort)/i);
		// Let the aborted stream unwind through the settlement wrapper's finally.
		await new Promise((r) => setTimeout(r, 20));
		// An abort records neither success nor failure: still half_open, slot free.
		expect(router.getRouteHealthState("test-model")).toMatchObject({
			status: "half_open",
			trial_in_flight: false,
		});
	});

	it("rejects an out-of-range schema_retries at construction", async () => {
		const raw = await invoke({
			program: `function* main() {
				const errors = [];
				for (const n of [3, -1, 1.5, "1"]) {
					try { infer("test-model", { prompt: "p", schema: {}, schema_retries: n }); errors.push("ok"); }
					catch (e) { errors.push(e.message); }
				}
				return errors;
			}`,
		});
		const result = JSON.parse(raw).result as string[];
		expect(result).toHaveLength(4);
		for (const message of result)
			expect(message).toMatch(/schema_retries must be an integer from 0 to 2/);
	});

	it("fails an infer() naming an unknown model", async () => {
		const raw = await invoke({
			program: `function* main() {
				try {
					yield infer("no-such-model", { prompt: "p" });
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
		});
		expect(JSON.parse(raw).result).toMatch(/caught:/);
	});

	it("errors when no tool registry is wired", async () => {
		ctx.getToolRegistry = undefined;
		const tool = createYardTool(ctx);
		if (!tool.execute) throw new Error("no execute");
		const raw = (await tool.execute({
			program: "function* main() { return 1; }",
		})) as string;
		expect(raw).toMatch(/^Error:/);
	});

	it("enforces the budget timeout across the run", async () => {
		registry.set("slow", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "slow", description: "x", parameters: {} },
			},
			execute: async () => {
				await new Promise((r) => setTimeout(r, 5_000));
				return "late";
			},
		});
		const start = Date.now();
		const raw = await invoke({
			program: `function* main() { return yield tool("slow", {}); }`,
			budget: { timeout_seconds: 1, concurrency: 2 },
		});
		expect(Date.now() - start).toBeLessThan(4_000);
		expect(raw).toMatch(/Error:.*(deadline|timeout|timed out)/i);
	});

	it("caps nested yard depth", async () => {
		// A program that recurses into yard forever must be cut off by the
		// structural depth ceiling, not the wall clock.
		const program = `function* main(input) {
			return yield tool("yard", { program: input.self, input: { self: input.self } });
		}`;
		const raw = await invoke({
			program,
			input: { self: program },
			budget: { timeout_seconds: 30, concurrency: 2 },
		});
		// Depth failure surfaces as an Error: string (exit-code convention),
		// not a successful JSON payload.
		expect(raw).toMatch(/^Error:/);
		expect(raw).toMatch(/depth/i);
	});

	it("runs a nested yard call and copies the child result to the parent", async () => {
		const raw = await invoke({
			program: `function* main() {
				const child = yield tool("yard", {
					program: "function* main(input) { return input.a + 1; }",
					input: { a: 1 },
				});
				return child.result + 40;
			}`,
		});
		expect(JSON.parse(raw).result).toBe(42);
	});

	it("rejects invalid input (missing program)", async () => {
		const raw = await invoke({ input: { a: 1 } });
		expect(raw).toMatch(/^Error:/);
	});

	describe("fatal aux dispatch rejection (#316)", () => {
		const REASON =
			"client session unavailable for aux dispatch: parent thread p is attached to a client session, but no live session can serve this errand's client tools";
		let rejectingCalls: number;

		beforeEach(() => {
			rejectingCalls = 0;
			registry.set("rejecting", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "rejecting", description: "x", parameters: {} },
				},
				execute: async () => {
					rejectingCalls++;
					// The message text is deliberately unrelated: Yard must key on
					// the typed metadata, never on the content string.
					return {
						content: "Error: auxiliary agent 'impl' was not started",
						metadata: { aux_dispatch_rejected: true, aux_dispatch_reason: REASON },
					};
				},
			});
		});

		it("fails the run, skips the guest catch, and aborts in-flight siblings", async () => {
			let seenSignal: AbortSignal | undefined;
			ctx.executeClientTool = async (_name, _args, _timeout, signal) => {
				seenSignal = signal;
				await new Promise<void>((resolve) => {
					if (signal?.aborted) return resolve();
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return null;
			};
			registry.set("slow_client", {
				kind: "client",
				toolDefinition: {
					type: "function",
					function: { name: "slow_client", description: "x", parameters: {} },
				},
			});
			const started = Date.now();
			const raw = await invoke({
				program: `function* main() {
					const caught = [];
					for (let round = 0; round < 3; round++) {
						try {
							yield all([tool("slow_client", {}), tool("rejecting", {})], { errors: "settled" });
						} catch (e) {
							caught.push(e.message);
						}
					}
					return caught;
				}`,
				budget: { timeout_seconds: 20, concurrency: 2 },
			});
			expect(raw).toBe(`Error: ${REASON}`);
			expect(rejectingCalls).toBe(1);
			expect(seenSignal?.aborted).toBe(true);
			expect((seenSignal?.reason as Error).message).toBe(REASON);
			expect(Date.now() - started).toBeLessThan(10_000);
		});

		it("ends the parent run when a nested yard hits the rejection", async () => {
			const raw = await invoke({
				program: `function* main() {
					const caught = [];
					for (let round = 0; round < 3; round++) {
						try {
							yield tool("yard", { program: 'function* main() { try { return yield tool("rejecting", {}); } catch (e) { return "inner caught"; } }' });
						} catch (e) {
							caught.push(e.message);
						}
					}
					return caught;
				}`,
			});
			expect(raw).toBe(`Error: ${REASON}`);
			expect(rejectingCalls).toBe(1);
		});

		it("keeps a failed errand and an ordinary Error: tool result catchable (#973)", async () => {
			registry.set("failing", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "failing", description: "x", parameters: {} },
				},
				execute: async () => ({
					content: "Error: auxiliary agent 'impl' completed with error: tests failed",
					metadata: { aux_thread: "t" },
				}),
			});
			registry.set("erroring", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "erroring", description: "x", parameters: {} },
				},
				execute: async () => "Error: file not found",
			});
			const raw = await invoke({
				program: `function* main() {
					const caught = [];
					for (const name of ["failing", "erroring"]) {
						try { yield tool(name, {}); return "unreachable"; }
						catch (e) { caught.push(e.message); }
					}
					return caught;
				}`,
			});
			// An aux_thread-bearing effect makes the root result carry
			// metadata.aux_threads (#418); the LLM-visible content is unchanged.
			const content = typeof raw === "string" ? raw : (raw as { content: string }).content;
			expect(JSON.parse(content).result).toEqual([
				"Error: auxiliary agent 'impl' completed with error: tests failed",
				"Error: file not found",
			]);
		});
	});

	describe("fatal aux loop abort", () => {
		const REASON = "auxiliary agent loop was aborted";
		let abortingCalls: number;

		beforeEach(() => {
			abortingCalls = 0;
			registry.set("aborting", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "aborting", description: "x", parameters: {} },
				},
				execute: async () => {
					abortingCalls++;
					return {
						content: "Error: auxiliary agent 'impl' was aborted",
						metadata: { aux_thread: "t", aux_loop_aborted: true, aux_dispatch_reason: REASON },
					};
				},
			});
		});

		it("fails the run, skips guest catch and settled waves, and aborts in-flight siblings", async () => {
			let seenSignal: AbortSignal | undefined;
			ctx.executeClientTool = async (_name, _args, _timeout, signal) => {
				seenSignal = signal;
				await new Promise<void>((resolve) => {
					if (signal?.aborted) return resolve();
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return null;
			};
			registry.set("slow_client", {
				kind: "client",
				toolDefinition: {
					type: "function",
					function: { name: "slow_client", description: "x", parameters: {} },
				},
			});
			const started = Date.now();
			const raw = await invoke({
				program: `function* main() {
					const caught = [];
					for (let round = 0; round < 3; round++) {
						try {
							yield all([tool("slow_client", {}), tool("aborting", {}), tool("aborting", {})], { concurrency: 2, errors: "settled" });
						} catch (e) {
							caught.push(e.message);
						}
					}
					return caught;
				}`,
				budget: { timeout_seconds: 20, concurrency: 2 },
			});
			expect(raw).toBe(`Error: ${REASON}`);
			expect(abortingCalls).toBe(1);
			expect(seenSignal?.aborted).toBe(true);
			expect((seenSignal?.reason as Error).message).toBe(REASON);
			expect(Date.now() - started).toBeLessThan(10_000);
		});

		it("propagates out of a nested yard with the abort marker", async () => {
			const raw = await invoke({
				program: `function* main() {
					const caught = [];
					for (let round = 0; round < 3; round++) {
						try {
							yield tool("yard", { program: 'function* main() { try { return yield tool("aborting", {}); } catch (e) { return "inner caught"; } }' });
						} catch (e) {
							caught.push(e.message);
						}
					}
					return caught;
				}`,
			});
			expect(raw).toBe(`Error: ${REASON}`);
			expect(abortingCalls).toBe(1);
		});

		it("stamps the abort key, not the rejection key, on a nested run's result", async () => {
			let nestedRaw: { content: string; metadata: Record<string, unknown> } | undefined;
			registry.set("yard_probe", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "yard_probe", description: "x", parameters: {} },
				},
				// Runs inside the outer run's async scope, so the wrapped yard call
				// is a nested run (depth 1) and returns its typed fatal result.
				execute: async (args) => {
					nestedRaw = (await registry.get("yard")?.execute?.(args)) as typeof nestedRaw;
					return nestedRaw as unknown as string;
				},
			});
			const raw = await invoke({
				program: `function* main() {
					return yield tool("yard_probe", { program: 'function* main() { return yield tool("aborting", {}); }' });
				}`,
				budget: { timeout_seconds: 20, concurrency: 2 },
			});
			expect(raw).toBe(`Error: ${REASON}`);
			expect(nestedRaw?.metadata.aux_loop_aborted).toBe(true);
			expect(nestedRaw?.metadata.aux_dispatch_rejected).toBeUndefined();
			expect(nestedRaw?.metadata.aux_dispatch_reason).toBe(REASON);
		});
	});

	describe("deadline ownership (executor vs yard budget)", () => {
		const MINUTE = 60_000;

		beforeEach(() => {
			jest.useFakeTimers();
		});
		afterEach(() => {
			jest.useRealTimers();
		});

		function registerClockTool(name: string, advanceMs: number): void {
			registry.set(name, {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name, description: "x", parameters: {} },
				},
				execute: async () => {
					jest.advanceTimersByTime(advanceMs);
					return `${name} done`;
				},
			});
		}

		/** One interactive turn on a ThreadExecutor with no executor deadline. */
		async function runInteractiveTurn(
			body: (signal: AbortSignal) => Promise<string>,
		): Promise<{ content: string; signal: AbortSignal }> {
			const executor = new ThreadExecutor(db, ctx.logger);
			let content = "";
			let seen: AbortSignal | undefined;
			await executor.execute("interactive-thread", async (_shouldYield, signal) => {
				seen = signal;
				content = await body(signal);
				return {};
			});
			if (!seen) throw new Error("runFn never ran");
			return { content, signal: seen };
		}

		it("keeps an interactive turn with a nested 8h Yard alive past 30 minutes", async () => {
			registerClockTool("long_work", 40 * MINUTE);
			const startedAt = Date.now();
			const { content, signal } = await runInteractiveTurn(async () => {
				jest.advanceTimersByTime(2 * MINUTE); // inference before the yard call
				return invoke({
					program: `function* main() {
						const inner = yield tool("yard", { program: 'function* main() { return yield tool("long_work", {}); }' });
						const second = yield tool("long_work", {});
						return [inner, second];
					}`,
					budget: { timeout_seconds: 8 * 60 * 60, concurrency: 2 },
				});
			});
			expect(Date.now() - startedAt).toBeGreaterThan(80 * MINUTE);
			expect(signal.aborted).toBe(false);
			expect(content).not.toMatch(/^Error:/);
			const [inner, second] = JSON.parse(content).result;
			expect(inner.result).toBe("long_work done");
			expect(second).toBe("long_work done");
		});

		it("does not let time spent before entering Yard shorten its budget", async () => {
			registerClockTool("work", 9 * MINUTE);
			const { content, signal } = await runInteractiveTurn(async () => {
				// 25 minutes of prior inference; the Yard then uses 18 of its 10+10.
				jest.advanceTimersByTime(25 * MINUTE);
				return invoke({
					program: `function* main() {
						yield tool("work", {});
						return yield tool("work", {});
					}`,
					budget: { timeout_seconds: 20 * 60, concurrency: 1 },
				});
			});
			expect(signal.aborted).toBe(false);
			expect(JSON.parse(content).result).toBe("work done");
		});

		it("cancels the tree at the Yard deadline and names that deadline", async () => {
			registerClockTool("overrun", 61_000);
			let seenSignal: AbortSignal | undefined;
			ctx.executeClientTool = async (_name, _args, _timeout, signal) => {
				seenSignal = signal;
				await new Promise<void>((resolve) => {
					if (signal?.aborted) return resolve();
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return null;
			};
			registry.set("pending_client", {
				kind: "client",
				toolDefinition: {
					type: "function",
					function: { name: "pending_client", description: "x", parameters: {} },
				},
			});
			const { content, signal } = await runInteractiveTurn(() =>
				invoke({
					program: `function* main() {
						return yield all([tool("pending_client", {}), tool("overrun", {})]);
					}`,
					budget: { timeout_seconds: 60, concurrency: 2 },
				}),
			);
			expect(signal.aborted).toBe(false);
			expect(content).toMatch(/^Error:/);
			expect(content).toContain("yard root deadline (timeout_seconds: 60) exceeded");
			expect(seenSignal?.aborted).toBe(true);
			expect((seenSignal?.reason as Error).message).toBe(
				"yard root deadline (timeout_seconds: 60) exceeded",
			);
		});

		it("reports an opted-in executor deadline as the Yard failure cause", async () => {
			// Mirrors agent-factory: an aux whose parent signal aborts returns the
			// typed abort marker with the signal's reason.
			let parentSignal: AbortSignal | undefined;
			registry.set("aux_like", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "aux_like", description: "x", parameters: {} },
				},
				execute: async () => {
					jest.advanceTimersByTime(31 * MINUTE);
					const reason = (parentSignal?.reason as Error | undefined)?.message;
					return {
						content: "Error: auxiliary agent 'impl' was aborted",
						metadata: {
							aux_thread: "t",
							aux_loop_aborted: true,
							aux_dispatch_reason: `auxiliary agent loop was aborted: ${reason}`,
						},
					};
				},
			});
			const executor = new ThreadExecutor(db, ctx.logger);
			let content = "";
			await executor.execute(
				"capped-thread",
				async (_shouldYield, signal) => {
					parentSignal = signal;
					content = await invoke({
						program: `function* main() { return yield tool("aux_like", {}); }`,
						budget: { timeout_seconds: 8 * 60 * 60, concurrency: 1 },
					});
					return {};
				},
				undefined,
				() => false,
				{ runTimeoutMs: 30 * MINUTE },
			);
			expect(parentSignal?.reason).toBeInstanceOf(ExecutorTimeoutError);
			expect(content).toBe(
				"Error: auxiliary agent loop was aborted: thread executor run deadline of 1800000ms exceeded for thread capped-thread",
			);
		});
	});

	it("surfaces guest failures as an Error: result (exit-code convention)", async () => {
		const raw = await invoke({ program: "function* main() { throw new Error('boom'); }" });
		expect(raw).toMatch(/^Error:/);
		expect(raw).toContain("boom");
	});

	describe("remote MCP bms_bash and infer() accounting (#1126)", () => {
		function insertRelayResponse(refId: string, kind: string, payload: unknown): void {
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO durable_work
				(id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, ref_id, source_site)
				VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
			).run(
				`resp-${refId}`,
				"test-site",
				kind,
				JSON.stringify(payload),
				`response:${refId}`,
				now,
				refId,
				"remote-site",
			);
		}

		function wireRemoteMcp(respond: (refId: string) => void): void {
			ctx.eventBus = new TypedEventEmitter();
			ctx.executeSandboxTool = async () => {
				const refId = `req-${Math.random().toString(36).slice(2)}`;
				respond(refId);
				return {
					outboxEntryId: refId,
					targetSiteId: "remote-site",
					targetHostName: "remote",
					toolName: "github",
					eligibleHosts: [
						{ site_id: "remote-site", host_name: "remote", models: [], mcp_tools: ["github"] },
					],
					currentHostIndex: 0,
					annotations: {},
					stdout: "",
					stderr: "",
					exitCode: 0,
				} as unknown as { stdout: string; stderr: string; exitCode: number };
			};
			registry.set("bms_bash", {
				kind: "sandbox",
				toolDefinition: {
					type: "function",
					function: { name: "bms_bash", description: "x", parameters: {} },
				},
			});
		}

		it("awaits a relayed remote MCP result and returns its real output", async () => {
			wireRemoteMcp((refId) =>
				insertRelayResponse(refId, "result", {
					stdout: '{"issues":[1,2,3]}',
					stderr: "",
					exit_code: 0,
					execution_ms: 5,
				}),
			);
			const raw = await invoke({
				program: `function* main() {
					const out = yield tool("bms_bash", { command: "github list_issues" });
					return out;
				}`,
			});
			const result = JSON.parse(raw).result;
			expect(result).not.toBe("Command completed successfully");
			expect(result).toEqual({ issues: [1, 2, 3] });
		});

		it("throws a relayed remote MCP error into the guest", async () => {
			wireRemoteMcp((refId) =>
				insertRelayResponse(refId, "error", { error: "server exploded", retriable: false }),
			);
			const raw = await invoke({
				program: `function* main() {
					try { yield tool("bms_bash", { command: "github list_issues" }); return "unreachable"; }
					catch (e) { return "caught: " + e.message; }
				}`,
			});
			expect(JSON.parse(raw).result).toBe("caught: Remote error: server exploded");
		});

		it("throws a nonzero remote exit code into the guest", async () => {
			wireRemoteMcp((refId) =>
				insertRelayResponse(refId, "result", {
					stdout: "",
					stderr: "unknown subcommand",
					exit_code: 2,
					execution_ms: 1,
				}),
			);
			const raw = await invoke({
				program: `function* main() {
					try { yield tool("bms_bash", { command: "github nope" }); return "unreachable"; }
					catch (e) { return "caught: " + e.message; }
				}`,
			});
			expect(JSON.parse(raw).result).toBe("caught: unknown subcommand");
		});

		function turnRows() {
			return db
				.query(
					"SELECT thread_id, task_id, model_id, tokens_in, tokens_out, cost_usd, cost_breakdown, route_id, status, host_origin FROM turns ORDER BY created_at",
				)
				.all() as Array<Record<string, unknown>>;
		}

		function pricedBackend(reply: string, declined?: boolean): LLMBackend {
			return {
				...textBackend(reply),
				async *chat(): AsyncIterable<StreamChunk> {
					yield { type: "text", content: reply };
					yield {
						type: "done",
						usage: {
							input_tokens: 100,
							output_tokens: 20,
							cache_write_tokens: 7,
							cache_read_tokens: 3,
							estimated: false,
						},
						cost_usd: 0.25,
						cost_breakdown: { input: 0.1, output: 0.1, cacheRead: 0.02, cacheWrite: 0.03 },
						...(declined && {
							finish_reason: "content-filter" as const,
							declined: {
								kind: "model-declined" as const,
								vendor: "anthropic" as const,
								category: "cyber",
								raw_reason: "refusal",
								substitutable: true,
							},
						}),
					};
				},
			};
		}

		it("records a turns row per infer() call with tokens and cost visible to spend queries", async () => {
			applyMetricsSchema(db);
			ctx.threadId = "yard-thread";
			ctx.taskId = "yard-task";
			ctx.modelRouter = makeRouter({ "test-model": pricedBackend("classified") }, "test-model");
			const raw = await invoke({
				program: `function* main() {
					const a = yield infer("test-model", { prompt: "one" });
					const b = yield infer("test-model", { prompt: "two" });
					return [a, b];
				}`,
			});
			expect(JSON.parse(raw).result).toEqual(["classified", "classified"]);
			const rows = turnRows();
			expect(rows).toHaveLength(2);
			for (const row of rows) {
				expect(row).toMatchObject({
					thread_id: "yard-thread",
					task_id: "yard-task",
					model_id: "test-model",
					tokens_in: 100,
					tokens_out: 20,
					cost_usd: 0.25,
					status: "ok",
					host_origin: "test-site",
				});
				expect(JSON.parse(row.cost_breakdown as string)).toMatchObject({
					input: 0.1,
					output: 0.1,
				});
			}
			const cache = db.query("SELECT tokens_cache_write, tokens_cache_read FROM turns").get();
			expect(cache).toEqual({ tokens_cache_write: 7, tokens_cache_read: 3 });
			// The scheduler's daily-budget query sums turns.cost_usd.
			const spend = db
				.query("SELECT SUM(cost_usd) as total FROM turns WHERE created_at >= ? AND created_at < ?")
				.get("2000-01-01", "9999-01-01") as { total: number };
			expect(spend.total).toBeCloseTo(0.5);
			// The outbox carried each turn so the spend replicates.
			const logged = db
				.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'turns'")
				.get() as { n: number };
			expect(logged.n).toBe(2);
		});

		it("records every schema-repair attempt as its own turn", async () => {
			applyMetricsSchema(db);
			ctx.modelRouter = makeRouter({ "test-model": pricedBackend("not json") }, "test-model");
			await invoke({
				program: `function* main() {
					try { yield infer("test-model", { prompt: "p", schema: { type: "object" } }); }
					catch (e) { return e.message; }
				}`,
			});
			expect(turnRows()).toHaveLength(2);
		});

		it("records a failed infer() stream as an error turn", async () => {
			applyMetricsSchema(db);
			ctx.modelRouter = makeRouter(
				{
					"test-model": {
						...textBackend("unused"),
						// biome-ignore lint/correctness/useYield: fails before the first yield
						async *chat(): AsyncIterable<StreamChunk> {
							throw new LLMError("upstream 500", "openai-compatible", 500);
						},
					},
				},
				"test-model",
			);
			await invoke({
				program: `function* main() { return yield infer("test-model", { prompt: "p" }); }`,
			});
			expect(turnRows()).toEqual([
				expect.objectContaining({ tokens_in: 0, tokens_out: 0, cost_usd: null, status: "error" }),
			]);
		});

		it("rejects a declined plain infer() with a catchable refusal, not empty success", async () => {
			applyMetricsSchema(db);
			ctx.modelRouter = makeRouter({ "test-model": pricedBackend("", true) }, "test-model");
			const raw = await invoke({
				program: `function* main() {
					try { const t = yield infer("test-model", { prompt: "p" }); return "got: " + t; }
					catch (e) { return "caught: " + e.message; }
				}`,
			});
			expect(JSON.parse(raw).result).toMatch(/^caught: model "test-model" declined.*cyber/);
			// The refused call was still billed.
			expect(turnRows()).toEqual([expect.objectContaining({ cost_usd: 0.25, status: "ok" })]);
		});

		it("rejects a declined schema infer() without a schema retry", async () => {
			applyMetricsSchema(db);
			let calls = 0;
			const declining = pricedBackend('{"label":"x"}', true);
			ctx.modelRouter = makeRouter(
				{
					"test-model": {
						...declining,
						chat(params: ChatParams) {
							calls++;
							return declining.chat(params);
						},
					},
				},
				"test-model",
			);
			const raw = await invoke({
				program: `function* main() {
					try {
						yield infer("test-model", { prompt: "p", schema: { type: "object" }, schema_retries: 2 });
						return "unreachable";
					} catch (e) { return "caught: " + e.message; }
				}`,
			});
			const result = JSON.parse(raw).result as string;
			expect(result).toMatch(/^caught: model "test-model" declined/);
			expect(result).not.toMatch(/schema/);
			expect(calls).toBe(1);
		});
	});
});

describe("yard tool description examples — conformance", () => {
	// The design plan requires every documented example to run against the
	// real evaluator so the description can't drift from the runtime.
	it("executes the documented tool + parallel-inference example shape", async () => {
		const { runYardProgram } = await import("../../yard/driver.js");
		const out = await runYardProgram({
			program: `function* main(input) {
				const hits = yield tool("bms_search", { pattern: input.pattern, path: input.path });
				const findings = yield all(
					hits.map(hit => infer(input.model, { prompt: "Classify this match.", input: hit, schema: input.schema })),
					{ concurrency: 8 },
				);
				return findings.filter(x => x.confidence >= 0.75);
			}`,
			input: {
				pattern: "p",
				path: "/x",
				model: "m",
				schema: { type: "object" },
			},
			host: {
				dispatchTool: async () => [{ id: 1 }, { id: 2 }],
				dispatchInference: async (_model, request) => ({
					confidence: (request.input as { id: number }).id === 1 ? 0.9 : 0.1,
				}),
				dispatchDecision: async () => "unused",
			},
		});
		expect(out.result).toEqual([{ confidence: 0.9 }]);
	});

	it("executes the documented aux + write example shape", async () => {
		const { runYardProgram } = await import("../../yard/driver.js");
		const calls: Array<{ name: string; args: unknown }> = [];
		const out = await runYardProgram({
			program: `function* main(input) {
				const review = yield aux("skeptic", input.instructions, { model: input.model });
				yield tool("bms_write", { path: input.output_path, content: review });
				return { path: input.output_path, review };
			}`,
			input: { instructions: "review", model: "m", output_path: "/tmp/r.md" },
			host: {
				dispatchTool: async (name, args) => {
					calls.push({ name, args });
					return name === "aux" ? "looks fine" : "ok";
				},
				dispatchInference: async () => "unused",
				dispatchDecision: async () => "unused",
			},
		});
		expect(out.result).toEqual({ path: "/tmp/r.md", review: "looks fine" });
		expect(calls.map((c) => c.name)).toEqual(["aux", "bms_write"]);
	});
});
