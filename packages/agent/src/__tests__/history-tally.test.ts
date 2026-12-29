/**
 * #885 (slice D of #641): one history tally for context budgeting.
 *
 * - Cold Stage 7 budget pressure counts the system prompt sent beside
 *   `messages` (persona, stable subsection, session-frozen block, suffix).
 * - A warm turn after a pressured cold turn keeps the reduced tail caps and
 *   reports `budgetPressure: true`.
 * - Warm debug sections keep the cold compression sections (ancient marker,
 *   middle digest) whose messages the warm frame still carries.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, InMemoryTurnStateStore } from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { ContextDebugInfo } from "@bound/shared";
import { countTokens } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { assembleContext, frozenClock } from "../context-assembly";

setDefaultTimeout(60_000);

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
let db: Database;
let threadId: string;
let userId: string;
let clock = 0;

function ts(): string {
	// Wall-clock based so rows inserted between turns land after the replies
	// the loop persisted at real time (an earlier stamp reads as an edit).
	clock++;
	return new Date(Date.now() + clock).toISOString();
}

function insert(id: string, role: string, content: string, toolName: string | null = null) {
	const at = ts();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, threadId, role, content, toolName, at, at],
	);
}

function filler(chars: number): string {
	let out = "";
	for (let i = 0; out.length < chars; i++) out += `w${i % 997} `;
	return out.slice(0, chars);
}

function seedCycles(prefix: string, cycles: number, bodyChars: number) {
	for (let c = 0; c < cycles; c++) {
		const callId = `${prefix}-call-${c}`;
		insert(
			`${prefix}-tc-${String(c).padStart(4, "0")}`,
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: callId, name: "bash", input: { command: `probe ${prefix} ${c}` } },
			]),
		);
		insert(
			`${prefix}-tr-${String(c).padStart(4, "0")}`,
			"tool_result",
			`Exit code: 0\n${prefix} probe ${c} ${filler(bodyChars)}`,
			callId,
		);
	}
}

class Backend implements LLMBackend {
	readonly received: ChatParams[] = [];
	constructor(
		private readonly maxContext: number,
		readonly maxOutput?: number,
	) {}
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		this.received.push({ ...params, messages: JSON.parse(JSON.stringify(params.messages)) });
		yield { type: "text", content: `reply ${this.received.length}` };
		yield {
			type: "done",
			usage: {
				input_tokens: 0,
				output_tokens: 3,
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
			prompt_caching: true,
			vision: false,
			max_context: this.maxContext,
			...(this.maxOutput !== undefined ? { max_output_tokens: this.maxOutput } : {}),
		};
	}
}

function makeCtx(store: InMemoryTurnStateStore): AppContext {
	return {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		hostName: "test-host",
		siteId: "test-site",
		turnStateStore: store,
	} as unknown as AppContext;
}

const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

async function drain(backend: Backend): Promise<void> {
	let seen = -1;
	while (seen !== backend.received.length) {
		seen = backend.received.length;
		await new Promise((r) => setTimeout(r, 150));
	}
}

async function runTurn(backend: Backend, store: InMemoryTurnStateStore): Promise<ContextDebugInfo> {
	// The output reserve comes from the backend config, not capabilities.
	const config: BackendConfig = {
		id: "model-a",
		provider: "openai-compatible",
		model: "model-a",
		logicalModel: "model-a",
		...(backend.maxOutput !== undefined ? { maxOutputTokens: backend.maxOutput } : {}),
	};
	const router = new ModelRouter(
		new Map([["model-a", backend]]),
		"model-a",
		undefined,
		new Map([["model-a", config]]),
	);
	const loop = new MainAgentLoop(makeCtx(store), sandbox, router, { threadId, userId });
	const res = await loop.run();
	expect(res.error).toBeUndefined();
	await drain(backend);
	const debug = (loop as unknown as { lastContextDebug?: ContextDebugInfo }).lastContextDebug;
	expect(debug).toBeDefined();
	return debug as ContextDebugInfo;
}

beforeEach(() => {
	clock = 0;
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	threadId = randomUUID();
	userId = randomUUID();
	const iso = new Date(Date.UTC(2026, 0, 1)).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'Kara', NULL, ?, ?, 0)",
		[userId, iso, iso],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, ?, ?, ?, 0)",
		[threadId, userId, iso, iso, iso],
	);
});

describe("#885 cold budget pressure counts the system prompt", () => {
	it("fires when the separate system prompt crowds the window", () => {
		insert("u-0", "user", "hello there");
		const assemble = (contextWindow?: number) =>
			assembleContext({
				db,
				threadId,
				userId,
				currentModel: "opus",
				hostName: "test-host",
				siteId: "test-site",
				clock: frozenClock(NOW),
				...(contextWindow !== undefined ? { contextWindow } : {}),
			});
		const probe = assemble();
		const tailTokens = probe.volatileTokenEstimate ?? 0;
		const systemTokens = countTokens(probe.systemPrompt);
		expect(systemTokens).toBeGreaterThan(1_000);
		// Headroom after the tail alone is systemTokens + 1,000 (> 2,000); after
		// the system prompt it is 1,000 (< 2,000).
		const pressured = assemble(tailTokens + systemTokens + 1_000);
		expect(pressured.debug.budgetPressure).toBe(true);
		// A window with real headroom stays unpressured.
		const roomy = assemble(tailTokens + systemTokens + 2_500);
		expect(roomy.debug.budgetPressure).toBe(false);
	});
});

describe("#885 warm turns after a pressured cold turn", () => {
	it("keep the reduced tail caps and report budgetPressure", async () => {
		insert("u-0", "user", "hello");
		// Probe on a throwaway turn state to size the fixed costs.
		const probeBackend = new Backend(200_000, 256);
		const probe = await runTurn(probeBackend, new InMemoryTurnStateStore());
		expect(probe.budgetPressure).toBe(false);

		insert("u-1", "user", "again");
		const store = new InMemoryTurnStateStore();
		// Headroom below 2,000 once the system prompt counts, yet the whole
		// request still fits the truncation target so the next turn stays warm.
		const backend = new Backend(probe.totalEstimated + 1_500, 256);
		const cold = await runTurn(backend, store);
		expect(cold.cachePath).toBe("cold");
		expect(cold.budgetPressure).toBe(true);
		insert("u-2", "user", "and now?");
		const warm = await runTurn(backend, store);
		expect(warm.cachePath).toBe("warm");
		expect(warm.budgetPressure).toBe(true);
	});
});

describe("#885 warm sections keep the cold compression sections", () => {
	it("carries ancient-marker and middle-digest into warm debug", async () => {
		const store = new InMemoryTurnStateStore();
		const backend = new Backend(24_000);
		insert("u-0", "user", "Investigate the outage.");
		seedCycles("h", 150, 600);
		insert("u-1", "user", "Keep going.");
		const cold = await runTurn(backend, store);
		expect(cold.cachePath).toBe("cold");
		const compressed = cold.sections
			.filter((s) => s.name === "ancient-marker" || s.name === "middle-digest")
			.map((s) => ({ name: s.name, tokens: s.tokens }));
		expect(compressed.length).toBeGreaterThan(0);

		insert("u-2", "user", "And now?");
		const warm = await runTurn(backend, store);
		expect(warm.cachePath).toBe("warm");
		const warmCompressed = warm.sections
			.filter((s) => s.name === "ancient-marker" || s.name === "middle-digest")
			.map((s) => ({ name: s.name, tokens: s.tokens }));
		expect(warmCompressed).toEqual(compressed);
	});
});
