import Database from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { type LoopToolExecutionBatch, type ParsedResponse, traceLoopPhase } from "@bound/loop";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	type ReadableSpan,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { MainAgentLoop } from "../agent-loop";
import { insertThreadMessage } from "../agent-loop-utils";
import { AuxAgentLoop } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

const DONE = {
	type: "done" as const,
	usage: {
		input_tokens: 10,
		output_tokens: 5,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
};

class ScriptedBackend implements LLMBackend {
	constructor(private readonly script: StreamChunk[]) {}
	async *chat() {
		yield* this.script;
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

class WaitProbeLoop extends AuxAgentLoop {
	waitBudgetMs: number | null = null;
	abortNow(): void {
		this.aborted = true;
	}
	protected override resolveClientToolWaitMs(input: Record<string, unknown>): number {
		return this.waitBudgetMs ?? super.resolveClientToolWaitMs(input);
	}
	async runDeferred(call: { id: string; name: string; input: Record<string, unknown> }) {
		const frame = { messages: [] } as unknown as BoundPreparedFrame;
		const batch = {
			results: [],
			deferred: [{ toolCall: call }],
		} as unknown as LoopToolExecutionBatch;
		return this.afterToolPersistence({} as ParsedResponse, frame, batch);
	}
}

describe("loop.turn phase and wait spans (#413)", () => {
	let db: Database;
	let exporter: InMemorySpanExporter;
	let provider: TracerProvider;

	beforeAll(() => {
		exporter = new InMemorySpanExporter();
		provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		trace.setGlobalTracerProvider(provider);
		context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
	});

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		exporter.reset();
	});

	afterAll(async () => {
		await provider.shutdown();
		trace.disable();
		context.disable();
	});

	function ctx(eventBus: unknown = { on() {}, off() {}, emit() {} }): AppContext {
		return { db, logger, eventBus, hostName: "host", siteId: "site" } as unknown as AppContext;
	}

	function seedThread(): string {
		const threadId = randomUUID();
		insertThreadMessage(
			db,
			{ threadId, role: "user", content: "hello", hostOrigin: "site" },
			"site",
		);
		return threadId;
	}

	function spans(): ReadableSpan[] {
		return exporter.getFinishedSpans();
	}

	function parentId(span: ReadableSpan): string | undefined {
		return span.parentSpanContext?.spanId;
	}

	function childrenOfTurn(): string[] {
		const turns = spans().filter((s) => s.name === "loop.turn");
		expect(turns.length).toBeGreaterThan(0);
		const turnIds = new Set(turns.map((t) => t.spanContext().spanId));
		return spans()
			.filter((s) => {
				const parent = parentId(s);
				return parent !== undefined && turnIds.has(parent);
			})
			.map((s) => s.name);
	}

	it("traces record and response persistence as children of loop.turn", async () => {
		const threadId = seedThread();
		const backend = new ScriptedBackend([{ type: "text", content: "hi there" }, DONE]);
		const loop = new MainAgentLoop(
			ctx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) } as never,
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
			{ threadId, userId: "user", modelId: "test-model" },
		);

		const result = await loop.run();

		expect(result.error).toBeUndefined();
		const children = childrenOfTurn();
		expect(children).toContain("loop.record_turn");
		expect(children).toContain("loop.response_persist");
	});

	it("traces tool execution, persistence, and the post-persist decision as children of loop.turn", async () => {
		const threadId = seedThread();
		const backend = new ScriptedBackend([
			{ type: "tool_use_start", id: "call-1", name: "client_action" },
			{ type: "tool_use_args", id: "call-1", partial_json: "{}" },
			{ type: "tool_use_end", id: "call-1" },
			DONE,
		]);
		const clientTools = new Map([
			[
				"client_action",
				{
					type: "function" as const,
					function: {
						name: "client_action",
						description: "Action on client",
						parameters: { type: "object", properties: {}, required: [] },
					},
				},
			],
		]);
		const loop = new MainAgentLoop(
			ctx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) } as never,
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
			{ threadId, userId: "user", modelId: "test-model", clientTools, connectionId: "conn-1" },
		);

		await loop.run();

		const children = childrenOfTurn();
		for (const name of [
			"loop.record_turn",
			"loop.tool_execute",
			"loop.tool_post_execute",
			"loop.tool_persist",
			"loop.post_persist",
		]) {
			expect(children).toContain(name);
		}
	});

	describe("aux inline client-tool wait", () => {
		function auxLoop(bus: EventEmitter): WaitProbeLoop {
			// The aux's satellite on this host (#547); calls target it by ref.
			const now = new Date().toISOString();
			db.run(
				"INSERT OR IGNORE INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, deleted, modified_at) VALUES ('sat', 'conn-1', 'aux-thread', 'site', 'bound@host', ?, 0, ?)",
				[now, now],
			);
			return new WaitProbeLoop(
				ctx(bus),
				{} as never,
				{} as never,
				{
					threadId: "aux-thread",
					userId: "user",
					connectionId: "conn-1",
				} as never,
			);
		}

		function waitSpan(): ReadableSpan {
			const found = spans().filter((s) => s.name === "loop.client_tool_wait");
			expect(found).toHaveLength(1);
			return found[0];
		}

		it("records its budget and a timeout settle reason", async () => {
			const bus = new EventEmitter();
			const loop = auxLoop(bus);
			loop.waitBudgetMs = 50;
			bus.on("client_tool_call:created", (e: { entryId: string }) => {
				db.prepare("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?").run(
					e.entryId,
				);
			});

			await loop.runDeferred({
				id: "call-T",
				name: "boundless_read",
				input: { target: "bound@host" },
			});

			const span = waitSpan();
			expect(span.attributes["wait.timeout_ms"]).toBe(50);
			expect(span.attributes["wait.outcome"]).toBe("timeout");
		});

		it("records an aborted settle reason", async () => {
			const bus = new EventEmitter();
			const loop = auxLoop(bus);
			bus.on("client_tool_call:created", () => loop.abortNow());

			await loop.runDeferred({
				id: "call-A",
				name: "boundless_read",
				input: { target: "bound@host" },
			});

			expect(waitSpan().attributes["wait.outcome"]).toBe("aborted");
		});

		it("sizes a timed call's wait from its own timeout, not the 300s inference-length default", async () => {
			// The 300s stalls in #413 were aux client-tool waits on a silent client:
			// a boundless_bash with `timeout: 60000` still waited the full 300s floor.
			const bus = new EventEmitter();
			const loop = auxLoop(bus);
			bus.on("client_tool_call:created", () => loop.abortNow());

			await loop.runDeferred({
				id: "call-B",
				name: "boundless_bash",
				input: { target: "bound@host", command: "true", timeout: 60_000 },
			});

			expect(waitSpan().attributes["wait.timeout_ms"]).toBe(90_000);
		});

		it("accounts the inline wait beside loop.post_persist, linked back to it (#576)", async () => {
			const bus = new EventEmitter();
			const loop = auxLoop(bus);
			loop.waitBudgetMs = 40;
			bus.on("client_tool_call:created", (e: { entryId: string }) => {
				db.prepare("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?").run(
					e.entryId,
				);
			});
			const turn = trace.getTracer("test").startSpan("loop.turn");
			await context.with(trace.setSpan(context.active(), turn), () =>
				traceLoopPhase("loop.post_persist", () =>
					loop.runDeferred({
						id: "call-D",
						name: "boundless_read",
						input: { target: "bound@host" },
					}),
				),
			);
			turn.end();

			const wait = waitSpan();
			const postPersist = spans().find((s) => s.name === "loop.post_persist");
			if (!postPersist) throw new Error("expected loop.post_persist span");
			// Sibling, not child: both hang off loop.turn.
			expect(parentId(wait)).toBe(turn.spanContext().spanId);
			expect(parentId(postPersist)).toBe(turn.spanContext().spanId);
			expect(wait.attributes["loop.detached_from"]).toBe("loop.post_persist");
			expect(wait.links.map((l) => l.context.spanId)).toContain(postPersist.spanContext().spanId);
			const detached = postPersist.attributes["loop.detached_wait_ms"] as number;
			const self = postPersist.attributes["loop.self_ms"] as number;
			expect(detached).toBeGreaterThanOrEqual(35);
			expect(self).toBeGreaterThanOrEqual(0);
			const wallMs = Number(
				(BigInt(postPersist.duration[0]) * 1_000_000_000n + BigInt(postPersist.duration[1])) /
					1_000_000n,
			);
			expect(self).toBeLessThan(wallMs - 30);
		});
	});
});
