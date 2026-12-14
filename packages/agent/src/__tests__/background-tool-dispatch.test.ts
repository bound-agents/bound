/**
 * #384 loop-level contract: a `background: true` bms_bash or client tool call
 * returns a placeholder without blocking the loop, and the dispatcher-owned
 * runner lands the real result on that placeholder afterwards.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	countBackgroundToolCallsByThread,
	createDatabase,
	insertRow,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MAX_TOOL_RESULT_BYTES, TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { BackgroundToolManager } from "../background-tools";
import type { RegisteredTool } from "../types";

const TOOL_PARAMS = {
	type: "object",
	properties: {
		command: { type: "string" },
		timeout: { type: "number" },
		background: { type: "boolean" },
	},
	required: ["command"],
};

const REGISTRY: Map<string, RegisteredTool> = new Map([
	[
		"bms_bash",
		{
			kind: "sandbox",
			toolDefinition: {
				type: "function",
				function: { name: "bms_bash", description: "sandbox bash", parameters: TOOL_PARAMS },
			},
		} as RegisteredTool,
	],
	[
		"boundless_bash",
		{
			kind: "client",
			toolDefinition: {
				type: "function",
				function: { name: "boundless_bash", description: "client bash", parameters: TOOL_PARAMS },
			},
		} as RegisteredTool,
	],
]);

// Scripted LLM: one bms_bash tool call carrying {command, timeout}, then final text.
class ScriptedLLMBackend implements LLMBackend {
	private responses: Array<() => AsyncGenerator<StreamChunk>> = [];
	private idx = 0;

	toolThenText(
		toolId: string,
		input: Record<string, unknown>,
		finalText: string,
		toolName = "bms_bash",
	) {
		this.responses = [];
		this.responses.push(async function* () {
			yield { type: "tool_use_start" as const, id: toolId, name: toolName };
			yield {
				type: "tool_use_args" as const,
				id: toolId,
				partial_json: JSON.stringify(input),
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
		this.responses.push(async function* () {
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
		const gen = this.responses[this.idx];
		this.idx++;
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

function makeCtx(db: Database, eventBus: TypedEventEmitter): AppContext {
	return {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus,
		hostName: "test-host",
		siteId: "test-site-id",
		optionalConfig: {},
	} as unknown as AppContext;
}

describe("background tool dispatch (#384)", () => {
	let db: Database;
	let threadId: string;
	let eventBus: TypedEventEmitter;
	let manager: BackgroundToolManager;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[randomUUID(), "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);
		threadId = randomUUID();
		eventBus = new TypedEventEmitter();
		manager = new BackgroundToolManager({
			db,
			siteId: "test-site-id",
			eventBus,
			placeholderPollMs: 5,
			placeholderWaitMs: 2_000,
		});
	});

	afterEach(() => {
		manager.shutdown();
		db.close();
	});

	function toolResult(callId: string): { content: string; exit_code: number | null } | null {
		return db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result' AND deleted = 0",
			)
			.get(threadId, callId) as { content: string; exit_code: number | null } | null;
	}

	it("bms_bash with background: true defers, keeps looping, and resolves the placeholder", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-bg", { command: "slow-build", background: true }, "moving on");
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const seen: Array<{ cmd: string; signal: boolean }> = [];
		const sandbox = {
			exec: async (cmd: string, opts?: { signal?: AbortSignal }) => {
				seen.push({ cmd, signal: opts?.signal instanceof AbortSignal });
				await gate;
				return { stdout: "built", stderr: "", exitCode: 0 };
			},
		};

		const loop = new MainAgentLoop(makeCtx(db, eventBus), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: REGISTRY,
			backgroundTools: manager,
		});
		// The loop finishes while the command is still running.
		await loop.run();
		const placeholder = toolResult("call-bg");
		expect(placeholder?.content).toContain("background execution bg-");
		expect(countBackgroundToolCallsByThread(db, threadId)).toBe(1);
		expect(manager.list(threadId)).toHaveLength(1);
		const finalText = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant'")
			.get(threadId) as { content: string } | null;
		expect(finalText?.content).toContain("moving on");

		release?.();
		await manager.whenIdle();
		expect(seen).toEqual([{ cmd: "slow-build", signal: true }]);
		const resolved = toolResult("call-bg");
		expect(resolved?.content).toContain("built");
		expect(resolved?.exit_code).toBe(0);
		expect(countBackgroundToolCallsByThread(db, threadId)).toBe(0);
	});

	it("thread cancellation aborts an in-flight background bms_bash", async () => {
		manager.attachThreadCancellation();
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-cancel", { command: "forever", background: true }, "ok");
		let aborted = false;
		const sandbox = {
			exec: (_cmd: string, opts?: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					opts?.signal?.addEventListener("abort", () => {
						aborted = true;
						reject(new Error("aborted"));
					});
				}),
		};
		const loop = new MainAgentLoop(makeCtx(db, eventBus), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: REGISTRY,
			backgroundTools: manager,
		});
		await loop.run();
		eventBus.emit("agent:cancel", { thread_id: threadId });
		await manager.whenIdle();
		expect(aborted).toBe(true);
		const row = toolResult("call-cancel");
		expect(row?.content).toContain("thread cancelled");
		expect(row?.exit_code).toBe(1);
	});

	it("refuses background: true when no background runner is wired", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-none", { command: "echo hi", background: true }, "done");
		let ran = false;
		const sandbox = {
			exec: async () => {
				ran = true;
				return { stdout: "hi", stderr: "", exitCode: 0 };
			},
		};
		const loop = new MainAgentLoop(makeCtx(db, eventBus), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: REGISTRY,
		});
		await loop.run();
		expect(ran).toBe(false);
		expect(toolResult("call-none")?.content).toContain("background execution is not available");
	});

	it("boundless_bash with background: true runs out of band and delivers a capped result", async () => {
		// Stand in for the WS layer: answer the dispatched client call by
		// persisting its tool_result row, as websocket.ts handleToolResult does.
		const dispatched: Array<{ toolName: string; arguments: unknown }> = [];
		eventBus.on("client_tool_call:created", (event) => {
			dispatched.push({ toolName: event.toolName, arguments: event.arguments });
			setTimeout(() => {
				const now = new Date().toISOString();
				insertRow(
					db,
					"messages",
					{
						id: randomUUID(),
						thread_id: threadId,
						role: "tool_result",
						content: JSON.stringify([
							{ type: "text", text: "y".repeat(MAX_TOOL_RESULT_BYTES * 2) },
						]),
						model_id: null,
						tool_name: event.callId,
						created_at: now,
						modified_at: now,
						host_origin: "test-site-id",
						deleted: 0,
						exit_code: 0,
						metadata: null,
					},
					"test-site-id",
				);
				eventBus.emit("message:created", { message: {} as never, thread_id: threadId });
			}, 20);
		});

		const backend = new ScriptedLLMBackend();
		// The thread's satellite on this host (#547); the call targets it by ref.
		const seededAt = new Date().toISOString();
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, deleted, modified_at) VALUES ('sat', 'conn-1', ?, 'test-site-id', 'bound@host', ?, 0, ?)",
			[threadId, seededAt, seededAt],
		);
		backend.toolThenText(
			"call-client",
			{ target: "bound@host", command: "bun test", background: true },
			"waiting",
			"boundless_bash",
		);
		const loop = new MainAgentLoop(makeCtx(db, eventBus), {}, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: REGISTRY,
			connectionId: "conn-1",
			backgroundTools: manager,
		});
		await loop.run();
		expect(toolResult("call-client")?.content).toContain("background execution bg-");

		await manager.whenIdle();
		expect(dispatched).toEqual([
			{ toolName: "boundless_bash", arguments: { target: "bound@host", command: "bun test" } },
		]);
		const row = toolResult("call-client");
		expect(row?.exit_code).toBe(0);
		expect(row?.content.startsWith("yyyy")).toBe(true);
		expect(Buffer.byteLength(row?.content ?? "", "utf8")).toBeLessThanOrEqual(
			MAX_TOOL_RESULT_BYTES,
		);
		expect(countBackgroundToolCallsByThread(db, threadId)).toBe(0);
	});

	it("a background bms_bash keeps the MCP dispatches its command made on the resolved row (#682)", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-mcp", { command: "github issue_read", background: true }, "ok");
		const sandbox = {
			exec: async () => ({
				stdout: "issue",
				stderr: "",
				exitCode: 0,
				mcpCalls: [{ server: "github", tool: "issue_read" }],
			}),
		};
		const loop = new MainAgentLoop(makeCtx(db, eventBus), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: REGISTRY,
			backgroundTools: manager,
		});
		await loop.run();
		await manager.whenIdle();
		const row = db
			.query(
				"SELECT metadata FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result' AND deleted = 0",
			)
			.get(threadId, "call-mcp") as { metadata: string } | null;
		expect(JSON.parse(row?.metadata ?? "{}").mcp_calls).toEqual([
			{ server: "github", tool: "issue_read" },
		]);
	});
});
