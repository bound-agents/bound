/** bms_bash forwards the runtime deadline and caller cancellation separately. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import type { RegisteredTool } from "../types";

const BASH_REGISTRY: Map<string, RegisteredTool> = new Map([
	[
		"bms_bash",
		{
			kind: "sandbox",
			toolDefinition: {
				type: "function",
				function: {
					name: "bms_bash",
					description: "Execute a command in the sandboxed shell.",
					parameters: {
						type: "object",
						properties: { command: { type: "string" }, timeout: { type: "number" } },
						required: ["command"],
					},
				},
			},
		} as RegisteredTool,
	],
]);

// Scripted LLM: one bms_bash tool call carrying {command, timeout}, then final text.
class ScriptedLLMBackend implements LLMBackend {
	private responses: Array<() => AsyncGenerator<StreamChunk>> = [];
	private idx = 0;

	toolThenText(toolId: string, input: Record<string, unknown>, finalText: string) {
		this.responses = [];
		this.responses.push(async function* () {
			yield { type: "tool_use_start" as const, id: toolId, name: "bms_bash" };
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

function makeCtx(db: Database): AppContext {
	return {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		hostName: "test-host",
		siteId: "test-site-id",
	} as unknown as AppContext;
}

function makeSandbox() {
	return { exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }) };
}

describe("bms_bash timeout dispatch", () => {
	let db: Database;
	let threadId: string;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[randomUUID(), "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);
		threadId = randomUUID();
	});

	afterEach(() => {
		db.close();
	});

	function firstToolResult(): string {
		const row = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY created_at ASC LIMIT 1",
			)
			.get(threadId) as { content: string } | null;
		return row?.content ?? "";
	}

	it("forwards the command budget without starting a dispatch timer", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-1", { command: "echo after setup", timeout: 150 }, "done");
		const sandbox = {
			exec: async (_cmd: string, opts?: Record<string, unknown>) => {
				expect(opts?.timeout).toBe(150);
				await Bun.sleep(400);
				expect((opts?.signal as AbortSignal | undefined)?.aborted).not.toBe(true);
				return { stdout: "after setup", stderr: "", exitCode: 0 };
			},
		};

		const loop = new MainAgentLoop(makeCtx(db), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: BASH_REGISTRY,
		});
		await loop.run();

		const content = firstToolResult();
		expect(content).toContain("after setup");
	});

	it("passes a fast command straight through without timing out", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-2", { command: "echo hi", timeout: 20 }, "done");
		const sandbox = makeSandbox();

		const loop = new MainAgentLoop(makeCtx(db), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: BASH_REGISTRY,
		});
		await loop.run();

		const content = firstToolResult();
		expect(content).toContain("ok");
		expect(content).not.toContain("timed out");
	});

	it("forwards the caller signal and default command budget", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-3", { command: "echo hi" }, "done");
		const controller = new AbortController();
		let optsSeen: Record<string, unknown> | undefined;
		const sandbox = {
			exec: async (_cmd: string, opts?: Record<string, unknown>) => {
				optsSeen = opts;
				return { stdout: "ok", stderr: "", exitCode: 0 };
			},
		};

		const loop = new MainAgentLoop(makeCtx(db), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: BASH_REGISTRY,
			abortSignal: controller.signal,
		});
		await loop.run();

		expect(optsSeen).toMatchObject({ signal: controller.signal, timeout: 300_000 });
	});

	it("forwards the cwd arg into exec opts so the executor scopes the run dir", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-4", { command: "pwd", cwd: "/home/user/pkg" }, "done");
		let sawCwd: unknown;
		const sandbox = {
			exec: async (_cmd: string, opts?: { cwd?: string }) => {
				sawCwd = opts?.cwd;
				return { stdout: "ok", stderr: "", exitCode: 0 };
			},
		};

		const loop = new MainAgentLoop(makeCtx(db), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: BASH_REGISTRY,
		});
		await loop.run();

		expect(sawCwd).toBe("/home/user/pkg");
	});

	it("omits cwd from exec opts when no cwd arg is given", async () => {
		const backend = new ScriptedLLMBackend();
		backend.toolThenText("call-5", { command: "pwd" }, "done");
		let hadCwdKey = true;
		const sandbox = {
			exec: async (_cmd: string, opts?: Record<string, unknown>) => {
				hadCwdKey = !!opts && "cwd" in opts;
				return { stdout: "ok", stderr: "", exitCode: 0 };
			},
		};

		const loop = new MainAgentLoop(makeCtx(db), sandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
			toolRegistry: BASH_REGISTRY,
		});
		await loop.run();

		expect(hadCwdKey).toBe(false);
	});
});
