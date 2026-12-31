import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	insertRow,
	softDelete,
} from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMRefusalError, type ModelDeclinedOutcome, ModelRouter } from "@bound/llm";
import {
	ERROR_SIGNATURE_NUDGE_AT,
	MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS,
	MAX_CONSECUTIVE_ERROR_TOOL_CALLS,
	MAX_CONSECUTIVE_ROUTING_ERROR_TOOL_CALLS,
	MAX_CONSECUTIVE_TRUNCATED_TURNS,
} from "@bound/loop";
import type { EventMap } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { z } from "zod";
import { MainAgentLoop } from "../agent-loop";
import { assembleContext } from "../context-assembly";
import { stageInlineMedia, takeStagedInlineMedia } from "../inline-media-staging";
import { zodToToolParams } from "../tools/tool-schema";
import type { RegisteredTool } from "../types";
import { VALID_TRANSITIONS } from "../types";

// Mock LLM Backend that returns configurable responses
class MockLLMBackend implements LLMBackend {
	private responses: Array<() => AsyncGenerator<StreamChunk>> = [];
	private callCount = 0;

	/** Push a response generator that will be used on the next chat() call */
	pushResponse(gen: () => AsyncGenerator<StreamChunk>) {
		this.responses.push(gen);
	}

	/** Set a single text response (convenience) */
	setTextResponse(text: string) {
		this.responses = [];
		this.pushResponse(async function* () {
			yield { type: "text" as const, content: text };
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
		});
	}

	/** Set a single tool_use response followed by a text response (convenience) */
	setToolThenTextResponse(
		toolId: string,
		toolName: string,
		toolInput: Record<string, unknown>,
		finalText: string,
	) {
		this.responses = [];
		// First call: LLM requests a tool call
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
		// Second call: LLM produces final text after seeing tool result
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

	getCallCount() {
		return this.callCount;
	}

	async *chat() {
		const gen = this.responses[this.callCount];
		this.callCount++;
		if (gen) {
			yield* gen();
		} else {
			// Default: empty text response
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

// Mock sandbox with exec tracking
function createMockSandbox(
	handler?: (cmd: string) => { stdout: string; stderr: string; exitCode: number },
) {
	const calls: string[] = [];
	return {
		calls,
		exec: async (cmd: string) => {
			calls.push(cmd);
			if (handler) {
				return handler(cmd);
			}
			return { stdout: "mock output", stderr: "", exitCode: 0 };
		},
	};
}

function createMockRouter(backend: LLMBackend): ModelRouter {
	const backends = new Map<string, LLMBackend>();
	backends.set("claude-opus", backend);
	return new ModelRouter(backends, "claude-opus");
}

describe("MainAgentLoop", () => {
	let tmpDir: string;
	let dbPath: string;
	let db: Database;
	let threadId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "agent-test-"));
		dbPath = join(tmpDir, "test.db");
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

	beforeEach(() => {
		threadId = randomUUID();
	});

	describe("VALID_TRANSITIONS", () => {
		it("permits LLM_CALL → LLM_CALL for transient-retry re-entry", () => {
			// The agent loop re-enters at LLM_CALL (agent-loop.ts:1296) on a
			// transient 5xx retry `continue`, while the prior state is still
			// LLM_CALL. Without the self-loop the transition validator logs an
			// "Invalid state transition" warning on every retry attempt — three
			// times per exhausted server fault (observed live against
			// bedrock-mantle response.failed). The retry is legitimate; the
			// table must model it.
			expect(VALID_TRANSITIONS.LLM_CALL).toContain("LLM_CALL");
		});
	});

	afterAll(async () => {
		db.close();
		if (tmpDir) {
			await cleanupTmpDir(tmpDir);
		}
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

	// Backend that captures chat params for inspection
	class CaptureParamsBackend implements LLMBackend {
		capturedParams: ChatParams[] = [];

		async *chat(params: ChatParams) {
			this.capturedParams.push(params);
			yield { type: "text" as const, content: "Test response" };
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

	it("should return a valid result from running the agent loop with text response", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Hello, I understand.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(result).toHaveProperty("messagesCreated");
		expect(result).toHaveProperty("toolCallsMade");
		expect(result).toHaveProperty("filesChanged");
		expect(typeof result.messagesCreated).toBe("number");
		expect(typeof result.toolCallsMade).toBe("number");
		expect(typeof result.filesChanged).toBe("number");
		expect(result.error).toBeUndefined();
	});

	it("should persist assistant text message to database", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("The answer is 42.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(result.messagesCreated).toBe(1);
		expect(result.toolCallsMade).toBe(0);

		// Verify the message was persisted in the database
		const msgs = db
			.query("SELECT role, content FROM messages WHERE thread_id = ? ORDER BY created_at ASC")
			.all(threadId) as Array<{ role: string; content: string }>;

		expect(msgs.length).toBe(1);
		expect(msgs[0].role).toBe("assistant");
		expect(msgs[0].content).toBe("The answer is 42.");
	});

	it("does not persist refused partial output as an assistant row on a content-filter stop", async () => {
		// Bedrock has no `refusal` stopReason: a safety stop arrives as a clean
		// `done` carrying finish_reason "content-filter". Per R-RT16 the loop
		// treats it as a completed turn but must NOT persist the partial refused
		// text as an ordinary assistant `messages` row — on the next turn the
		// model would otherwise read that partial as a complete reply it wrote.
		// An operator-visible alert still surfaces so the refusal isn't mistaken
		// for a short answer, and the turn is NOT retried.
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "I can't help with that." };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 6,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				finish_reason: "content-filter" as const,
			};
		});

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		const msgs = db
			.query("SELECT role, content FROM messages WHERE thread_id = ? ORDER BY created_at ASC")
			.all(threadId) as Array<{ role: string; content: string }>;

		// No assistant row is written for the refused partial output (R-RT16)...
		const assistant = msgs.find((m) => m.role === "assistant");
		expect(assistant).toBeUndefined();

		// ...and an operator alert is emitted so the refusal surfaces.
		const alert = msgs.find((m) => m.role === "alert");
		expect(alert).toBeDefined();
		expect(alert?.content).toContain("content-filter");
	});

	it("does not emit a content-filter alert on a normal stop", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("All good.");

		const agentLoop = new MainAgentLoop(
			makeCtx(),
			createMockSandbox(),
			createMockRouter(mockBackend),
			{
				threadId,
				userId: "test-user",
			},
		);

		await agentLoop.run();

		const alerts = db
			.query("SELECT id FROM messages WHERE thread_id = ? AND role = 'alert'")
			.all(threadId) as Array<{ id: string }>;
		expect(alerts.length).toBe(0);
	});

	it("resolves the request fallback chain and sets fallback_policy/fallback_models on ChatParams (R-RT18)", async () => {
		// The loop host reads the logical model's model_routing_rules.fallback_policy
		// (custom) and ships the resolved policy + ordered candidate list on the
		// outgoing ChatParams, so a local driver's inline redemption (or a relay
		// carrier's copy-through) sees the chain. Without this the fields are always
		// undefined and no substitution ever runs.
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "claude-opus",
				route_order: null,
				fallback_policy: JSON.stringify({
					mode: "custom",
					models: ["claude-opus", "judge", "mixed", "backup-model"],
				}),
				modified_at: new Date().toISOString(),
			},
			"test-site-id",
		);

		const capture = new CaptureParamsBackend();
		const router = createMockRouter(capture);
		const caps = router.getEffectiveCapabilities("claude-opus")!;
		router.addDynamicBackend("judge", capture, { ...caps, modality: "decision" });
		router.addDynamicBackend("mixed", capture, caps);
		router.addDynamicBackend(
			"mixed-judge",
			capture,
			{ ...caps, modality: "decision" },
			undefined,
			undefined,
			{ id: "mixed-judge", provider: "test", logicalModel: "mixed" },
		);
		router.markNotReady("mixed-judge");
		router.addDynamicBackend("backup-model", capture, caps);
		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
			modelId: "claude-opus",
		});

		await agentLoop.run();

		expect(capture.capturedParams.length).toBeGreaterThan(0);
		const params = capture.capturedParams[0];
		expect(params.fallback_policy).toEqual({ mode: "custom" });
		// The refused model is excluded; only the real substitute remains.
		expect(params.fallback_models).toEqual(["backup-model"]);
	});

	it("ships an auto policy with no fallback_models when no routing rule exists (R-RT18 default)", async () => {
		// A missing model_routing_rules row means `auto`; with no cluster default
		// list the loop still ships the policy so the driver branches on its own
		// DriverFallbackSupport, carrying an empty candidate list. Any rule seeded by
		// a prior test on the shared DB is tombstoned first so this asserts the
		// genuine absent-row path.
		softDelete(db, "model_routing_rules", "claude-opus", "test-site-id");
		const freshThread = randomUUID();
		const capture = new CaptureParamsBackend();
		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), createMockRouter(capture), {
			threadId: freshThread,
			userId: "test-user",
			modelId: "claude-opus",
		});

		await agentLoop.run();

		const params = capture.capturedParams[0];
		expect(params.fallback_policy).toEqual({ mode: "auto" });
		expect(params.fallback_models).toEqual([]);
	});

	it("records two attempt entries and emits llm:refusal + llm:fallback when a refusal is followed by a served retry (R-RT21)", async () => {
		// The driver-level inline credit redemption yields a refused done chunk AND a
		// served done chunk on ONE stream (slice 5, R-RT18). recordTurn must record
		// BOTH as cost_breakdown attempts (never summing tokens across them) and emit
		// the dedicated llm:refusal + llm:fallback observability events (R-RT21).
		const captured: Array<{ event: string; payload: unknown }> = [];
		const ctx = makeCtx();
		(ctx as unknown as { eventBus: { emit: (e: string, p: unknown) => void } }).eventBus = {
			on: () => {},
			off: () => {},
			emit: (event: string, payload: unknown) => captured.push({ event, payload }),
		} as never;

		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "refused partial" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 0,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				finish_reason: "content-filter" as const,
				declined: {
					kind: "model-declined" as const,
					vendor: "anthropic" as const,
					category: "cyber",
					raw_reason: "refusal",
					substitutable: true,
				},
			};
			yield { type: "text" as const, content: "here is a safe answer" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 12,
					output_tokens: 20,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				finish_reason: "stop" as const,
			};
		});

		const freshThread = randomUUID();
		const agentLoop = new MainAgentLoop(ctx, createMockSandbox(), createMockRouter(mockBackend), {
			threadId: freshThread,
			userId: "test-user",
			modelId: "claude-opus",
		});
		await agentLoop.run();

		// The turn row records two attempt entries in cost_breakdown (R-RT21).
		const row = db
			.query(
				"SELECT cost_breakdown FROM turns WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1",
			)
			.get(freshThread) as { cost_breakdown: string | null } | null;
		expect(row?.cost_breakdown).toBeTruthy();
		const breakdown = JSON.parse(row?.cost_breakdown ?? "{}") as {
			attempts?: Array<{ outcome: string; refusal_category: string | null }>;
		};
		expect(breakdown.attempts).toHaveLength(2);
		expect(breakdown.attempts?.[0].outcome).toBe("refusal");
		expect(breakdown.attempts?.[0].refusal_category).toBe("cyber");
		expect(breakdown.attempts?.[1].outcome).toBe("ok");

		// Both observability events fired (R-RT21), independent of HTTP error metrics.
		const refusal = captured.find((c) => c.event === "llm:refusal");
		const fallback = captured.find((c) => c.event === "llm:fallback");
		expect(refusal).toBeDefined();
		expect((refusal?.payload as { category: string | null }).category).toBe("cyber");
		expect(fallback).toBeDefined();
		expect((fallback?.payload as { credit_redeemed: boolean }).credit_redeemed).toBe(false);
	});

	it("should fire onActivity for heartbeat chunks (regression: Bedrock stall)", async () => {
		// Regression, observed live — Bedrock extended-thinking
		// warmup emitted heartbeat chunks with no text for >5min. The outer
		// inactivity timer in message-handler.ts ticks only on onActivity, so a
		// long warmup aborted mid-session. Fix: heartbeat chunks must reset the
		// timer by firing onActivity BEFORE the `continue`.
		//
		// We snapshot the activityCount at two points:
		//  - after the consumer pulls heartbeat #1
		//  - after the consumer pulls heartbeat #2
		// and assert count strictly increased between those snapshots — i.e.
		// the heartbeat alone (with no text chunk between) fired onActivity.
		const mockBackend = new MockLLMBackend();
		let activityCount = 0;
		let countAfterFirstHeartbeat = -1;
		let countAfterSecondHeartbeat = -1;

		mockBackend.pushResponse(async function* () {
			yield { type: "heartbeat" as const };
			// After the consumer processes the heartbeat above, onActivity should
			// have fired. Snapshot the count now, before any further chunks.
			countAfterFirstHeartbeat = activityCount;
			yield { type: "heartbeat" as const };
			countAfterSecondHeartbeat = activityCount;
			yield { type: "text" as const, content: "final answer" };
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
		});

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			onActivity: () => {
				activityCount++;
			},
		});

		await agentLoop.run();

		// Heartbeat #2 must have incremented the counter beyond heartbeat #1.
		// Without the fix, heartbeats hit `continue` before onActivity, so both
		// snapshots would read the same value (whatever was last set by the
		// pre-stream call sites).
		expect(countAfterFirstHeartbeat).toBeGreaterThanOrEqual(0);
		expect(countAfterSecondHeartbeat).toBeGreaterThan(countAfterFirstHeartbeat);
	});

	describe("tool execution watchdog (#559)", () => {
		function hangingRegistry(onStart: () => void): Map<string, RegisteredTool> {
			return new Map<string, RegisteredTool>([
				[
					"hang",
					{
						kind: "builtin",
						toolDefinition: {
							type: "function",
							function: { name: "hang", description: "never returns", parameters: {} },
						},
						// Ignores cancellation entirely and never settles.
						execute: () => {
							onStart();
							return new Promise<string>(() => {});
						},
					},
				],
			]);
		}

		it("releases a tool that ignores cancellation once the loop aborts", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.setToolThenTextResponse("tool-hang", "hang", {}, "unreachable");
			const controller = new AbortController();
			const toolRegistry = hangingRegistry(() => {
				// The watchdog's abort, simulated: the turn must end even though
				// the tool never settles.
				setTimeout(
					() => controller.abort(new Error("LLM response timeout: no agent activity")),
					10,
				);
			});
			const agentLoop = new MainAgentLoop(
				makeCtx(),
				createMockSandbox(),
				createMockRouter(mockBackend),
				{
					threadId,
					userId: "test-user",
					toolRegistry,
					abortSignal: controller.signal,
				},
			);
			const result = await Promise.race([
				agentLoop.run(),
				new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 5000)),
			]);
			expect(result).not.toBe("hung");
			const row = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' AND deleted = 0",
				)
				.get(threadId) as { content: string } | null;
			if (row) {
				expect(row.content).toContain('tool "hang" was aborted before it returned');
			}
		});

		it("does not feed the watchdog from a timer while a tool runs", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.setToolThenTextResponse("tool-hang-2", "hang", {}, "unreachable");
			const controller = new AbortController();
			const intervalDelays: number[] = [];
			const realSetInterval = globalThis.setInterval;
			let activityDuringTool = 0;
			let toolRunning = false;
			const toolRegistry = hangingRegistry(() => {
				toolRunning = true;
				setTimeout(() => controller.abort(), 50);
			});
			globalThis.setInterval = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
				if (toolRunning) intervalDelays.push(delay ?? 0);
				return realSetInterval(handler, delay, ...args);
			}) as typeof setInterval;
			try {
				const agentLoop = new MainAgentLoop(
					makeCtx(),
					createMockSandbox(),
					createMockRouter(mockBackend),
					{
						threadId,
						userId: "test-user",
						toolRegistry,
						abortSignal: controller.signal,
						onActivity: () => {
							if (toolRunning && !controller.signal.aborted) activityDuringTool++;
						},
					},
				);
				await agentLoop.run();
			} finally {
				globalThis.setInterval = realSetInterval;
			}
			// No blind heartbeat interval is armed around the tool call, and the
			// silent tool reports no activity of its own.
			expect(intervalDelays).toEqual([]);
			expect(activityDuringTool).toBe(0);
		});
	});

	it("should execute tool calls via sandbox.exec()", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse(
			"tool-123",
			"bash",
			{ command: "ls -la" },
			"I listed the files for you.",
		);

		const mockBash = createMockSandbox((_cmd) => ({
			stdout: "file1.txt\nfile2.txt\n",
			stderr: "",
			exitCode: 0,
		}));
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// One tool call was made
		expect(result.toolCallsMade).toBe(1);
		// The sandbox was called with the bash command
		expect(mockBash.calls.length).toBe(1);
		expect(mockBash.calls[0]).toBe("ls -la");
		// Two LLM calls: first returned tool_use, second returned text
		expect(mockBackend.getCallCount()).toBe(2);
		expect(result.error).toBeUndefined();
	});

	it("drops superseded tool-call drafts before executing tools", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(async function* () {
			yield { type: "tool_use_start" as const, id: "call_2", name: "bash" };
			yield {
				type: "tool_use_args" as const,
				id: "call_2",
				partial_json: '{"command":"echo',
			};
			yield { type: "tool_use_end" as const, id: "call_2" };
			yield { type: "tool_use_start" as const, id: "call_4", name: "bash" };
			yield {
				type: "tool_use_args" as const,
				id: "call_4",
				partial_json: JSON.stringify({ command: "echo final" }),
			};
			yield { type: "tool_use_end" as const, id: "call_4" };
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
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "Done." };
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

		const mockBash = createMockSandbox((_cmd) => ({
			stdout: "final\n",
			stderr: "",
			exitCode: 0,
		}));

		const agentLoop = new MainAgentLoop(makeCtx(), mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(result.error).toBeUndefined();
		expect(result.toolCallsMade).toBe(1);
		expect(mockBash.calls).toEqual(["echo final"]);

		const toolCalls = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_call'")
			.all(threadId) as Array<{ content: string }>;
		expect(toolCalls.length).toBe(1);
		expect(toolCalls[0].content).toContain("call_4");
		expect(toolCalls[0].content).not.toContain("call_2");
	});

	it("should persist tool_call and tool_result messages in database", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse(
			"tool-456",
			"bash",
			{ command: "memorize color blue" },
			"Done!",
		);

		const mockBash = createMockSandbox(() => ({
			stdout: "Memory saved: color\n",
			stderr: "",
			exitCode: 0,
		}));
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(result.toolCallsMade).toBe(1);

		// Verify messages were persisted: tool_call, tool_result, then final assistant text
		const msgs = db
			.query(
				"SELECT role, content, tool_name FROM messages WHERE thread_id = ? ORDER BY created_at ASC",
			)
			.all(threadId) as Array<{ role: string; content: string; tool_name: string | null }>;

		expect(msgs.length).toBe(3);
		expect(msgs[0].role).toBe("tool_call");
		expect(msgs[1].role).toBe("tool_result");
		expect(msgs[1].content).toContain("Memory saved: color\n");
		expect(msgs[1].content).toMatch(/\[duration: \d+\.\d{3}s\]$/);
		expect(msgs[2].role).toBe("assistant");
		expect(msgs[2].content).toBe("Done!");
	});

	it("should not persist a sentinel assistant message when model returns empty text after tool calls", async () => {
		const mockBackend = new MockLLMBackend();
		// First call: tool use
		mockBackend.pushResponse(async function* () {
			yield { type: "tool_use_start" as const, id: "tool-send-1", name: "bash" };
			yield {
				type: "tool_use_args" as const,
				id: "tool-send-1",
				partial_json: JSON.stringify({ command: "echo sent" }),
			};
			yield { type: "tool_use_end" as const, id: "tool-send-1" };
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
		// Second call: empty text (2-token bailout)
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 20,
					output_tokens: 2,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});

		const mockBash = createMockSandbox(() => ({
			stdout: "sent",
			stderr: "",
			exitCode: 0,
		}));

		const agentLoop = new MainAgentLoop(makeCtx(), mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Should have created tool_call + tool_result but no sentinel assistant message
		expect(result.messagesCreated).toBe(2); // tool_call + tool_result only

		// The last message should be a tool_result, not an empty assistant sentinel
		const msgs = db
			.query(
				"SELECT role, content FROM messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1",
			)
			.all(threadId) as Array<{ role: string; content: string }>;

		expect(msgs[0].role).toBe("tool_result");
	});

	it("should feed tool errors back to the LLM instead of terminating", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse(
			"tool-err",
			"bash",
			{ command: "bad-command" },
			"The command failed, let me try something else.",
		);

		const mockBash = createMockSandbox(() => ({
			stdout: "",
			stderr: "command not found: bad-command",
			exitCode: 127,
		}));
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// The loop did not terminate on the error
		expect(result.error).toBeUndefined();
		expect(result.toolCallsMade).toBe(1);
		expect(mockBackend.getCallCount()).toBe(2);

		// The error was fed back as a tool_result
		const msgs = db
			.query("SELECT role, content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(threadId) as Array<{ role: string; content: string }>;

		expect(msgs.length).toBe(1);
		expect(msgs[0].content).toContain("command not found");
	});

	it("should pass bash tool command directly to sandbox exec", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse("tool-echo", "bash", { command: "echo hello" }, "Done.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		expect(mockBash.calls.length).toBe(1);
		expect(mockBash.calls[0]).toBe("echo hello");
	});

	it("should return error when LLM hallucinates non-bash tool name", async () => {
		const mockBackend = new MockLLMBackend();
		// LLM calls "query" directly instead of bash with command: "query ..."
		mockBackend.setToolThenTextResponse("tool-query", "query", { query: "SELECT 1" }, "Done.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		// Sandbox should NOT have been called — the error is returned directly
		expect(mockBash.calls.length).toBe(0);

		const msgs = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(threadId) as Array<{ content: string }>;

		expect(msgs.length).toBe(1);
		expect(msgs[0].content).toContain('unknown tool "query"');
		expect(msgs[0].content).toContain("bash");
	});

	it("should handle sandbox without exec gracefully", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setToolThenTextResponse(
			"tool-no-exec",
			"bash",
			{ command: "echo hi" },
			"Could not execute.",
		);

		// Sandbox with no exec method
		const noExecSandbox = {};
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, noExecSandbox, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Should not crash — the error is captured and fed back to the LLM
		expect(result.error).toBeUndefined();
		expect(result.toolCallsMade).toBe(1);

		// Check the tool_result contains the "not available" error
		const msgs = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(threadId) as Array<{ content: string }>;

		expect(msgs.length).toBe(1);
		expect(msgs[0].content).toContain("sandbox execution not available");
	});

	it("should abort when abort signal is triggered", async () => {
		const controller = new AbortController();
		const mockBackend = new MockLLMBackend();
		// Response that yields slowly so we can abort mid-stream
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "Starting..." };
			// Simulate delay (abort will happen before next yield)
			await new Promise((resolve) => setTimeout(resolve, 50));
			yield { type: "text" as const, content: " still going" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 5,
					output_tokens: 3,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			abortSignal: controller.signal,
		});

		// Abort after a small delay
		setTimeout(() => controller.abort(), 10);

		const result = await agentLoop.run();

		// Should exit without error — just incomplete
		expect(result.error).toBeUndefined();
	});

	it("should persist LLM error as alert message", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(async function* () {
			yield { type: "error" as const, error: "Rate limited" };
			throw new Error("API rate limit exceeded");
		});

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// An error chunk is not model output, so the failure is a pre-output route
		// failure and the terminal error names the route (#768).
		expect(result.error).toContain("API rate limit exceeded");

		// Check that alert message was persisted
		const alerts = db
			.query("SELECT role, content FROM messages WHERE thread_id = ? AND role = 'alert'")
			.all(threadId) as Array<{ role: string; content: string }>;

		expect(alerts.length).toBe(1);
		expect(alerts[0].content).toContain("API rate limit exceeded");
	});

	it("does not cool the route down or fail over on a model refusal (R-RT15, Done-when #5)", async () => {
		// A classified refusal means the request reached the model and a safety
		// classifier declined it — NOT a route failure. The route must not be marked
		// rate-limited (no per-RouteId cooldown) and the turn must not fail over to
		// another route for the same model. The refusal surfaces as the turn error.
		const refusal: ModelDeclinedOutcome = {
			kind: "model-declined",
			vendor: "google",
			category: "safety",
			raw_reason: "safety",
			substitutable: true,
		};
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(() => {
			async function* refuse(): AsyncGenerator<StreamChunk> {
				yield { type: "text" as const, content: "" };
				throw new LLMRefusalError(
					"Gemini Interactions API safety block",
					"test-provider",
					refusal,
					400,
				);
			}
			return refuse();
		});

		const router = createMockRouter(mockBackend);
		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// The turn ends in error (the refusal surfaces); no silent success.
		expect(result.error).toBeDefined();
		// The route was NOT cooled down: a refusal is not a route failure.
		expect(router.isRateLimited("claude-opus")).toBe(false);
	});

	it("records a route SUCCESS on a completed local turn, returning a half_open route to healthy (#285, R-RT12, Done-when #2)", async () => {
		// Wire-into-the-loop proof: a real completed turn must call
		// recordRouteSuccess so a recovering route actually comes back to healthy —
		// not just the route-health unit in isolation.
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("done");
		// Inject a clock so we can expire the backoff window into half_open — a route
		// in backoff is unselectable (cannot run a turn), but a half_open route IS
		// selectable and accepts exactly the real trial turn this test drives.
		let nowMs = 1_000_000;
		const backends = new Map<string, LLMBackend>([["claude-opus", mockBackend]]);
		const router = new ModelRouter(
			backends,
			"claude-opus",
			undefined,
			undefined,
			undefined,
			() => nowMs,
		);

		router.recordRouteFailure("claude-opus", { errorKind: "server" }); // 30s backoff
		expect(router.getRouteHealthState("claude-opus").status).toBe("backoff");
		nowMs += 30_000; // expire the window → half_open on next read
		expect(router.getRouteHealthState("claude-opus").status).toBe("half_open");

		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();
		expect(result.error).toBeUndefined();

		// The completed turn recorded success → route is healthy again.
		expect(router.getRouteHealthState("claude-opus").status).toBe("healthy");
	});

	it("records a route FAILURE on a non-429 terminal error so the route backs off (#285, R-RT11)", async () => {
		// Wire-into-the-loop proof: a 5xx/transport/400 terminal failure must trip
		// backoff on the live route, not only a 429.
		const { LLMError } = await import("@bound/llm");
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(() => {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async function* boom(): AsyncGenerator<StreamChunk> {
				throw new LLMError("malformed request", "test-provider", 400);
			}
			return boom();
		});
		const router = createMockRouter(mockBackend);
		expect(router.getRouteHealthState("claude-opus").status).toBe("healthy");

		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();
		expect(result.error).toBeDefined();

		// The 400 terminal failure tripped backoff on the live route.
		const state = router.getRouteHealthState("claude-opus");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") {
			expect(state.last_error_kind).toBe("driver_bug");
		}
	});

	it("a non-retryable LLM error cleans up through ERROR_PERSIST → FS_PERSIST without an invalid-transition warning (#298)", async () => {
		const { LLMError } = await import("@bound/llm");
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(() => {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async function* boom(): AsyncGenerator<StreamChunk> {
				throw new LLMError("malformed request", "test-provider", 400);
			}
			return boom();
		});
		const warnings: Array<{ msg: string; meta?: unknown }> = [];
		const ctx = makeCtx();
		ctx.logger = {
			...ctx.logger,
			warn: (msg: string, meta?: unknown) => {
				warnings.push({ msg, meta });
			},
		} as AppContext["logger"];
		let persistCalled = false;
		const sandbox = {
			exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			persistFs: async () => {
				persistCalled = true;
				return { changes: 0 };
			},
		};

		const agentLoop = new MainAgentLoop(ctx, sandbox, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		expect(result.error).toContain("malformed request");
		expect(persistCalled).toBe(true);
		expect(warnings.filter((w) => w.msg.includes("Invalid state transition"))).toEqual([]);
		expect(VALID_TRANSITIONS.ERROR_PERSIST).toContain("FS_PERSIST");
	});
	it("R-RT13: a 401 attempts token refresh FIRST; a successful refresh does NOT back off the route", async () => {
		// A live 401 means the provider rejected the current token. The loop asks the
		// driver's refreshAuth hook to rotate credentials before tripping backoff; a
		// successful rotation leaves the route healthy and the turn re-sends on the
		// same route with the rotated token (#265).
		const { LLMError } = await import("@bound/llm");
		let refreshCalls = 0;
		let chatCalls = 0;
		const backend: LLMBackend = {
			async *chat() {
				chatCalls++;
				if (chatCalls === 1) throw new LLMError("unauthorized", "test-provider", 401);
				yield { type: "text" as const, content: "after refresh" };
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
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
			async refreshAuth() {
				refreshCalls++;
				return true; // rotation succeeds
			},
		};
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");

		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		expect(refreshCalls).toBe(1); // refresh attempted before backoff
		expect(chatCalls).toBe(2); // the same route re-sent with the rotated token
		expect(result.error).toBeUndefined();
		// Refresh succeeded → route NOT backed off, and no auth advisory raised.
		expect(router.getRouteHealthState("claude-opus").status).toBe("healthy");
		const advisories = db
			.query("SELECT type FROM advisories WHERE thread_id = ? AND deleted = 0")
			.all(threadId) as Array<{ type: string }>;
		expect(advisories.find((a) => a.type === "route_auth_expired")).toBeUndefined();
	});

	it("R-RT13: a 401 whose refresh FAILS backs off the route and raises a single re-login advisory", async () => {
		const { LLMError } = await import("@bound/llm");
		const backend: LLMBackend = {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async *chat() {
				throw new LLMError("unauthorized", "test-provider", 401);
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
			async refreshAuth() {
				return false; // dead refresh token → human re-login required
			},
		};
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");

		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		await agentLoop.run();

		// Refresh failed → route backs off with the auth kind.
		const state = router.getRouteHealthState("claude-opus");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") {
			expect(state.last_error_kind).toBe("auth");
		}
		// Exactly one re-login advisory raised.
		const advisories = db
			.query(
				"SELECT type FROM advisories WHERE thread_id = ? AND type = 'route_auth_expired' AND deleted = 0",
			)
			.all(threadId) as Array<{ type: string }>;
		expect(advisories.length).toBe(1);
	});

	it("#1079: an expired request signature is re-sent freshly signed, with no refresh and no re-login advisory", async () => {
		const { LLMError } = await import("@bound/llm");
		let chatCalls = 0;
		let refreshCalls = 0;
		const backend: LLMBackend = {
			async *chat() {
				chatCalls++;
				if (chatCalls === 1) {
					throw new LLMError(
						"bedrock request failed: Signature expired: 20261228T051757Z is now earlier than 20261228T052325Z (20261228T052825Z - 5 min.)",
						"bedrock",
						403,
					);
				}
				yield { type: "text" as const, content: "after re-sign" };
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
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
			async refreshAuth() {
				refreshCalls++;
				return true;
			},
		};
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		expect(result.error).toBeUndefined();
		expect(chatCalls).toBe(2); // a second, freshly signed request
		expect(refreshCalls).toBe(0); // the credential was never in question
		expect(router.getRouteHealthState("claude-opus").status).toBe("healthy");
		const advisories = db
			.query("SELECT type FROM advisories WHERE thread_id = ? AND deleted = 0")
			.all(threadId) as Array<{ type: string }>;
		expect(advisories.find((a) => a.type === "route_auth_expired")).toBeUndefined();
	});

	it("#1079: a signature-age error that keeps failing backs the route off briefly and points to the clock", async () => {
		const { mapError } = await import("../../../llm/src/bridge/errors");
		let chatCalls = 0;
		let refreshCalls = 0;
		const backend: LLMBackend = {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async *chat() {
				chatCalls++;
				throw mapError(
					Object.assign(
						new Error(
							"Signature not yet current: 20261228T053825Z is still later than 20261228T053325Z (20261228T052825Z + 5 min.)",
						),
						{ statusCode: 403 },
					),
					"bedrock",
				);
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
			async refreshAuth() {
				refreshCalls++;
				return true;
			},
		};
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		const result = await agentLoop.run();

		expect(chatCalls).toBeGreaterThan(1); // retried with fresh signatures, bounded
		expect(chatCalls).toBeLessThan(10);
		expect(refreshCalls).toBe(0);
		const state = router.getRouteHealthState("claude-opus");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") {
			expect(state.last_error_kind).toBe("transport");
			expect(state.consecutive_failures).toBe(1);
		}
		const advisories = db
			.query("SELECT type FROM advisories WHERE thread_id = ? AND deleted = 0")
			.all(threadId) as Array<{ type: string }>;
		expect(advisories.find((a) => a.type === "route_auth_expired")).toBeUndefined();
		expect(String(result.error ?? "")).toMatch(/clock/i);
		expect(String(result.error ?? "")).not.toMatch(/login/i);
	});

	it("R-RT13: a sustained driver-bug 400 raises a single advisory while the route keeps recovering", async () => {
		const { LLMError } = await import("@bound/llm");
		const backend: LLMBackend = {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async *chat() {
				throw new LLMError("malformed request body", "test-provider", 400);
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
		};
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");

		const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		});
		await agentLoop.run();

		// The 400 is a driver bug (not a refusal) → route backs off and recovers via
		// half-open trials; a single advisory flags the operator.
		const state = router.getRouteHealthState("claude-opus");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") {
			expect(state.last_error_kind).toBe("driver_bug");
		}
		const advisories = db
			.query(
				"SELECT type, detail FROM advisories WHERE thread_id = ? AND type = 'route_driver_bug' AND deleted = 0",
			)
			.all(threadId) as Array<{ type: string; detail: string }>;
		expect(advisories.length).toBe(1);
		expect(advisories[0].detail).toContain("non-refusal 400 errors");
	});

	it("R-RT13: a driver-bug advisory reports the actual 4xx status, not a hardcoded 400", async () => {
		const { LLMError } = await import("@bound/llm");
		const backend: LLMBackend = {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async *chat() {
				throw new LLMError("unprocessable", "test-provider", 422);
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
		};
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		await new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
		}).run();
		const advisories = db
			.query(
				"SELECT detail FROM advisories WHERE thread_id = ? AND type = 'route_driver_bug' AND deleted = 0",
			)
			.all(threadId) as Array<{ detail: string }>;
		expect(advisories.length).toBe(1);
		expect(advisories[0].detail).toContain("non-refusal 422 errors");
		expect(advisories[0].detail).not.toContain("400");
	});

	it("a 413 payload-too-large is request-scoped: no backoff, no advisory, no failover, actionable error", async () => {
		const { LLMError } = await import("@bound/llm");
		let chatCalls = 0;
		const backend: LLMBackend = {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async *chat() {
				chatCalls++;
				throw new LLMError("Request Entity Too Large", "github-copilot", 413);
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 8000,
			}),
		};
		let fallbackCalls = 0;
		const fallback: LLMBackend = {
			// biome-ignore lint/correctness/useYield: must never be dispatched
			async *chat() {
				fallbackCalls++;
				throw new Error("413 must not fail over to another route");
			},
			capabilities: backend.capabilities,
		};
		const router = new ModelRouter(
			new Map([
				["claude-opus", backend],
				["claude-opus-alt", fallback],
			]),
			"claude-opus",
		);

		const result = await new MainAgentLoop(makeCtx(), createMockSandbox(), router, {
			threadId,
			userId: "test-user",
			modelId: "claude-opus",
		}).run();

		expect(chatCalls).toBe(1); // no transient retry, no same-route resend
		expect(fallbackCalls).toBe(0); // no failover
		expect(router.getRouteHealthState("claude-opus").status).toBe("healthy");
		const advisories = db
			.query("SELECT type FROM advisories WHERE thread_id = ? AND deleted = 0")
			.all(threadId) as Array<{ type: string }>;
		expect(advisories.find((a) => a.type === "route_driver_bug")).toBeUndefined();
		expect(result.error).toBeDefined();
		expect(result.error).toContain("exceeded the provider's size limit (HTTP 413)");
	});

	it("should handle multiple tool calls in sequence", async () => {
		const mockBackend = new MockLLMBackend();

		// First LLM call: two tool uses
		mockBackend.pushResponse(async function* () {
			yield { type: "tool_use_start" as const, id: "t1", name: "bash" };
			yield { type: "tool_use_args" as const, id: "t1", partial_json: '{"command":"echo hello"}' };
			yield { type: "tool_use_end" as const, id: "t1" };
			yield { type: "tool_use_start" as const, id: "t2", name: "bash" };
			yield { type: "tool_use_args" as const, id: "t2", partial_json: '{"command":"echo world"}' };
			yield { type: "tool_use_end" as const, id: "t2" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 20,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});

		// Second LLM call: text response
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "Both commands executed." };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 30,
					output_tokens: 8,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});

		const mockBash = createMockSandbox((cmd) => ({
			stdout: `ran: ${cmd}`,
			stderr: "",
			exitCode: 0,
		}));
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(result.toolCallsMade).toBe(2);
		expect(mockBash.calls).toEqual(["echo hello", "echo world"]);

		// Verify persisted messages: tool_call, tool_result x2, assistant
		const msgs = db
			.query("SELECT role FROM messages WHERE thread_id = ? ORDER BY created_at ASC")
			.all(threadId) as Array<{ role: string }>;

		// tool_call (1 msg for both calls), tool_result, tool_result, assistant
		expect(msgs.length).toBe(4);
		expect(msgs[0].role).toBe("tool_call");
		expect(msgs[1].role).toBe("tool_result");
		expect(msgs[2].role).toBe("tool_result");
		expect(msgs[3].role).toBe("assistant");
	});

	it("should call persistFs when sandbox supports it", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Done.");

		let persistCalled = false;
		const mockBash = {
			exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			persistFs: async () => {
				persistCalled = true;
				return { changes: 3 };
			},
		};
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(persistCalled).toBe(true);
		expect(result.filesChanged).toBe(3);
	});

	it("should handle partial JSON accumulation across multiple tool_use_args chunks", async () => {
		const mockBackend = new MockLLMBackend();

		// First call: tool use with partial JSON spread across multiple chunks
		mockBackend.pushResponse(async function* () {
			yield { type: "tool_use_start" as const, id: "t-partial", name: "bash" };
			yield { type: "tool_use_args" as const, id: "t-partial", partial_json: '{"comma' };
			yield { type: "tool_use_args" as const, id: "t-partial", partial_json: 'nd":"cat ' };
			yield { type: "tool_use_args" as const, id: "t-partial", partial_json: 'file.txt"}' };
			yield { type: "tool_use_end" as const, id: "t-partial" };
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

		// Second call: final text
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "Here is the file content." };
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

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		// The partial JSON should have been reassembled correctly
		expect(mockBash.calls.length).toBe(1);
		expect(mockBash.calls[0]).toBe("cat file.txt");
	});

	it("rejects a pending backend on an injected silence timeout and aborts its signal (R-W6)", async () => {
		let observedAbort = false;
		const stallBackend: LLMBackend = {
			async *chat(params) {
				await new Promise<void>((resolve) => {
					params.signal?.addEventListener("abort", () => {
						observedAbort = true;
						resolve();
					});
				});
			},
			capabilities() {
				return {
					streaming: true,
					tool_use: true,
					system_prompt: true,
					prompt_caching: false,
					vision: false,
					max_context: 8000,
				};
			},
		};

		const agentLoop = new MainAgentLoop(
			makeCtx(),
			createMockSandbox(),
			createMockRouter(stallBackend),
			{
				threadId,
				userId: "test-user",
				silenceTimeoutMs: 20,
			},
		);

		const result = await agentLoop.run();

		expect(result.error).toContain("LLM silence timeout: no chunk received for 20ms");
		expect(observedAbort).toBe(true);
	});

	it("should not timeout when LLM yields chunks regularly", async () => {
		const mockBackend = new MockLLMBackend();

		// Create a mock that yields chunks slowly but within timeout window
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "Chunk 1" };
			await new Promise((resolve) => setTimeout(resolve, 50));
			yield { type: "text" as const, content: " Chunk 2" };
			await new Promise((resolve) => setTimeout(resolve, 50));
			yield { type: "text" as const, content: " Chunk 3" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 10,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Should complete without error
		expect(result.error).toBeUndefined();
		expect(result.messagesCreated).toBe(1);

		// Verify the assistant message was persisted
		const msgs = db
			.query("SELECT role, content FROM messages WHERE thread_id = ? AND role = 'assistant'")
			.all(threadId) as Array<{ role: string; content: string }>;

		expect(msgs.length).toBe(1);
		expect(msgs[0].content).toBe("Chunk 1 Chunk 2 Chunk 3");
	});

	it("attaches media staged during the run to the final reply's metadata (#458)", async () => {
		const mockBackend = new MockLLMBackend();
		const shown = {
			kind: "image" as const,
			media_type: "image/png",
			name: "chart.png",
			file_id: "file-chart",
		};
		// Media staged before the run belongs to an earlier, aborted run.
		stageInlineMedia(threadId, [{ ...shown, name: "stale.png", file_id: "file-stale" }]);
		mockBackend.pushResponse(async function* () {
			// Stands in for the `show` tool staging media mid-run.
			stageInlineMedia(threadId, [shown]);
			yield { type: "text" as const, content: "Here is the chart." };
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
		});

		const agentLoop = new MainAgentLoop(
			makeCtx(),
			createMockSandbox(),
			createMockRouter(mockBackend),
			{
				threadId,
				userId: "test-user",
			},
		);
		const result = await agentLoop.run();
		expect(result.error).toBeUndefined();

		const msgs = db
			.query("SELECT content, metadata FROM messages WHERE thread_id = ? AND role = 'assistant'")
			.all(threadId) as Array<{ content: string; metadata: string | null }>;
		expect(msgs).toHaveLength(1);
		expect(msgs[0].content).toBe("Here is the chart.");
		expect(JSON.parse(msgs[0].metadata ?? "{}")).toEqual({
			agent_run: { id: expect.any(String) },
			inline_media: [shown],
		});
		expect(takeStagedInlineMedia(threadId)).toEqual([]);
	});

	it("persists a media-only reply when the model writes no text (#458)", async () => {
		const mockBackend = new MockLLMBackend();
		const shown = {
			kind: "audio" as const,
			media_type: "audio/mpeg",
			name: "clip.mp3",
			url: "https://example.com/clip.mp3",
		};
		mockBackend.pushResponse(async function* () {
			stageInlineMedia(threadId, [shown]);
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 0,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});

		const agentLoop = new MainAgentLoop(
			makeCtx(),
			createMockSandbox(),
			createMockRouter(mockBackend),
			{
				threadId,
				userId: "test-user",
			},
		);
		await agentLoop.run();

		const msgs = db
			.query("SELECT content, metadata FROM messages WHERE thread_id = ? AND role = 'assistant'")
			.all(threadId) as Array<{ content: string; metadata: string | null }>;
		expect(msgs).toHaveLength(1);
		// Persisted as a non-empty marker; serializeAssistantText wraps text that
		// starts with `[` in a single text block.
		expect(JSON.parse(msgs[0].content)).toEqual([{ type: "text", text: "[showed: clip.mp3]" }]);
		expect(JSON.parse(msgs[0].metadata ?? "{}")).toEqual({
			agent_run: { id: expect.any(String) },
			inline_media: [shown],
		});

		// History assembly replays the reply with non-empty text; an empty
		// string becomes an empty text part that Anthropic/Bedrock reject. The
		// bridge half of this round-trip is pinned in llm's ai-sdk-bridge tests.
		const assembled = assembleContext({ db, threadId, userId: "test-user" });
		const replayed = assembled.messages.filter((m) => m.role === "assistant");
		expect(replayed).toHaveLength(1);
		const content = replayed[0].content;
		const texts =
			typeof content === "string"
				? [content]
				: content.flatMap((b) => (b.type === "text" ? [b.text] : []));
		expect(texts).toEqual(["[showed: clip.mp3]"]);
	});

	it("should pass tool_call content as ContentBlock array to LLM on retry", async () => {
		// This test verifies the fix for a bug where tool_call content was pushed
		// as a JSON string instead of ContentBlock array, causing Bedrock to see
		// zero toolUse blocks on subsequent calls.
		const capturedMessages: Array<{
			role: string;
			content: string | Array<{ type: string; id?: string; name?: string; input?: unknown }>;
		}> = [];

		// Create a custom backend that captures what it receives
		const capturingBackend: LLMBackend = {
			async *chat(params: { messages: Array<{ role: string; content: unknown }> }) {
				// Capture the messages passed to the LLM
				for (const msg of params.messages) {
					capturedMessages.push({
						role: msg.role,
						content: msg.content as string | Array<{ type: string }>,
					});
				}

				// First call: return a tool_use
				if (
					capturedMessages.length === 0 ||
					!capturedMessages.some((m) => m.role === "tool_call")
				) {
					yield { type: "tool_use_start" as const, id: "tc-1", name: "bash" };
					yield {
						type: "tool_use_args" as const,
						id: "tc-1",
						partial_json: '{"command":"echo test"}',
					};
					yield { type: "tool_use_end" as const, id: "tc-1" };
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
					// Second call: return text response
					yield { type: "text" as const, content: "Command executed successfully." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 25,
							output_tokens: 8,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
					};
				}
			},
			capabilities() {
				return {
					streaming: true,
					tool_use: true,
					system_prompt: true,
					prompt_caching: false,
					vision: false,
					max_context: 8000,
				};
			},
		};

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(capturingBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		// Find the tool_call message passed to the second LLM call
		const toolCallMessages = capturedMessages.filter((m) => m.role === "tool_call");
		expect(toolCallMessages.length).toBeGreaterThan(0);

		const toolCallMsg = toolCallMessages[0];

		// Verify content is an array, not a string
		expect(Array.isArray(toolCallMsg.content)).toBe(true);

		// Verify the array contains proper ContentBlock objects with tool_use type
		const blocks = toolCallMsg.content as Array<{
			type: string;
			id?: string;
			name?: string;
			input?: unknown;
		}>;
		expect(blocks.length).toBeGreaterThan(0);
		expect(blocks[0].type).toBe("tool_use");
		expect(blocks[0].id).toBe("tc-1");
		expect(blocks[0].name).toBe("bash");
		expect(blocks[0].input).toEqual({ command: "echo test" });
	});

	it("AC4.2: local inference leaves relay_target and relay_latency_ms NULL", async () => {
		// Verify that when using local inference (not relayed), the relay metrics
		// columns remain NULL on the turn record (no regression from relay implementation)
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Local inference response");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		expect(result.error).toBeUndefined();
		expect(result.messagesCreated).toBe(1);

		// Query the turns table to check relay metrics columns
		const turns = db
			.query("SELECT id, relay_target, relay_latency_ms FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{
			id: number;
			relay_target: string | null;
			relay_latency_ms: number | null;
		}>;

		expect(turns.length).toBeGreaterThan(0);

		// Verify both relay metrics columns are NULL for local inference
		for (const turn of turns) {
			expect(turn.relay_target).toBeNull();
			expect(turn.relay_latency_ms).toBeNull();
		}
	});

	// Bug #6: cost_usd must be computed from model pricing config, not hardcoded 0
	it("records non-zero cost_usd in turns table when backend has pricing configured", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Priced response");

		const mockBash = createMockSandbox();
		// ctx with pricing: $3/M input, $15/M output (like claude-opus-4)
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
			config: {
				modelBackends: {
					backends: [
						{
							id: "claude-opus",
							provider: "anthropic",
							model: "claude-opus",
							context_window: 8000,
							price_per_m_input: 3.0,
							price_per_m_output: 15.0,
						},
					],
					default: "claude-opus",
				},
			},
		} as unknown as AppContext;

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		// MockLLMBackend yields done with { input_tokens: 10, output_tokens: 5 }
		// Expected cost = (10 * 3.0 / 1_000_000) + (5 * 15.0 / 1_000_000)
		//               = 0.00003 + 0.000075 = 0.000105
		const turns = db
			.query("SELECT cost_usd FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ cost_usd: number }>;

		expect(turns.length).toBeGreaterThan(0);
		for (const turn of turns) {
			expect(turn.cost_usd).toBeGreaterThan(0);
		}
		expect(turns[0].cost_usd).toBeCloseTo(0.000105, 8);
	});

	it("includes cache token costs in cost_usd calculation", async () => {
		const mockBackend = new MockLLMBackend();
		// Response with significant cache usage
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "Cached response" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 50, // Non-cached input
					output_tokens: 10,
					cache_write_tokens: 200, // 200 tokens written to cache
					cache_read_tokens: 10000, // 10k tokens read from cache
					estimated: false,
				},
			};
		});

		const mockBash = createMockSandbox();
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
			config: {
				modelBackends: {
					backends: [
						{
							id: "claude-opus",
							provider: "bedrock",
							model: "claude-opus",
							context_window: 200000,
							price_per_m_input: 5.0,
							price_per_m_output: 25.0,
							price_per_m_cache_read: 0.5,
							price_per_m_cache_write: 6.25,
						},
					],
					default: "claude-opus",
				},
			},
		} as unknown as AppContext;

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		// Expected cost:
		// input: 50 * 5.0 / 1M = 0.000250
		// output: 10 * 25.0 / 1M = 0.000250
		// cache_read: 10000 * 0.5 / 1M = 0.005000
		// cache_write: 200 * 6.25 / 1M = 0.001250
		// Total: 0.006750
		const turns = db
			.query("SELECT cost_usd FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ cost_usd: number }>;

		expect(turns.length).toBe(1);
		expect(turns[0].cost_usd).toBeCloseTo(0.00675, 6);
	});

	// CONTRIBUTING.md invariant #17: when the relay hub stamps cost_usd onto
	// the done chunk, the spoke must record that value verbatim instead of
	// re-deriving it from its own (possibly empty) model_backends. This is
	// the core fix for hub-only spokes writing cost_usd=0 for delegated turns.
	it("uses hub-stamped cost_usd from done chunk when present", async () => {
		const mockBackend = new MockLLMBackend();
		// Simulate a hub-stamped done chunk: token usage that would compute
		// to 0.000105 locally, but the hub stamps a different (authoritative)
		// value of 0.42 — proving recordTurn writes the hub value, not a
		// recomputed one.
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "delegated response" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				cost_usd: 0.42,
			};
		});

		const mockBash = createMockSandbox();
		// Spoke is hub-only mode: empty backends list, exactly the production
		// state where the bug manifests.
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
			config: {
				modelBackends: {
					backends: [],
					default: "",
				},
			},
		} as unknown as AppContext;

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		const turns = db
			.query("SELECT cost_usd FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ cost_usd: number }>;

		expect(turns.length).toBe(1);
		// Hub-stamped value persists verbatim — no local recomputation.
		expect(turns[0].cost_usd).toBe(0.42);
	});

	it("falls back to local calculateTurnCost when done chunk has no cost_usd", async () => {
		// Backward-compat: an older hub (or a local non-relay turn) won't
		// stamp cost_usd. The spoke must keep its existing local-pricing
		// behavior so non-hub-only deployments don't regress.
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("locally priced response");

		const mockBash = createMockSandbox();
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
			config: {
				modelBackends: {
					backends: [
						{
							id: "claude-opus",
							provider: "anthropic",
							model: "claude-opus",
							context_window: 8000,
							price_per_m_input: 3.0,
							price_per_m_output: 15.0,
						},
					],
					default: "claude-opus",
				},
			},
		} as unknown as AppContext;

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		// Same expectation as the existing local-pricing test: input 10 × $3/M
		// + output 5 × $15/M = 0.000105.
		const turns = db
			.query("SELECT cost_usd FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ cost_usd: number }>;

		expect(turns.length).toBe(1);
		expect(turns[0].cost_usd).toBeCloseTo(0.000105, 8);
	});

	it("records operator pricing over a local provider-stamped cost (local resolution)", async () => {
		// Defect fix: for a LOCAL resolution the done-chunk cost is a provider-reported
		// value (e.g. the Copilot driver's catalog price), NOT a hub-applied one. When
		// the operator backend carries explicit pricing it must win over that provider
		// cost — the opposite of letting the stamped value through verbatim. Here the
		// driver stamps 0.99 but the backend's explicit 3.0/15.0 compute 0.000105.
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "priced response" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				cost_usd: 0.99,
			};
		});

		const mockBash = createMockSandbox();
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
			config: {
				modelBackends: {
					backends: [
						{
							id: "claude-opus",
							provider: "anthropic",
							model: "claude-opus",
							context_window: 8000,
							price_per_m_input: 3.0,
							price_per_m_output: 15.0,
						},
					],
					default: "claude-opus",
				},
			},
		} as unknown as AppContext;

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		const turns = db
			.query("SELECT cost_usd FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ cost_usd: number }>;

		expect(turns.length).toBe(1);
		// Operator pricing wins: input 10 × $3/M + output 5 × $15/M = 0.000105, not 0.99.
		expect(turns[0].cost_usd).toBeCloseTo(0.000105, 8);
	});

	it("records a local provider-stamped cost when the backend has no explicit pricing", async () => {
		// For a LOCAL resolution whose backend carries no explicit pricing (all-zero
		// static prices, no price(turn) callback), the provider-reported done-chunk
		// cost falls through and is recorded — including an explicit 0.42.
		const mockBackend = new MockLLMBackend();
		mockBackend.pushResponse(async function* () {
			yield { type: "text" as const, content: "catalog-priced response" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				cost_usd: 0.42,
			};
		});

		const mockBash = createMockSandbox();
		// Backend present (so resolution is local) but with no price fields at all.
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: "test-site-id",
			config: {
				modelBackends: {
					backends: [
						{
							id: "claude-opus",
							provider: "anthropic",
							model: "claude-opus",
							context_window: 8000,
						},
					],
					default: "claude-opus",
				},
			},
		} as unknown as AppContext;

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		const turns = db
			.query("SELECT cost_usd FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ cost_usd: number }>;

		expect(turns.length).toBe(1);
		// No explicit operator pricing → the provider-reported cost is recorded verbatim.
		expect(turns[0].cost_usd).toBe(0.42);
	});

	// Bug #10: turns table must record the resolved model_id, not "unknown"
	it("records the resolved model_id in the turns table (not 'unknown')", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Hello from resolved model");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		// AgentLoopConfig with NO modelId — forces resolution via ModelRouter default
		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			// modelId intentionally omitted — simulates a scheduler task with no model_hint
		});

		await agentLoop.run();

		const turns = db
			.query("SELECT model_id FROM turns WHERE thread_id = ?")
			.all(threadId) as Array<{ model_id: string }>;

		expect(turns.length).toBeGreaterThan(0);

		for (const turn of turns) {
			// Must be the actual resolved model id ("claude-opus"), NOT "unknown"
			expect(turn.model_id).not.toBe("unknown");
			expect(turn.model_id).toBe("claude-opus");
		}
	});

	it("records resolved model in context_debug (not 'unknown')", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Hello from resolved model");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		// AgentLoopConfig with NO modelId — simulates scheduler/discord/mcp threads
		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			// modelId intentionally omitted
		});

		await agentLoop.run();

		const turns = db
			.query("SELECT context_debug FROM turns WHERE thread_id = ? AND context_debug IS NOT NULL")
			.all(threadId) as Array<{ context_debug: string }>;

		expect(turns.length).toBeGreaterThan(0);

		for (const turn of turns) {
			const debug = JSON.parse(turn.context_debug);
			// Must be the actual resolved model id, NOT "unknown"
			expect(debug.model).not.toBe("unknown");
			expect(debug.model).toBe("claude-opus");
		}
	});

	// Cache-path observability fields: regression for the 5/6 observability
	// gaps surfaced on thread 2d055bbe-405f-4757-82a0-8775ac95a0e2, where
	// effectiveTruncationRatio / coldReason / cachePath were null in
	// context_debug despite the agent loop actively making those decisions.
	// Without these fields, post-hoc cache-thrash analysis required scraping
	// log lines and re-running the inflation EMA against the same row history.
	it("records cache-path observability fields on context_debug", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("First response");
		// The default MockLLMBackend.capabilities().max_context (8000) exactly
		// equals DEFAULT_OUTPUT_TOKEN_RESERVE, which would zero out
		// computeBaseTruncationTarget. Override with a roomier window so the
		// assertion on truncationTargetTokens has something meaningful to check.
		mockBackend.capabilities = () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 200000,
		});

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		await agentLoop.run();

		const turn = db
			.query(
				"SELECT context_debug FROM turns WHERE thread_id = ? AND context_debug IS NOT NULL ORDER BY rowid ASC LIMIT 1",
			)
			.get(threadId) as { context_debug: string } | null;

		expect(turn).not.toBeNull();
		const debug = JSON.parse(turn?.context_debug ?? "{}") as {
			cachePath?: string;
			cachePathReason?: string;
			truncationTargetTokens?: number;
			measuredInflation?: number | null;
			warmCompactionTokensSaved?: number;
		};

		// First turn on a new thread: must be cold path with no-stored-state.
		// Distinguishing this from later cold reasons (cache-expired,
		// tool-change, budget-exceeded, orphaned-tool-call) is the whole
		// point of recording the reason — silent "cold for some reason"
		// debug rows tell us nothing about why caching isn't sticking.
		expect(debug.cachePath).toBe("cold");
		expect(debug.cachePathReason).toBe("no-stored-state");

		// The adaptive truncation target (contextWindow - maxOutputTokens,
		// divided by the EMA) must surface even on cold-start threads (where
		// measuredInflation is null and the resolver returns the unadjusted
		// base target). On a thread where the EMA HAS collapsed, the recorded
		// target is the only signal that explains why warm-path budget bails
		// fire earlier than the raw contextWindow would suggest.
		expect(debug.truncationTargetTokens).toBeGreaterThan(0);
		// Cold-start threads have insufficient samples for the EMA. Recording
		// `null` distinguishes "estimator is accurate" from "we don't know yet"
		// — both surfaces would otherwise look identical at the base target.
		expect(debug.measuredInflation).toBeNull();

		// warmCompactionTokensSaved is undefined on cold turns (it's only
		// meaningful on warm turns where compactStoredMessagesInPlace ran).
		expect(debug.warmCompactionTokensSaved).toBeUndefined();
	});

	// #750: phase durations ride context_debug.timing so production p50/p95
	// can be read from the synced turns table without tracing export.
	it("records context-assembly phase timings on context_debug.timing", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Timed response");
		const agentLoop = new MainAgentLoop(
			makeCtx(),
			createMockSandbox(),
			createMockRouter(mockBackend),
			{ threadId, userId: "test-user" },
		);

		await agentLoop.run();

		const row = db
			.query(
				"SELECT json_extract(context_debug, '$.timing') AS timing FROM turns WHERE thread_id = ? AND context_debug IS NOT NULL ORDER BY rowid DESC LIMIT 1",
			)
			.get(threadId) as { timing: string | null } | null;
		expect(row?.timing).toBeTruthy();
		const timing = JSON.parse(row?.timing ?? "{}") as Record<string, unknown>;
		expect(Object.keys(timing).sort()).toEqual([
			"budgetMs",
			"historyMs",
			"totalMs",
			"volatileTailMs",
		]);
		for (const value of Object.values(timing)) {
			expect(typeof value).toBe("number");
			expect(value as number).toBeGreaterThanOrEqual(0);
		}
		const t = timing as {
			historyMs: number;
			volatileTailMs: number;
			budgetMs: number;
			totalMs: number;
		};
		expect(t.totalMs).toBeGreaterThan(0);
		expect(t.historyMs + t.volatileTailMs).toBeGreaterThan(0);
		expect(t.historyMs + t.volatileTailMs + t.budgetMs).toBeLessThanOrEqual(t.totalMs + 0.01);
	});

	// Model unavailability: when a model_hint can't be resolved, fail the task
	it("fails the task when model-hint is unavailable instead of silently falling back", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Should not be called.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		// Router only knows "claude-opus" but we request "nonexistent-model"
		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
			modelId: "nonexistent-model",
		});

		const result = await agentLoop.run();

		// Should fail — no silent fallback to default model
		expect(result.error).toBeDefined();
		expect(result.error).toContain("nonexistent-model");
		expect(result.messagesCreated).toBe(0);

		// An alert should have been persisted describing the failure
		const alerts = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'alert' ORDER BY created_at ASC",
			)
			.all(threadId) as Array<{ content: string }>;

		expect(alerts.length).toBeGreaterThan(0);
		expect(alerts[0].content).toContain("nonexistent-model");
		// Registered nowhere → decommissioned; the operator is prompted to pick
		// another model, with no silent fallback to the default (R-RT23).
		expect(alerts[0].content).toContain("no longer available");
	});

	it("does not substitute a different model when the requested model has no route (R-RT3, slice 2)", async () => {
		// Same-tier substitution is gone. Under the slice-2 spec a route failure
		// fails over only to other routes for the SAME logical model; switching to a
		// different model happens only on a refusal (slice 5). A model-hint that
		// resolves to nothing is surfaced as an error, never silently swapped for a
		// cost-equivalent sibling.
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Should not be called.");

		const mockBash = createMockSandbox();
		const emittedEvents: Array<{ event: string; payload: unknown }> = [];
		const ctx = makeCtx();
		ctx.eventBus.emit = <K extends keyof EventMap>(event: K, payload: EventMap[K]): boolean => {
			emittedEvents.push({ event, payload });
			return true;
		};

		// Only "phi3" is registered; the request names "glm", which exists nowhere.
		const backends = new Map<string, LLMBackend>([["phi3", mockBackend]]);
		const router = new ModelRouter(backends, "phi3");

		const agentLoop = new MainAgentLoop(ctx, mockBash, router, {
			threadId,
			userId: "test-user",
			modelId: "glm",
		});

		const result = await agentLoop.run();

		// The requested model is surfaced as an error; no sibling is substituted.
		expect(result.error).toBeDefined();
		expect(result.error).toContain("glm");
		expect(result.messagesCreated).toBe(0);
		expect(mockBackend.getCallCount()).toBe(0);
		expect(emittedEvents.some((e) => e.event === "model:fallback")).toBe(false);
	});

	it("fails when the requested model has no route and does not substitute (R-RT3)", async () => {
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Should not be called.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		// Only "opus" is registered; the request names "glm", which exists nowhere.
		// There is no tier equivalence to fall back on anymore.
		const backends = new Map<string, LLMBackend>([["opus", mockBackend]]);
		const router = new ModelRouter(backends, "opus");

		const agentLoop = new MainAgentLoop(ctx, mockBash, router, {
			threadId,
			userId: "test-user",
			modelId: "glm",
		});

		const result = await agentLoop.run();

		// Should fail — the requested model is unknown and is not substituted.
		expect(result.error).toBeDefined();
		expect(result.error).toContain("glm");
		expect(result.messagesCreated).toBe(0);
	});

	it("surfaces a pick-another-model notice for a decommissioned (unknown) model (R-RT23)", async () => {
		// An existing thread whose model_hint targets a model advertised by no host
		// in the cluster is NOT silently substituted; the operator is prompted to
		// pick another model. The notice is distinct from a transient outage so the
		// thread reads "decommissioned", not "try again later".
		const mockBackend = new MockLLMBackend();
		mockBackend.setTextResponse("Should not be called.");

		const mockBash = createMockSandbox();
		const ctx = makeCtx();

		// Only "opus" is registered; "glm" is registered on no host (decommissioned).
		const backends = new Map<string, LLMBackend>([["opus", mockBackend]]);
		const router = new ModelRouter(backends, "opus");

		const agentLoop = new MainAgentLoop(ctx, mockBash, router, {
			threadId,
			userId: "test-user",
			modelId: "glm",
		});

		const result = await agentLoop.run();

		expect(result.error).toBeDefined();
		expect(result.error).toContain("glm");
		expect(result.messagesCreated).toBe(0);
		expect(mockBackend.getCallCount()).toBe(0);

		const alerts = db
			.query(
				"SELECT content FROM messages WHERE thread_id = ? AND role = 'alert' ORDER BY created_at ASC",
			)
			.all(threadId) as Array<{ content: string }>;
		expect(alerts.length).toBeGreaterThan(0);
		// Decommissioned-specific language, not a generic resolve failure.
		expect(alerts[0].content).toContain("no longer available");
		expect(alerts[0].content.toLowerCase()).toContain("pick another model");
	});

	it("does not cross-model substitute when the resolved model errors at inference with a quota cap (402) (R-RT3)", async () => {
		// Same-tier/cross-model substitution is gone (slice 2). An inference-time
		// route failure (402 quota cap) fails over only to other routes for the
		// SAME logical model; it never silently switches to a different model. With
		// a single route for the resolved default, the turn surfaces the error
		// rather than quietly completing on an unrelated sibling. Cross-model
		// recovery arrives with refusal fallback in slice 5.
		const { LLMError } = await import("@bound/llm");
		const capped = {
			// biome-ignore lint/correctness/useYield: throws before first yield
			async *chat() {
				throw new LLMError("Weekly usage limit reached. Resets in 2 days.", "opencode-go", 402);
			},
			capabilities() {
				return {
					streaming: true,
					tool_use: true,
					system_prompt: true,
					prompt_caching: false,
					vision: false,
					max_context: 8000,
				};
			},
		} as unknown as LLMBackend;

		const sibling = new MockLLMBackend();
		sibling.setTextResponse("Should not be reached by substitution.");

		// "deepseek" is the default and only route for its logical model; "kimi" is
		// a DIFFERENT logical model and must not be substituted in.
		const backends = new Map<string, LLMBackend>([
			["deepseek", capped],
			["kimi", sibling],
		]);
		const router = new ModelRouter(backends, "deepseek");

		const ctx = makeCtx();
		const agentLoop = new MainAgentLoop(ctx, createMockSandbox(), router, {
			threadId,
			userId: "test-user",
			// No modelId — empty hint resolves to the default "deepseek".
		});

		const result = await agentLoop.run();

		// The 402 surfaces; "kimi" is a different model and is never substituted.
		expect(result.error).toBeDefined();
		expect(sibling.getCallCount()).toBe(0);
	});

	describe("capturePreSnapshot hook", () => {
		it("AC5.1: capturePreSnapshot called exactly once per run()", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.setTextResponse("Done.");

			let captureCallCount = 0;
			const mockBash = {
				exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
				capturePreSnapshot: async () => {
					captureCallCount++;
				},
			};
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			const result = await agentLoop.run();

			expect(captureCallCount).toBe(1);
			expect(result.error).toBeUndefined();
		});

		it("AC5.5: loop completes without capturePreSnapshot configured", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.setTextResponse("Done.");

			const mockBash = {
				exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
				// No capturePreSnapshot method
			};
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			const result = await agentLoop.run();

			expect(result.error).toBeUndefined();
			expect(result.messagesCreated).toBeGreaterThan(0);
		});

		it("capturePreSnapshot called before any tool execution", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.setToolThenTextResponse("tool-1", "bash", { command: "echo 'test'" }, "Done.");

			const callOrder: string[] = [];
			const mockBash = {
				exec: async () => {
					callOrder.push("exec");
					return { stdout: "", stderr: "", exitCode: 0 };
				},
				capturePreSnapshot: async () => {
					callOrder.push("capturePreSnapshot");
				},
			};
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			// capturePreSnapshot should be first in call order
			expect(callOrder[0]).toBe("capturePreSnapshot");
			// exec should come after (during tool execution)
			expect(callOrder).toContain("exec");
		});

		it("rehydrateFs runs before capturePreSnapshot at HYDRATE_FS", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.setTextResponse("Done.");

			const callOrder: string[] = [];
			const mockBash = {
				exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
				rehydrateFs: async () => {
					callOrder.push("rehydrateFs");
				},
				capturePreSnapshot: async () => {
					callOrder.push("capturePreSnapshot");
				},
			};
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			// Re-hydration must seed the VFS before the OCC baseline is captured,
			// or FS_PERSIST mistakes a re-pulled file for an agent edit (Invariant #5).
			expect(callOrder).toEqual(["rehydrateFs", "capturePreSnapshot"]);
		});
	});

	it("reassigns duplicate tool-use IDs and logs a warning (AC6.4)", async () => {
		const mockBackend = new MockLLMBackend();

		// Mock backend that yields two tool calls with the same ID "search"
		mockBackend.pushResponse(async function* () {
			yield {
				type: "tool_use_start" as const,
				id: "search",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "search",
				partial_json: '{"q":"foo"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "search",
			};
			yield {
				type: "tool_use_start" as const,
				id: "search",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "search",
				partial_json: '{"q":"bar"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "search",
			};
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
		});

		// Mock the tool execution to always succeed
		const mockBash = createMockSandbox((_cmd) => ({
			stdout: JSON.stringify({ result: "success" }),
			stderr: "",
			exitCode: 0,
		}));

		const ctx = makeCtx();
		let warningLogged = false;
		ctx.logger.warn = (msg: string) => {
			if (msg.includes("Duplicate tool-use ID")) {
				warningLogged = true;
			}
		};

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Should succeed with 2 tool calls despite duplicates
		expect(result.toolCallsMade).toBe(2);
		expect(result.error).toBeUndefined();
		// Warning should have been logged
		expect(warningLogged).toBe(true);
	});

	it("handles 3+ duplicate tool-use IDs correctly (ordering guarantee)", async () => {
		const mockBackend = new MockLLMBackend();

		// Mock backend that yields three tool calls all with the same ID "search"
		mockBackend.pushResponse(async function* () {
			yield {
				type: "tool_use_start" as const,
				id: "search",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "search",
				partial_json: '{"q":"first"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "search",
			};
			yield {
				type: "tool_use_start" as const,
				id: "search",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "search",
				partial_json: '{"q":"second"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "search",
			};
			yield {
				type: "tool_use_start" as const,
				id: "search",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "search",
				partial_json: '{"q":"third"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "search",
			};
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
		});

		// Mock the tool execution to always succeed
		const mockBash = createMockSandbox((_cmd) => ({
			stdout: JSON.stringify({ result: "success" }),
			stderr: "",
			exitCode: 0,
		}));

		const ctx = makeCtx();
		let warningCount = 0;
		ctx.logger.warn = (msg: string) => {
			if (msg.includes("Duplicate tool-use ID")) {
				warningCount++;
			}
		};

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Should succeed with 3 tool calls despite duplicates
		expect(result.toolCallsMade).toBe(3);
		expect(result.error).toBeUndefined();
		// Warning should have been logged exactly 2 times (once per duplicate detected)
		// First occurrence is not a duplicate, second and third are duplicates
		expect(warningCount).toBe(2);
	});

	it("Anthropic native tool IDs are passed through unchanged (AC6.3)", async () => {
		const mockBackend = new MockLLMBackend();

		// Simulate Anthropic native IDs (toolu_*)
		mockBackend.pushResponse(async function* () {
			yield {
				type: "tool_use_start" as const,
				id: "toolu_01",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "toolu_01",
				partial_json: '{"q":"foo"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "toolu_01",
			};
			yield {
				type: "tool_use_start" as const,
				id: "toolu_02",
				name: "search",
			};
			yield {
				type: "tool_use_args" as const,
				id: "toolu_02",
				partial_json: '{"q":"bar"}',
			};
			yield {
				type: "tool_use_end" as const,
				id: "toolu_02",
			};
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
		});

		const mockBash = createMockSandbox((_cmd) => ({
			stdout: JSON.stringify({ result: "success" }),
			stderr: "",
			exitCode: 0,
		}));

		const ctx = makeCtx();
		let warningLogged = false;
		ctx.logger.warn = (msg: string) => {
			if (msg.includes("Duplicate tool-use ID")) {
				warningLogged = true;
			}
		};

		const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
			threadId,
			userId: "test-user",
		});

		const result = await agentLoop.run();

		// Native IDs should pass through unchanged, no warning needed
		expect(result.toolCallsMade).toBe(2);
		expect(result.error).toBeUndefined();
		expect(warningLogged).toBe(false);
	});

	it("includes developer message with volatile context in messages", async () => {
		const localThreadId = randomUUID();
		const ctx = makeCtx();
		const backend = new CaptureParamsBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");

		const agentLoop = new MainAgentLoop(ctx, createMockSandbox(), router, {
			threadId: localThreadId,
			userId: "test-user",
			modelId: "test-model",
		});

		await agentLoop.run();

		expect(backend.capturedParams.length).toBeGreaterThan(0);
		const params = backend.capturedParams[0];
		// messages should include a developer message with volatile context
		const developerMsg = params.messages.find((m: any) => m.role === "developer");
		expect(developerMsg).toBeDefined();
		expect(typeof developerMsg?.content).toBe("string");
		// Developer message should contain thread ID (per-thread varying content)
		expect(developerMsg?.content).toContain(localThreadId);
		// system_suffix should no longer be passed
		expect(params.system_suffix).toBeUndefined();
	});

	it("forces think on the actual local backend request after ten think-free tool calls", async () => {
		const localThreadId = randomUUID();
		const ctx = makeCtx();
		const backend = new CaptureParamsBackend();
		const backendId = "tool-mode-model";
		const router = new ModelRouter(
			new Map([[backendId, backend]]),
			backendId,
			undefined,
			new Map([
				[
					backendId,
					{
						id: backendId,
						provider: "bedrock-mantle",
						provider_mode: "openai_responses",
						model: "openai.gpt-5.6-sol",
						thinking: { type: "tool" },
					} as BackendConfig,
				],
			]),
		);

		for (let i = 0; i < 10; i++) {
			const createdAt = new Date(Date.now() - (10 - i) * 1000).toISOString();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"tool_call",
					JSON.stringify([{ type: "tool_use", id: `call_${i}`, name: "query", input: {} }]),
					backendId,
					null,
					createdAt,
					createdAt,
					"local",
					0,
				],
			);
		}

		const agentLoop = new MainAgentLoop(ctx, createMockSandbox(), router, {
			threadId: localThreadId,
			userId: "test-user",
			modelId: backendId,
		});

		await agentLoop.run();

		expect(backend.capturedParams).toHaveLength(1);
		expect(backend.capturedParams[0].tool_choice).toEqual({ type: "tool", toolName: "think" });
		expect(backend.capturedParams[0].tools?.map((tool) => tool.function.name)).toContain("think");
	});

	describe("context_debug freshness per turn", () => {
		it("should update context_debug actualTotalTokens for each turn in a multi-turn loop", async () => {
			const mockBackend = new MockLLMBackend();

			// First call: tool use (input_tokens = 100)
			mockBackend.pushResponse(async function* () {
				yield { type: "tool_use_start" as const, id: "t-cd1", name: "bash" };
				yield {
					type: "tool_use_args" as const,
					id: "t-cd1",
					partial_json: '{"command":"echo test"}',
				};
				yield { type: "tool_use_end" as const, id: "t-cd1" };
				yield {
					type: "done" as const,
					usage: {
						input_tokens: 100,
						output_tokens: 15,
						cache_write_tokens: null,
						cache_read_tokens: null,
						estimated: false,
					},
				};
			});

			// Second call: text response (input_tokens = 500 — context grew)
			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "All done." };
				yield {
					type: "done" as const,
					usage: {
						input_tokens: 500,
						output_tokens: 10,
						cache_write_tokens: null,
						cache_read_tokens: null,
						estimated: false,
					},
				};
			});

			const mockBash = createMockSandbox(() => ({
				stdout: "test output",
				stderr: "",
				exitCode: 0,
			}));
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			// Query the turns table for context_debug. Ordering by rowid
			// gives us insertion order — turn ids are UUIDs now, so id ASC
			// isn't meaningful, and created_at can tie at ms resolution.
			const turns = db
				.query(
					"SELECT id, tokens_in, context_debug FROM turns WHERE thread_id = ? ORDER BY rowid ASC",
				)
				.all(threadId) as Array<{
				id: string;
				tokens_in: number;
				context_debug: string | null;
			}>;

			expect(turns.length).toBe(2);

			// Both turns should have context_debug
			expect(turns[0].context_debug).not.toBeNull();
			expect(turns[1].context_debug).not.toBeNull();

			const debug1 = JSON.parse(turns[0].context_debug ?? "{}") as {
				totalEstimated: number;
				actualTotalTokens?: number;
			};
			const debug2 = JSON.parse(turns[1].context_debug ?? "{}") as {
				totalEstimated: number;
				actualTotalTokens?: number;
			};

			// Per-turn freshness invariant: each turn's snapshot must reflect
			// its OWN LLM-reported usage, not be stale from a prior turn's
			// applyActualUsage call. Turn 1 saw input_tokens=100; turn 2 saw
			// input_tokens=500. actualTotalTokens carries that LLM-reported
			// number (totalEstimated stays as the tiktoken pre-LLM estimate
			// and is shared across turns of the same assembly).
			expect(debug1.actualTotalTokens).toBe(100);
			expect(debug2.actualTotalTokens).toBe(500);
			expect(debug2.actualTotalTokens).not.toBe(debug1.actualTotalTokens);
		});

		it("computes actualTotalTokens as input + cache_read + cache_write (the on-wire prompt size)", async () => {
			// Wire contract for `actualTotalTokens`: it represents the FULL
			// on-wire prompt token count (so the inflation EMA's ratio of
			// agent-side tiktoken estimate vs LLM-tokenizer truth reflects
			// only tokenizer drift, not cache accounting).
			//
			// The bridge's `extractUsage` reads `inputTokenDetails.noCacheTokens`
			// from the AI SDK v6 totalUsage shape (verified live against
			// `@ai-sdk/amazon-bedrock@4.0.96` — the structured `inputTokens`
			// scalar is the SUMMED total, but the noCacheTokens field is the
			// non-cached portion that's actually billed at the full input
			// rate). So `chunk.usage.input_tokens` post-bridge is the
			// non-cached scalar; the agent loop must add cache reads + writes
			// back here to recover the true wire size for inflation purposes.
			//
			// This test previously pinned the OLD broken contract — back
			// when the bridge accidentally read the AI SDK's summed scalar
			// and the agent loop avoided adding cache fields back. The bridge
			// is fixed; this contract reverses to "DO sum them back."
			const mockBackend = new MockLLMBackend();

			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "ok" };
				yield {
					type: "done" as const,
					usage: {
						input_tokens: 200_000, // non-cached portion (from noCacheTokens)
						output_tokens: 50,
						cache_write_tokens: 180_000,
						cache_read_tokens: 0,
						estimated: false,
					},
				};
			});

			const ctx = makeCtx();
			const agentLoop = new MainAgentLoop(
				ctx,
				createMockSandbox(() => ({ stdout: "", stderr: "", exitCode: 0 })),
				createMockRouter(mockBackend),
				{ threadId, userId: "test-user" },
			);

			await agentLoop.run();

			const turn = db
				.query("SELECT context_debug FROM turns WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1")
				.get(threadId) as { context_debug: string | null };

			const debug = JSON.parse(turn.context_debug ?? "{}") as {
				actualTotalTokens?: number;
			};

			// MUST be 380_000 — the full wire size (input + cR + cW) that
			// the LLM actually saw on the prompt, because the inflation EMA
			// compares this against the agent's tiktoken estimate of the
			// FULL prompt.
			expect(debug.actualTotalTokens).toBe(380_000);
		});
	});

	describe("spoke node (no local backends)", () => {
		function createEmptyRouter(): ModelRouter {
			return new ModelRouter(new Map(), "");
		}

		function insertRemoteHost(siteId: string) {
			const now = new Date().toISOString();
			db.run(
				`INSERT OR REPLACE INTO hosts
				 (site_id, host_name, sync_url, models, mcp_tools, platforms, work_spool_capable, online_at, modified_at, deleted)
				 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0)`,
				[
					siteId,
					"remote-hub",
					"http://hub:3000",
					JSON.stringify([
						{
							id: "claude-opus",
							capabilities: {
								max_context: 200000,
								streaming: true,
								tool_use: true,
								system_prompt: true,
							},
						},
					]),
					null,
					null,
					now,
					now,
				],
			);
		}

		it("should not crash on context window calculation when model resolves to remote", async () => {
			// On a spoke with no local backends, getDefault() throws.
			// The context window calculation must use remote host capabilities instead.
			const remoteSiteId = `remote-site-${randomUUID().slice(0, 8)}`;
			insertRemoteHost(remoteSiteId);

			const controller = new AbortController();
			// Abort after short delay — gives the loop time to pass context assembly
			// but aborts before relay stream timeout (which would take 120s)
			setTimeout(() => controller.abort(), 10);

			const agentLoop = new MainAgentLoop(makeCtx(), createMockSandbox(), createEmptyRouter(), {
				threadId,
				userId: "test-user",
				abortSignal: controller.signal,
			});

			// This should NOT throw — previously crashed with "Default backend not found"
			const result = await agentLoop.run();
			expect(result.error).toBeUndefined();
		});

		it("delegates summary extraction over the relay when no local backend but model resolves cluster-wide", async () => {
			// On a backendless spoke, extraction acquires its backend through cluster-wide
			// resolution. With a remote host advertising the model, resolution returns a relay
			// backend and extraction delegates (fire-and-forget) rather than skipping. The loop
			// must complete without throwing and must NOT log the skip.
			const remoteSiteId = `remote-site-${randomUUID().slice(0, 8)}`;
			insertRemoteHost(remoteSiteId);

			const controller = new AbortController();
			setTimeout(() => controller.abort(), 10);

			const ctx = makeCtx();
			const infos: string[] = [];
			ctx.logger.info = (msg: string) => {
				infos.push(msg);
			};

			const agentLoop = new MainAgentLoop(ctx, createMockSandbox(), createEmptyRouter(), {
				threadId,
				userId: "test-user",
				abortSignal: controller.signal,
			});

			// Should complete without throwing — delegates extraction over the relay
			const result = await agentLoop.run();
			expect(result.error).toBeUndefined();
			// The skip path is for unresolvable models only; it must NOT fire here.
			expect(infos.some((m) => m.includes("Skipping summary extraction"))).toBe(false);
		});
	});

	describe("cooperative cancellation (shouldYield)", () => {
		it("finishes and persists an in-flight tool call before yielding to a queued message", async () => {
			const backend = new MockLLMBackend();
			backend.setToolThenTextResponse("tool-1", "bash", { command: "query SELECT 1" }, "Done!");

			const sandbox = createMockSandbox();
			const loop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(backend), {
				threadId,
				userId: "test-user",
				// Simulate a message arriving while the tool executes. The round must
				// persist its result before the next yield check sees the queued work.
				shouldYield: () => sandbox.calls.length > 0,
			});

			const result = await loop.run();

			expect(sandbox.calls).toHaveLength(1);
			expect(result.yielded).toBe(true);
			expect(result.error).toBeUndefined();
			expect(backend.getCallCount()).toBe(1);

			const toolMessages = db
				.query("SELECT role FROM messages WHERE thread_id = ? ORDER BY created_at ASC")
				.all(threadId) as Array<{ role: string }>;
			expect(toolMessages.map((message) => message.role)).toEqual(["tool_call", "tool_result"]);
		});

		it("yields during LLM streaming when shouldYield returns true", async () => {
			const backend = new MockLLMBackend();

			// LLM will produce a text response (slow streaming simulated by multiple chunks)
			backend.pushResponse(async function* () {
				yield { type: "text" as const, content: "Starting to " };
				yield { type: "text" as const, content: "respond to " };
				yield { type: "text" as const, content: "the user..." };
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
			});

			const sandbox = createMockSandbox();

			// shouldYield returns true after first chunk — simulates new message arriving mid-stream
			let chunksSeen = 0;
			const originalChat = backend.chat.bind(backend);
			backend.chat = async function* (...args: [ChatParams]) {
				for await (const chunk of originalChat(...args)) {
					if (chunk.type === "text") chunksSeen++;
					yield chunk;
				}
			};

			const loop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(backend), {
				threadId,
				userId: "test-user",
				shouldYield: () => chunksSeen >= 2, // yield after 2 text chunks
			});

			const result = await loop.run();

			// Loop should have yielded
			expect(result.yielded).toBe(true);
			// No error — yield is not an error condition
			expect(result.error).toBeUndefined();
		});

		it("#737: a yield after streamed thinking is not reported as an empty stream", async () => {
			const backend = new MockLLMBackend();
			backend.pushResponse(async function* () {
				yield { type: "thinking" as const, content: "Reading the " };
				yield { type: "thinking" as const, content: "notification..." };
				yield { type: "thinking" as const, content: " still thinking" };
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
			});
			let chunksSeen = 0;
			const originalChat = backend.chat.bind(backend);
			backend.chat = async function* (...args: [ChatParams]) {
				for await (const chunk of originalChat(...args)) {
					if (chunk.type === "thinking") chunksSeen++;
					yield chunk;
				}
			};

			const loop = new MainAgentLoop(makeCtx(), createMockSandbox(), createMockRouter(backend), {
				threadId,
				userId: "test-user",
				// A second notification lands while the model is still thinking.
				shouldYield: () => chunksSeen >= 2,
			});

			const result = await loop.run();

			expect(result.yielded).toBe(true);
			expect(result.error).toBeUndefined();
			expect(backend.getCallCount()).toBe(1);
			const notices = db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'developer'")
				.all(threadId) as Array<{ content: string }>;
			expect(notices.filter((n) => n.content.startsWith("[System]"))).toEqual([]);
		});

		it("sets yielded=false on normal completion", async () => {
			const backend = new MockLLMBackend();
			backend.setTextResponse("Normal response");

			const sandbox = createMockSandbox();

			const loop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(backend), {
				threadId,
				userId: "test-user",
				shouldYield: () => false,
			});

			const result = await loop.run();

			expect(result.yielded).toBeUndefined(); // not set or false
			expect(result.error).toBeUndefined();
		});

		it("does not interfere when shouldYield always returns false", async () => {
			const backend = new MockLLMBackend();
			backend.setToolThenTextResponse("tool-1", "bash", { command: "query SELECT 1" }, "Done!");

			const sandbox = createMockSandbox();

			const loop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(backend), {
				threadId,
				userId: "test-user",
				shouldYield: () => false,
			});

			await loop.run();

			// Normal execution: tool was called, final text produced
			expect(sandbox.calls.length).toBeGreaterThanOrEqual(1);
			expect(backend.getCallCount()).toBe(2); // tool_call turn + final text turn
		});

		it("persists messages with siteId as host_origin, not hostName", async () => {
			// After this fix, host_origin should be the stable site_id (survives
			// container restarts) rather than the ephemeral hostname.
			const mockBackend = new MockLLMBackend();
			mockBackend.setTextResponse("Hello from stable origin.");

			const mockBash = createMockSandbox();
			const ctx = makeCtx();
			// ctx has hostName: "test-host" and siteId: "test-site-id"

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			const msgs = db
				.query("SELECT host_origin FROM messages WHERE thread_id = ?")
				.all(threadId) as Array<{ host_origin: string }>;

			expect(msgs.length).toBeGreaterThan(0);
			for (const msg of msgs) {
				// Must be site_id, NOT hostname
				expect(msg.host_origin).toBe("test-site-id");
				expect(msg.host_origin).not.toBe("test-host");
			}
		});
	});

	describe("unparseable tool-call arguments (#307)", () => {
		function toolTurn(id: string, args: string, finishReason: "tool-calls" | "length") {
			return async function* () {
				yield { type: "tool_use_start" as const, id, name: "bash" };
				yield { type: "tool_use_args" as const, id, partial_json: args };
				yield { type: "tool_use_end" as const, id };
				yield {
					type: "done" as const,
					usage: {
						input_tokens: 10,
						output_tokens: 15,
						cache_write_tokens: null,
						cache_read_tokens: null,
						estimated: false,
					},
					finish_reason: finishReason,
				};
			};
		}
		function toolResults(): string[] {
			return (
				db
					.query(
						"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY created_at",
					)
					.all(threadId) as Array<{ content: string }>
			).map((row) => row.content);
		}

		it("reports invalid JSON on a normal finish, does not execute it, and runs the valid retry once", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.pushResponse(toolTurn("bad-1", '{"command":"echo hi",}', "tool-calls"));
			mockBackend.pushResponse(toolTurn("good-1", '{"command":"echo hi"}', "tool-calls"));
			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "Done." };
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
			});
			const sandbox = createMockSandbox();
			const agentLoop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});
			const result = await agentLoop.run();

			expect(result.error).toBeUndefined();
			expect(sandbox.calls).toEqual(["echo hi"]);
			const results = toolResults();
			expect(results).toHaveLength(2);
			expect(results[0]).toContain("not valid JSON");
			expect(results[0]).toContain("finish_reason=tool-calls");
			expect(results[0]).not.toContain("max_tokens");
			expect(results[0]).not.toContain("echo hi");
			expect(results[1]).toContain("mock output");
		});

		it("reports truncation only when the response stopped on a length limit", async () => {
			const mockBackend = new MockLLMBackend();
			mockBackend.pushResponse(toolTurn("cut-1", '{"command":"echo h', "length"));
			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "Done." };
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
			});
			const sandbox = createMockSandbox();
			const agentLoop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});
			await agentLoop.run();

			expect(sandbox.calls).toEqual([]);
			const [first] = toolResults();
			expect(first).toContain("truncated");
			expect(first).toContain("finish_reason=length");
		});

		it("keeps the repeated-invalid-call guard for malformed JSON on a normal finish", async () => {
			const mockBackend = new MockLLMBackend();
			for (let i = 0; i < MAX_CONSECUTIVE_TRUNCATED_TURNS + 3; i++) {
				mockBackend.pushResponse(toolTurn(`bad-${i}`, '{"command":"echo hi",}', "tool-calls"));
			}
			const sandbox = createMockSandbox();
			const agentLoop = new MainAgentLoop(makeCtx(), sandbox, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});
			await agentLoop.run();

			expect(mockBackend.getCallCount()).toBe(MAX_CONSECUTIVE_TRUNCATED_TURNS);
			expect(sandbox.calls).toEqual([]);
			const notices = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%unparseable \"bash\" tool-call arguments%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(notices).toHaveLength(1);
		});
	});

	describe("duplicate tool-call circuit breaker", () => {
		it("aborts when the same tool call repeats MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS times", async () => {
			const mockBackend = new MockLLMBackend();
			// Push more identical, well-formed (non-truncated) tool_use turns than
			// the threshold. Each turn issues the byte-identical bash call; the loop
			// executes it, re-prompts, and pulls the next identical response. This
			// reproduces an observed synthesis spin: 20+ identical delta-check
			// queries that all PARSED CLEANLY — the truncation breaker cannot see
			// them. Without the duplicate breaker the loop runs every pushed turn.
			const overshoot = MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS + 3;
			for (let i = 0; i < overshoot; i++) {
				mockBackend.pushResponse(async function* () {
					yield { type: "tool_use_start" as const, id: `dup-${i}`, name: "bash" };
					yield {
						type: "tool_use_args" as const,
						id: `dup-${i}`,
						partial_json: JSON.stringify({ command: "echo spin" }),
					};
					yield { type: "tool_use_end" as const, id: `dup-${i}` };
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
			}

			const mockBash = createMockSandbox();
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			const result = await agentLoop.run();

			// The loop must short-circuit at the threshold, not consume every
			// pushed response. The breaker fires before executing the Nth call.
			expect(mockBackend.getCallCount()).toBe(MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS);

			// An abort notice must have been persisted explaining the duplicate loop.
			const notices = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%identical tool call%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(notices.length).toBe(1);
			expect(notices[0].content).toContain("Agent loop aborted");

			// One corrective nudge reached the model before the hard abort (#600).
			const nudges = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '[Loop guard] You have issued the same%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(nudges.length).toBe(1);
			expect(nudges[0].content).toContain("task");

			// The abort is surfaced to the user as a visible alert, not abandoned silently.
			const alerts = db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'alert'")
				.all(threadId) as Array<{ content: string }>;
			const abortAlert = alerts.find((a) => a.content.startsWith("[Agent loop guard] duplicate"));
			expect(abortAlert?.content).toContain('"bash"');
			expect(abortAlert?.content).toContain("send a message to continue");
			expect(result).toHaveProperty("messagesCreated");
		});

		it("does NOT abort when consecutive tool calls differ (real progress)", async () => {
			const mockBackend = new MockLLMBackend();
			// Distinct args every turn — healthy work that makes progress. Each call
			// is a different bash command, so the signature changes turn-over-turn
			// and the duplicate counter never accumulates.
			const turns = MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS + 3;
			for (let i = 0; i < turns; i++) {
				mockBackend.pushResponse(async function* () {
					yield { type: "tool_use_start" as const, id: `prog-${i}`, name: "bash" };
					yield {
						type: "tool_use_args" as const,
						id: `prog-${i}`,
						partial_json: JSON.stringify({ command: `echo step-${i}` }),
					};
					yield { type: "tool_use_end" as const, id: `prog-${i}` };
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
			}
			// Final turn: plain text so the loop ends naturally.
			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "All distinct, done." };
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
			});

			const mockBash = createMockSandbox();
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			// No abort notice — distinct calls are healthy progress.
			const notices = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%identical tool call%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(notices.length).toBe(0);
		});

		it("recovers after the duplicate-call nudge when the model changes course", async () => {
			const mockBackend = new MockLLMBackend();
			const usage = {
				input_tokens: 10,
				output_tokens: 15,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			};
			for (let i = 0; i < 6; i++) {
				mockBackend.pushResponse(async function* () {
					yield { type: "tool_use_start" as const, id: `poll-${i}`, name: "bash" };
					yield {
						type: "tool_use_args" as const,
						id: `poll-${i}`,
						partial_json: JSON.stringify({ command: "echo poll" }),
					};
					yield { type: "tool_use_end" as const, id: `poll-${i}` };
					yield { type: "done" as const, usage };
				});
			}
			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "Still waiting; checking back later." };
				yield { type: "done" as const, usage };
			});

			const agentLoop = new MainAgentLoop(
				makeCtx(),
				createMockSandbox(),
				createMockRouter(mockBackend),
				{ threadId, userId: "test-user" },
			);
			const result = await agentLoop.run();

			expect(result.error).toBeUndefined();
			expect(mockBackend.getCallCount()).toBe(7);
			const nudges = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '[Loop guard] You have issued the same%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(nudges.length).toBe(1);
			const aborts = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND content LIKE '%Agent loop aborted%'",
				)
				.all(threadId);
			expect(aborts.length).toBe(0);
		});
	});

	describe("error-result circuit breaker", () => {
		it("aborts when consecutive turns return the byte-identical error despite varying args", async () => {
			const mockBackend = new MockLLMBackend();
			// Reproduces an observed connector-name-contamination spin: the model
			// emitted ~26 tool calls under a CONSTANT tool name
			// with DIFFERENT args each turn. The args differ, so the byte-identical
			// CALL-signature breaker (MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS) keeps
			// resetting and never fires. But every call returns the byte-identical
			// error (an unknown-tool / validation error that does not echo the args),
			// so the ERROR-signature breaker must catch it.
			const overshoot = MAX_CONSECUTIVE_ERROR_TOOL_CALLS + 3;
			for (let i = 0; i < overshoot; i++) {
				mockBackend.pushResponse(async function* () {
					yield { type: "tool_use_start" as const, id: `err-${i}`, name: "nonexistent_tool_xyz" };
					yield {
						type: "tool_use_args" as const,
						id: `err-${i}`,
						// Distinct args every turn → distinct call signature → the
						// duplicate-call breaker never accumulates.
						partial_json: JSON.stringify({ attempt: i, payload: `variant-${i}` }),
					};
					yield { type: "tool_use_end" as const, id: `err-${i}` };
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
			}

			const mockBash = createMockSandbox();
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			// The loop short-circuits at the threshold — it does NOT consume every
			// pushed response. The breaker fires after executing (and seeing the
			// identical error from) the Nth call.
			expect(mockBackend.getCallCount()).toBe(MAX_CONSECUTIVE_ERROR_TOOL_CALLS);

			// An abort notice must have been persisted explaining the identical-error loop.
			const aborts = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%identical error%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(aborts.length).toBe(1);
			expect(aborts[0].content).toContain("Agent loop aborted");

			// A single corrective nudge must have fired earlier (at ERROR_SIGNATURE_NUDGE_AT),
			// trying to un-stick the model before the harder abort.
			const nudges = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%same error%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(nudges.length).toBe(1);
			expect(ERROR_SIGNATURE_NUDGE_AT).toBeLessThan(MAX_CONSECUTIVE_ERROR_TOOL_CALLS);
		});

		it("aborts cross-tool routing-error loops earlier than the generic error breaker", async () => {
			const mockBackend = new MockLLMBackend();
			// Reproduces an observed connector-vs-skill spin: the model calls
			// `connector` with `action: "activate"` (a `skill` action) over and over.
			// suggestCorrectTool names `skill` from turn 1, but the model ignores it.
			// The routing-error fuse must abort at MAX_CONSECUTIVE_ROUTING_ERROR_TOOL_CALLS
			// instead of letting the loop run to the generic 12-turn breaker.
			const overshoot = MAX_CONSECUTIVE_ROUTING_ERROR_TOOL_CALLS + 3;
			for (let i = 0; i < overshoot; i++) {
				mockBackend.pushResponse(async function* () {
					yield { type: "tool_use_start" as const, id: `rerr-${i}`, name: "connector" };
					yield {
						type: "tool_use_args" as const,
						id: `rerr-${i}`,
						partial_json: JSON.stringify({ action: "activate" }),
					};
					yield { type: "tool_use_end" as const, id: `rerr-${i}` };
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
			}

			const toolRegistry = new Map<string, RegisteredTool>([
				[
					"connector",
					{
						kind: "builtin",
						toolDefinition: {
							type: "function",
							function: {
								name: "connector",
								description: "Platform connector dispatcher",
								parameters: zodToToolParams(
									z.object({
										action: z.enum(["list", "channels", "attach", "detach"]),
									}),
								),
							},
						},
						execute: async () =>
							`Error: invalid parameters for "connector": action: Invalid option.`,
					},
				],
				[
					"skill",
					{
						kind: "builtin",
						toolDefinition: {
							type: "function",
							function: {
								name: "skill",
								description: "Skill manager",
								parameters: zodToToolParams(
									z.object({
										action: z.enum(["activate", "deactivate"]),
									}),
								),
							},
						},
						execute: async () => "ok",
					},
				],
			]);

			const mockBash = createMockSandbox();
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
				toolRegistry,
			});

			await agentLoop.run();

			// The routing-error fuse short-circuits at its threshold, well before
			// the generic 12-turn error breaker.
			expect(mockBackend.getCallCount()).toBe(MAX_CONSECUTIVE_ROUTING_ERROR_TOOL_CALLS);
			expect(MAX_CONSECUTIVE_ROUTING_ERROR_TOOL_CALLS).toBeLessThan(
				MAX_CONSECUTIVE_ERROR_TOOL_CALLS,
			);

			const aborts = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%cross-tool routing%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(aborts.length).toBe(1);
			expect(aborts[0].content).toContain("Agent loop aborted");
			expect(aborts[0].content).toContain("skill");
		});

		it("does NOT abort when the error differs each turn (progress through distinct failures)", async () => {
			const mockBackend = new MockLLMBackend();
			// Vary the tool NAME each turn → the unknown-tool error embeds the name →
			// the error signature changes turn-over-turn and the counter never
			// accumulates. Healthy "trying different things" behaviour.
			const turns = MAX_CONSECUTIVE_ERROR_TOOL_CALLS + 3;
			for (let i = 0; i < turns; i++) {
				mockBackend.pushResponse(async function* () {
					yield { type: "tool_use_start" as const, id: `diff-${i}`, name: `nonexistent_${i}` };
					yield {
						type: "tool_use_args" as const,
						id: `diff-${i}`,
						partial_json: JSON.stringify({ attempt: i }),
					};
					yield { type: "tool_use_end" as const, id: `diff-${i}` };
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
			}
			// Final turn: plain text so the loop ends naturally.
			mockBackend.pushResponse(async function* () {
				yield { type: "text" as const, content: "Tried distinct tools, done." };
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
			});

			const mockBash = createMockSandbox();
			const ctx = makeCtx();

			const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
				threadId,
				userId: "test-user",
			});

			await agentLoop.run();

			// No abort — distinct errors are not a spin.
			const aborts = db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%identical error%'",
				)
				.all(threadId) as Array<{ content: string }>;
			expect(aborts.length).toBe(0);
		});

		describe("thinking persistence on final response", () => {
			it("persists thinking blocks as ContentBlock[] JSON in RESPONSE_PERSIST", async () => {
				const mockBackend = new MockLLMBackend();
				mockBackend.pushResponse(async function* () {
					yield { type: "thinking" as const, content: "Let me reason about this." };
					yield { type: "text" as const, content: "The answer is 42." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 20,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "stop" as const,
					};
				});

				const mockBash = createMockSandbox();
				const ctx = makeCtx();

				const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
					threadId,
					userId: "test-user",
				});

				await agentLoop.run();

				const msgs = db
					.query("SELECT role, content FROM messages WHERE thread_id = ? AND role = 'assistant'")
					.all(threadId) as Array<{ role: string; content: string }>;

				expect(msgs.length).toBe(1);
				const blocks = JSON.parse(msgs[0].content);
				expect(Array.isArray(blocks)).toBe(true);
				expect(blocks.length).toBe(2);
				expect(blocks[0].type).toBe("thinking");
				expect(blocks[0].thinking).toBe("Let me reason about this.");
				expect(blocks[1].type).toBe("text");
				expect(blocks[1].text).toBe("The answer is 42.");
			});

			it("#340: retries an encrypted-thinking-only turn cut off at finish_reason=length", async () => {
				const mockBackend = new MockLLMBackend();
				mockBackend.pushResponse(async function* () {
					yield {
						type: "thinking" as const,
						content: "",
						reasoning_encrypted_content: "f9/3/+f57/".repeat(500),
					};
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 64000,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "length" as const,
					};
				});
				mockBackend.pushResponse(async function* () {
					yield { type: "text" as const, content: "Recovered." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 64000,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "stop" as const,
					};
				});
				const agentLoop = new MainAgentLoop(
					makeCtx(),
					createMockSandbox(),
					createMockRouter(mockBackend),
					{
						threadId,
						userId: "test-user",
					},
				);
				const result = await agentLoop.run();
				expect(mockBackend.getCallCount()).toBe(2);
				expect(result.error).toBeUndefined();
				const assistant = db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant'")
					.all(threadId) as Array<{ content: string }>;
				expect(assistant.map((m) => m.content)).toEqual(["Recovered."]);
			});

			it("#340: retries a length-truncated text turn that forges a block array, never persisting it", async () => {
				const forged = `[{"type":"thinking","thinking":"","reasoning_encrypted_content":"${"f9/3/+f57/".repeat(500)}`;
				const mockBackend = new MockLLMBackend();
				for (let i = 0; i < 3; i++) {
					mockBackend.pushResponse(async function* () {
						yield { type: "text" as const, content: forged };
						yield {
							type: "done" as const,
							usage: {
								input_tokens: 10,
								output_tokens: 64000,
								cache_write_tokens: null,
								cache_read_tokens: null,
								estimated: false,
							},
							finish_reason: "length" as const,
						};
					});
				}
				const agentLoop = new MainAgentLoop(
					makeCtx(),
					createMockSandbox(),
					createMockRouter(mockBackend),
					{
						threadId,
						userId: "test-user",
					},
				);
				const result = await agentLoop.run();
				// Initial attempt + 2 degenerate retries, then a terminal error.
				expect(mockBackend.getCallCount()).toBe(3);
				expect(result.error).toContain("no actionable output");
				const assistant = db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant'")
					.all(threadId);
				expect(assistant).toHaveLength(0);
			});

			it("#340: persists `[`-prefixed plain text as a valid JSON block array", async () => {
				const text = "[1] first point\n[2] second point";
				const mockBackend = new MockLLMBackend();
				mockBackend.pushResponse(async function* () {
					yield { type: "text" as const, content: text };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 64000,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "stop" as const,
					};
				});
				const agentLoop = new MainAgentLoop(
					makeCtx(),
					createMockSandbox(),
					createMockRouter(mockBackend),
					{
						threadId,
						userId: "test-user",
					},
				);
				await agentLoop.run();
				const row = db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant'")
					.get(threadId) as { content: string };
				expect(JSON.parse(row.content)).toEqual([{ type: "text", text }]);
			});

			it("does NOT silently persist a thinking-only turn — notifies and retries", async () => {
				// A turn that emits only thinking and then stops (no text, no tool
				// call) is degenerate: the model was cut off mid-reasoning (dropped
				// stream or output-budget truncation). The loop must NOT silently
				// persist it as a final response (the old behavior, which let dropped
				// streams masquerade as completed turns). Instead it injects a
				// developer notification and retries; here the retry produces a real
				// answer.
				const mockBackend = new MockLLMBackend();
				mockBackend.pushResponse(async function* () {
					yield { type: "thinking" as const, content: "Deep in thought..." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 20,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "stop" as const,
					};
				});
				mockBackend.pushResponse(async function* () {
					yield { type: "text" as const, content: "The answer is 42." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 10,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "stop" as const,
					};
				});

				const mockBash = createMockSandbox();
				const ctx = makeCtx();

				const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
					threadId,
					userId: "test-user",
				});

				const result = await agentLoop.run();

				// The degenerate turn was retried, not accepted as final.
				expect(mockBackend.getCallCount()).toBe(2);
				expect(result.error).toBeUndefined();

				// A developer notification was persisted for the model to read.
				const devMsgs = db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'developer'")
					.all(threadId) as Array<{ content: string }>;
				expect(devMsgs.some((m) => m.content.includes("no answer or tool call"))).toBe(true);

				// The final assistant message is the retry's real answer — no
				// thinking-only sentinel persisted. A text-only response (no thinking)
				// persists as a plain string, not a JSON content-block array.
				const assistantMsgs = db
					.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant'")
					.all(threadId) as Array<{ content: string }>;
				expect(assistantMsgs.length).toBe(1);
				expect(assistantMsgs[0].content).toBe("The answer is 42.");
			});
		});

		describe("output token limit during thinking", () => {
			it("notifies and retries when finishReason is 'length' during thinking", async () => {
				const mockBackend = new MockLLMBackend();
				// First call: thinking only, hit length limit
				mockBackend.pushResponse(async function* () {
					yield { type: "thinking" as const, content: "I need to think about..." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 16384,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "length" as const,
					};
				});
				// Second call: thinking + text, succeeds
				mockBackend.pushResponse(async function* () {
					yield { type: "thinking" as const, content: "Now I have enough budget to finish." };
					yield { type: "text" as const, content: "Here is the answer." };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 10,
							output_tokens: 100,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "stop" as const,
					};
				});

				const mockBash = createMockSandbox();
				const ctx = makeCtx();

				const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
					threadId,
					userId: "test-user",
				});

				const result = await agentLoop.run();

				// Should have called the backend twice (retry + success)
				expect(mockBackend.getCallCount()).toBe(2);
				expect(result.error).toBeUndefined();

				// Final persisted message should have thinking + text from the retry
				const msgs = db
					.query("SELECT role, content FROM messages WHERE thread_id = ? AND role = 'assistant'")
					.all(threadId) as Array<{ role: string; content: string }>;

				expect(msgs.length).toBe(1);
				const blocks = JSON.parse(msgs[0].content);
				expect(blocks[0].type).toBe("thinking");
				expect(blocks[0].thinking).toBe("Now I have enough budget to finish.");
				expect(blocks[1].type).toBe("text");
				expect(blocks[1].text).toBe("Here is the answer.");
			});

			it("does not retry indefinitely — gives up after MAX_DEGENERATE_RETRIES", async () => {
				const mockBackend = new MockLLMBackend();
				// All calls hit length limit
				for (let i = 0; i < 5; i++) {
					mockBackend.pushResponse(async function* () {
						yield { type: "thinking" as const, content: `Attempt ${i}` };
						yield {
							type: "done" as const,
							usage: {
								input_tokens: 10,
								output_tokens: 16384,
								cache_write_tokens: null,
								cache_read_tokens: null,
								estimated: false,
							},
							finish_reason: "length" as const,
						};
					});
				}

				const mockBash = createMockSandbox();
				const ctx = makeCtx();

				const agentLoop = new MainAgentLoop(ctx, mockBash, createMockRouter(mockBackend), {
					threadId,
					userId: "test-user",
				});

				await agentLoop.run();

				// Should retry MAX_DEGENERATE_RETRIES times, then exit
				// 1 initial + 2 retries = 3 total calls
				expect(mockBackend.getCallCount()).toBe(3);
			});

			it("records finishReason 'length' into context_debug when a final response is truncated", async () => {
				// The silent case: text already streamed, then the output-token
				// ceiling is hit. The thinking-retry guard does NOT fire (it
				// requires no text), so the truncated response persists — this
				// is what reaches the user as "streaming interrupted". The finish
				// reason must be queryable from turns.context_debug afterward.
				const mockBackend = new MockLLMBackend();
				mockBackend.pushResponse(async function* () {
					yield { type: "text" as const, content: "A long partial answer that got cut off" };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 17000,
							output_tokens: 4096,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
						finish_reason: "length" as const,
					};
				});

				const agentLoop = new MainAgentLoop(
					makeCtx(),
					createMockSandbox(),
					createMockRouter(mockBackend),
					{
						threadId,
						userId: "test-user",
					},
				);

				await agentLoop.run();

				// No retry: a single backend call, response persisted as-is.
				expect(mockBackend.getCallCount()).toBe(1);

				const turn = db
					.query(
						"SELECT context_debug FROM turns WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1",
					)
					.get(threadId) as { context_debug: string | null };
				expect(turn?.context_debug).toBeTruthy();
				const debug = JSON.parse(turn.context_debug as string);
				expect(debug.finishReason).toBe("length");
			});
		});
	});
});
