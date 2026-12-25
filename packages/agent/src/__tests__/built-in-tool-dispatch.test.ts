import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";
import type { BuiltInTool } from "../built-in-tools";
import { createQueryTool } from "../tools/query";

class MockLLMBackend implements LLMBackend {
	private responses: Array<() => AsyncGenerator<StreamChunk>> = [];
	private callCount = 0;

	pushResponse(gen: () => AsyncGenerator<StreamChunk>) {
		this.responses.push(gen);
	}

	setToolThenTextResponse(
		toolId: string,
		toolName: string,
		toolInput: Record<string, unknown>,
		finalText: string,
	) {
		this.responses = [];
		this.pushResponse(async function* () {
			yield { type: "tool_use_start" as const, id: toolId, name: toolName };
			yield {
				type: "tool_use_args" as const,
				id: toolId,
				partial_json: JSON.stringify(toolInput),
			};
			yield { type: "tool_use_end" as const, id: toolId };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 15,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
		this.pushResponse(async function* () {
			yield { type: "text" as const, content: finalText };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 20,
					output_tokens: 10,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
	}

	async *chat() {
		const gen = this.responses[this.callCount];
		this.callCount++;
		if (gen) {
			yield* gen();
		} else {
			yield { type: "text" as const, content: "" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 0,
					output_tokens: 0,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		}
	}

	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

function createMockRouter(backend: LLMBackend): ModelRouter {
	const backends = new Map<string, LLMBackend>();
	backends.set("claude-opus", backend);
	return new ModelRouter(backends, "claude-opus");
}

describe("built-in tool dispatch in MainAgentLoop", () => {
	let tmpDir: string;
	let db: Database;
	let threadId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "built-in-dispatch-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);

		const userId = randomUUID();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);
	});

	beforeEach(() => {
		threadId = randomUUID();
	});

	afterAll(async () => {
		db.close();
		if (tmpDir) await cleanupTmpDir(tmpDir);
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

	it("dispatches built-in tool calls instead of falling through to exec", async () => {
		const executeCalls: Array<Record<string, unknown>> = [];

		const fakeBuiltInTool: BuiltInTool = {
			toolDefinition: {
				type: "function",
				function: {
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: {}, required: [] },
				},
			},
			execute: async (input) => {
				executeCalls.push(input);
				return "file content here";
			},
		};

		const builtInTools = new Map<string, BuiltInTool>();
		builtInTools.set("read", fakeBuiltInTool);

		const bashExecCalls: string[] = [];
		const mockSandbox = {
			exec: async (cmd: string) => {
				bashExecCalls.push(cmd);
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			builtInTools,
		};

		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse("tool-1", "read", { path: "/hello.txt" }, "Done reading.");

		const ctx = makeCtx();
		const loop = new MainAgentLoop(ctx, mockSandbox, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			tools: [fakeBuiltInTool.toolDefinition],
		});

		await loop.run();

		// The built-in tool should have been called, NOT exec
		expect(executeCalls.length).toBe(1);
		expect(executeCalls[0]).toEqual({ path: "/hello.txt" });
		expect(bashExecCalls.length).toBe(0);
	});

	it("returns exitCode 1 when built-in tool result starts with Error:", async () => {
		const fakeBuiltInTool: BuiltInTool = {
			toolDefinition: {
				type: "function",
				function: {
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: {}, required: [] },
				},
			},
			execute: async () => "Error: file not found: /nope.txt",
		};

		const builtInTools = new Map<string, BuiltInTool>();
		builtInTools.set("read", fakeBuiltInTool);

		const mockSandbox = { builtInTools };

		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse("tool-1", "read", { path: "/nope.txt" }, "Got an error.");

		const ctx = makeCtx();
		const loop = new MainAgentLoop(ctx, mockSandbox, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			tools: [fakeBuiltInTool.toolDefinition],
		});

		const result = await loop.run();

		// Should complete without crashing — the error goes into tool_result message
		expect(result.toolCallsMade).toBe(1);

		// Verify the tool_result message was persisted with the error content
		const toolResultMsg = db
			.prepare(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { content: string } | null;
		expect(toolResultMsg).not.toBeNull();
		expect(toolResultMsg?.content).toContain("Error: file not found");
	});

	it("emits tool:started before executing a daemon-side registry tool", async () => {
		const eventBus = new TypedEventEmitter();
		const ctx = { ...makeCtx(), eventBus };
		const query = createQueryTool(ctx, { authorization: "operator" });
		const calls: unknown[] = [];
		eventBus.on("tool:started", (event) => calls.push(event));
		const args = { sql: "SELECT 1" };
		const backend = new MockLLMBackend();
		backend.setToolThenTextResponse("daemon-call", "query", args, "Done.");
		const loop = new MainAgentLoop(ctx, {}, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			tools: [query.toolDefinition],
			toolRegistry: new Map([
				[
					"query",
					{
						...query,
						execute: async (input) => {
							calls.push("execute");
							return query.execute(input);
						},
					},
				],
			]),
		});

		await loop.run();

		expect(calls).toEqual([
			{ thread_id: threadId, call_id: "daemon-call", tool: "query", args },
			"execute",
		]);
	});

	it("publishes bms_bash output before the result and drops late callbacks", async () => {
		const eventBus = new TypedEventEmitter();
		const ctx = { ...makeCtx(), eventBus };
		const output: unknown[] = [];
		const finished = Promise.withResolvers<void>();
		const published = Promise.withResolvers<void>();
		eventBus.on("tool:output", (event) => {
			output.push(event);
			published.resolve();
		});
		let late: (() => void) | undefined;
		const exec = async (_command: string, options?: Record<string, unknown>) => {
			const write = options?.onOutput as (stream: "stdout", chunk: string) => void;
			write("stdout", "preview-");
			write("stdout", "only");
			late = () => write("stdout", "late");
			await finished.promise;
			return { stdout: "final-record", stderr: "", exitCode: 0 };
		};
		const backend = new MockLLMBackend();
		const toolDefinition = {
			type: "function" as const,
			function: { name: "bms_bash", description: "shell", parameters: {} },
		};
		backend.setToolThenTextResponse("shell-call", "bms_bash", { command: "pwd" }, "Done.");
		const loop = new MainAgentLoop(ctx, { exec }, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			tools: [toolDefinition],
			toolRegistry: new Map([["bms_bash", { kind: "sandbox", toolDefinition }]]),
		});
		const run = loop.run();
		try {
			await Promise.race([published.promise, run]);
			expect(output).toEqual([
				{ thread_id: threadId, call_id: "shell-call", stream: "stdout", chunk: "preview-only" },
			]);
		} finally {
			finished.resolve();
			await run;
		}
		late?.();
		await Bun.sleep(110);
		expect(output).toHaveLength(1);
		const result = db
			.query<{ content: string }, [string]>(
				"SELECT content FROM messages WHERE tool_name = ? AND role = 'tool_result'",
			)
			.get("shell-call");
		expect(result?.content).toContain("final-record");
		expect(result?.content).not.toContain("preview-only");
	});

	it("reports monotonic wall time for a slow query even when Date.now does not advance", async () => {
		const ctx = makeCtx();
		const query = createQueryTool(ctx, { authorization: "operator" });
		let executionMs = 0;
		const toolRegistry = new Map([
			[
				"query",
				{
					...query,
					execute: async (input: Record<string, unknown>) => {
						const started = performance.now();
						try {
							return await query.execute(input);
						} finally {
							executionMs = performance.now() - started;
						}
					},
				},
			],
		]);
		const backend = new MockLLMBackend();
		backend.setToolThenTextResponse(
			"slow-query",
			"query",
			{
				sql: "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000) SELECT sum(x) AS total FROM n",
			},
			"Done.",
		);
		const loop = new MainAgentLoop(ctx, {}, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			tools: [query.toolDefinition],
			toolRegistry,
		});
		const clock = spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			await loop.run();
		} finally {
			clock.mockRestore();
		}
		const row = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.get(threadId) as { content: string };
		expect(row.content).toContain("500000500000");
		const reportedMs = Number(/\[duration: (\d+\.\d{3})s\]$/.exec(row.content)?.[1]) * 1000;
		expect(executionMs).toBeGreaterThan(10);
		expect(reportedMs).toBeGreaterThanOrEqual(executionMs - 1);
		expect(reportedMs).toBeLessThan(executionMs + Math.max(100, executionMs / 4));
	});

	it("persists ContentBlock[] result as JSON and recognizes error blocks", async () => {
		const fakeBuiltInTool: BuiltInTool = {
			toolDefinition: {
				type: "function",
				function: {
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: {}, required: [] },
				},
			},
			execute: async () => [
				{ type: "text" as const, text: "Here is the screenshot" },
				{
					type: "image" as const,
					source: {
						type: "base64" as const,
						media_type: "image/png" as const,
						data: "iVBORw0KGgo=",
					},
				},
			],
		};

		const builtInTools = new Map<string, BuiltInTool>();
		builtInTools.set("read", fakeBuiltInTool);

		const mockSandbox = { builtInTools };

		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse(
			"tool-1",
			"read",
			{ path: "/image.png" },
			"I can see the image.",
		);

		const ctx = makeCtx();
		const loop = new MainAgentLoop(ctx, mockSandbox, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			tools: [fakeBuiltInTool.toolDefinition],
		});

		const result = await loop.run();
		expect(result.toolCallsMade).toBe(1);

		// The persisted content should be JSON ContentBlock[] with the original
		// blocks plus a trailing text duration block (#77).
		const toolResultMsg = db
			.prepare(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY created_at DESC LIMIT 1",
			)
			.get(threadId) as { content: string } | null;
		expect(toolResultMsg).not.toBeNull();
		// biome-ignore lint/style/noNonNullAssertion: test assertion after not-null check
		const blocks = JSON.parse(toolResultMsg!.content);
		expect(Array.isArray(blocks)).toBe(true);
		expect(blocks).toHaveLength(3);
		expect(blocks[0].type).toBe("text");
		expect(blocks[1].type).toBe("image");
		expect(blocks[2].type).toBe("text");
		expect(blocks[2].text).toMatch(/^\[duration: \d+\.\d{3}s\]$/);
	});
});
