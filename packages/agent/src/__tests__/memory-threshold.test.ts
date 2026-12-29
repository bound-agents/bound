import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";

function createMockRouter(backend: LLMBackend): ModelRouter {
	const backends = new Map<string, LLMBackend>();
	backends.set("claude-opus", backend);
	return new ModelRouter(backends, "claude-opus");
}

describe("Memory Threshold Check (R-W2)", () => {
	let tmpDir: string;
	let db: Database;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "mem-threshold-test-"));
		const dbPath = join(tmpDir, "test.db");
		db = createDatabase(dbPath);
		applySchema(db);
		applyMetricsSchema(db);

		// Create a test user
		const userId = randomUUID();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
			},
			eventBus: {
				on: () => {},
				off: () => {},
				emit: () => {},
			},
			hostName: "test-host",
			siteId: "test-site-id",
		} as unknown as AppContext;
	}

	const usage = (input: number, output: number) => ({
		input_tokens: input,
		output_tokens: output,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	});

	/** Issues `toolRounds` distinct bash calls, then a final text answer. */
	class ToolRoundsBackend implements LLMBackend {
		calls = 0;
		constructor(private readonly toolRounds: number) {}
		async *chat(): AsyncGenerator<StreamChunk> {
			const call = this.calls++;
			if (call < this.toolRounds) {
				const id = `t${call}`;
				yield { type: "tool_use_start" as const, id, name: "bash" };
				yield {
					type: "tool_use_args" as const,
					id,
					partial_json: JSON.stringify({ command: `echo round-${call}` }),
				};
				yield { type: "tool_use_end" as const, id };
				yield { type: "done" as const, usage: usage(10, 15) };
			} else {
				yield { type: "text" as const, content: "Final answer." };
				yield { type: "done" as const, usage: usage(5, 3) };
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

	const MiB = 1024 * 1024;
	const threshold = 50 * MiB;

	function threadRows(threadId: string, role: string): string[] {
		return (
			db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = ? ORDER BY created_at")
				.all(threadId, role) as Array<{ content: string }>
		).map((r) => r.content);
	}

	it("warns the model once and keeps going while an over-limit workspace does not grow", async () => {
		const threadId = randomUUID();
		const backend = new ToolRoundsBackend(2);
		let execCount = 0;
		const mockSandbox = {
			exec: async () => {
				execCount++;
				return { stdout: "ok", stderr: "", exitCode: 0 };
			},
			checkMemoryThreshold: () => ({
				overThreshold: true,
				usageBytes: 60 * MiB,
				thresholdBytes: threshold,
			}),
		};

		const agentLoop = new MainAgentLoop(makeCtx(), mockSandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		expect(result.error).toBeUndefined();
		expect(execCount).toBe(2);
		expect(backend.calls).toBe(3);
		expect(threadRows(threadId, "assistant")).toContain("Final answer.");
		const notices = threadRows(threadId, "developer").filter((c) =>
			c.startsWith("[Workspace memory]"),
		);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("60 MiB");
		expect(notices[0]).toContain("50 MiB");
		expect(threadRows(threadId, "alert")).toHaveLength(0);
	});

	it("puts the warning in the next inference request of the same run", async () => {
		const threadId = randomUUID();
		const requests: string[][] = [];
		class RecordingBackend extends ToolRoundsBackend {
			override async *chat(params: { messages: Array<{ role: string; content: unknown }> }) {
				requests.push(
					params.messages
						.filter((m) => m.role === "developer" && typeof m.content === "string")
						.map((m) => m.content as string),
				);
				yield* super.chat();
			}
		}
		const mockSandbox = {
			exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
			checkMemoryThreshold: () => ({
				overThreshold: true,
				usageBytes: 60 * MiB,
				thresholdBytes: threshold,
			}),
		};
		const agentLoop = new MainAgentLoop(
			makeCtx(),
			mockSandbox,
			createMockRouter(new RecordingBackend(1) as unknown as LLMBackend),
			{ threadId, userId: "test-user" },
		);
		const result = await agentLoop.run();

		expect(result.error).toBeUndefined();
		expect(requests).toHaveLength(2);
		const second = requests[1] ?? [];
		expect(second.filter((c) => c.startsWith("[Workspace memory]"))).toHaveLength(1);
		// The inner-loop volatile-tail refresh replaced the tail, not the notice.
		expect(second.filter((c) => c.startsWith("<volatile-context"))).toHaveLength(1);
	});

	it("stops the loop when the workspace keeps growing after the warning", async () => {
		const threadId = randomUUID();
		const backend = new ToolRoundsBackend(5);
		let usageBytes = 55 * MiB;
		let execCount = 0;
		const mockSandbox = {
			exec: async () => {
				execCount++;
				usageBytes += MiB;
				return { stdout: "ok", stderr: "", exitCode: 0 };
			},
			checkMemoryThreshold: () => ({
				overThreshold: usageBytes > threshold,
				usageBytes,
				thresholdBytes: threshold,
			}),
		};

		const agentLoop = new MainAgentLoop(makeCtx(), mockSandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		// Round 1 warns, round 2 grows again and stops before a third inference.
		expect(execCount).toBe(2);
		expect(backend.calls).toBe(2);
		expect(result.error).toContain("workspace-memory");
		expect(
			threadRows(threadId, "developer").filter((c) => c.startsWith("[Workspace memory]")),
		).toHaveLength(1);
		const alerts = threadRows(threadId, "alert");
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toContain("[Agent loop guard] workspace-memory");
		expect(threadRows(threadId, "assistant")).not.toContain("Final answer.");
	});

	it("keeps going while the agent frees space, even if still over the limit", async () => {
		const threadId = randomUUID();
		const backend = new ToolRoundsBackend(3);
		let usageBytes = 80 * MiB;
		const mockSandbox = {
			exec: async () => {
				usageBytes -= 10 * MiB;
				return { stdout: "ok", stderr: "", exitCode: 0 };
			},
			checkMemoryThreshold: () => ({
				overThreshold: usageBytes > threshold,
				usageBytes,
				thresholdBytes: threshold,
			}),
		};

		const agentLoop = new MainAgentLoop(makeCtx(), mockSandbox, createMockRouter(backend), {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		expect(result.error).toBeUndefined();
		expect(backend.calls).toBe(4);
		expect(threadRows(threadId, "assistant")).toContain("Final answer.");
		expect(threadRows(threadId, "alert")).toHaveLength(0);
	});

	it("continues the loop when memory is under threshold", async () => {
		const threadId = randomUUID();

		class MockLLMBackend implements LLMBackend {
			private callIndex = 0;
			async *chat(): AsyncGenerator<StreamChunk> {
				if (this.callIndex === 0) {
					this.callIndex++;
					yield { type: "tool_use_start" as const, id: "t1", name: "bash" };
					yield {
						type: "tool_use_args" as const,
						id: "t1",
						partial_json: '{"command":"echo hi"}',
					};
					yield { type: "tool_use_end" as const, id: "t1" };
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
				} else {
					yield { type: "text" as const, content: "All done." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 20,
							output_tokens: 5,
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

		const mockSandbox = {
			exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
			checkMemoryThreshold: () => ({
				overThreshold: false,
				usageBytes: 10 * 1024 * 1024, // 10MB
				thresholdBytes: 50 * 1024 * 1024, // 50MB
			}),
		};

		const ctx = makeCtx();
		const agentLoop = new MainAgentLoop(ctx, mockSandbox, createMockRouter(new MockLLMBackend()), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// The loop continued through the second LLM call
		expect(result.toolCallsMade).toBe(1);
		expect(result.messagesCreated).toBeGreaterThan(1);
		expect(result.error).toBeUndefined();

		// Final assistant message should be persisted
		const msgs = db
			.query(
				"SELECT role, content FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
			)
			.all(threadId) as Array<{ role: string; content: string }>;
		expect(msgs.length).toBe(1);
		expect(msgs[0].content).toBe("All done.");
	});

	it("works fine when sandbox has no checkMemoryThreshold", async () => {
		const threadId = randomUUID();

		class MockLLMBackend implements LLMBackend {
			private callIndex = 0;
			async *chat(): AsyncGenerator<StreamChunk> {
				if (this.callIndex === 0) {
					this.callIndex++;
					yield { type: "tool_use_start" as const, id: "t1", name: "bash" };
					yield {
						type: "tool_use_args" as const,
						id: "t1",
						partial_json: '{"command":"echo test"}',
					};
					yield { type: "tool_use_end" as const, id: "t1" };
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
				} else {
					yield { type: "text" as const, content: "Completed." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 20,
							output_tokens: 5,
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

		// No checkMemoryThreshold on sandbox
		const mockSandbox = {
			exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
		};

		const ctx = makeCtx();
		const agentLoop = new MainAgentLoop(ctx, mockSandbox, createMockRouter(new MockLLMBackend()), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Should complete normally without crashing
		expect(result.toolCallsMade).toBe(1);
		expect(result.error).toBeUndefined();
	});
});
