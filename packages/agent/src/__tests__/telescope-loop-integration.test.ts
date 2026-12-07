/**
 * #483 / #484 loop-level integration: the SAME history driven through the
 * real `MainAgentLoop` — cold, then warm through appended deltas under budget
 * pressure, then cold again after the turn state expires — and the bytes the
 * `LLMBackend` actually receives at the driver/serialization boundary.
 *
 * Unit tests cover `assembleContext`, `substituteWarmDelta` and
 * `compactStoredMessagesInPlace` in isolation; these pin the composition the
 * loop performs between them.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, InMemoryTurnStateStore } from "@bound/core";
import type { ChatParams, LLMBackend, LLMMessage, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { ContextDebugInfo, ContextReductionReport } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";

setDefaultTimeout(60_000);

const THREAD = "thread-telescope-loop";
const USER = "user-telescope-loop";
let db: Database;
let clock = 0;

function ts(): string {
	clock++;
	return new Date(Date.UTC(2026, 0, 1) + clock * 1000).toISOString();
}

function insert(id: string, role: string, content: string, toolName: string | null = null) {
	const at = ts();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, toolName, at, at],
	);
}

/**
 * Word-shaped filler. A single repeated character is pathological for BPE
 * token counting (one 30k-char run tokenizes very slowly), so vary the words.
 */
function filler(chars: number): string {
	let out = "";
	for (let i = 0; out.length < chars; i++) out += `w${i % 997} `;
	return out.slice(0, chars);
}

/** Tool-heavy history: `cycles` bash cycles of ~`bodyChars` each. */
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

class RecordingBackend implements LLMBackend {
	readonly received: ChatParams[] = [];
	constructor(
		private readonly vision: boolean,
		private readonly maxContext: number,
	) {}

	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		// Snapshot what crossed the driver boundary (params carry non-cloneable
		// handles such as abort signals; the message payload is plain JSON).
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

	/** The agent-turn request issued by the most recent `runTurn`. */
	lastTurn(): ChatParams {
		const turn = this.received[this.turnStart];
		expect(turn).toBeDefined();
		return turn as ChatParams;
	}

	/**
	 * Index of the first request of the current turn. Post-run summary
	 * extraction also calls the backend afterwards, so "last request" would be
	 * the synthetic summary prompt, not the turn.
	 */
	turnStart = 0;

	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: true,
			vision: this.vision,
			max_context: this.maxContext,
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

async function runTurn(
	backend: RecordingBackend,
	store: InMemoryTurnStateStore,
	modelId = "model-a",
): Promise<ContextDebugInfo> {
	const router = new ModelRouter(new Map([[modelId, backend]]), modelId);
	const loop = new MainAgentLoop(makeCtx(store), sandbox, router, {
		threadId: THREAD,
		userId: USER,
	});
	backend.turnStart = backend.received.length;
	const res = await loop.run();
	expect(res.error).toBeUndefined();
	await drainBackgroundRequests(backend);
	const debug = (loop as unknown as { lastContextDebug?: ContextDebugInfo }).lastContextDebug;
	expect(debug).toBeDefined();
	return debug as ContextDebugInfo;
}

/**
 * `run()` resolves before its fire-and-forget summary/memory extraction
 * requests reach the backend. Wait until the backend has been idle briefly so
 * those requests cannot interleave with (and be mistaken for) the next turn.
 */
async function drainBackgroundRequests(backend: RecordingBackend): Promise<void> {
	let seen = -1;
	while (seen !== backend.received.length) {
		seen = backend.received.length;
		await new Promise((r) => setTimeout(r, 150));
	}
}

function tierTotal(r: ContextReductionReport | undefined): number {
	const t = r?.tiers;
	return t ? t.ancientDropped + t.middleFolded + t.middleSkipped + t.recentKept : 0;
}

function allBlocks(params: ChatParams): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = [];
	for (const m of params.messages as LLMMessage[]) {
		if (Array.isArray(m.content))
			out.push(...(m.content as unknown as Array<Record<string, unknown>>));
	}
	return out;
}

beforeEach(() => {
	clock = 0;
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date(Date.UTC(2026, 0, 1)).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'Kara', NULL, ?, ?, 0)",
		[USER, now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, ?, ?, ?, 0)",
		[THREAD, USER, now, now, now],
	);
});

describe("#483 cold → warm → cold over the same history through MainAgentLoop", () => {
	it("every path reports one ContextReductionReport with consistent coverage", async () => {
		const store = new InMemoryTurnStateStore();
		const backend = new RecordingBackend(false, 24_000);

		insert("u-0", "user", "Investigate the outage.");
		seedCycles("h", 150, 600);
		insert("u-1", "user", "Keep going.");

		// Turn 1 — cold, tiered: the history alone exceeds the budget.
		const cold1 = await runTurn(backend, store);
		expect(cold1.cachePath).toBe("cold");
		const r1 = cold1.reduction;
		expect(r1?.path).toBe("cold");
		expect(r1?.reason).toBe("tiered");
		expect(r1?.retrievalCapOmitted).toBe(0);
		// Tier coverage partitions the retrieved history exactly.
		expect(tierTotal(r1)).toBe(r1?.retrievedRows);

		// Turn 2 — warm: append a delta with a large tool result before the new
		// user turn so the carried+delta total crosses the budget and warm
		// compaction must stub it (budget pressure without a cold rebuild).
		const deltaStart = db.query("SELECT count(*) AS n FROM messages").get() as { n: number };
		seedCycles("d", 3, 30_000);
		insert("u-2", "user", "And now?");
		const deltaRows =
			(db.query("SELECT count(*) AS n FROM messages").get() as { n: number }).n - deltaStart.n;

		const warm = await runTurn(backend, store);
		expect(warm.cachePath).toBe("warm");
		const r2 = warm.reduction;
		expect(r2?.path).toBe("warm");
		expect(r2?.reason).toBe("warm-compacted");
		expect(r2?.warm?.stubbedToolResults).toBeGreaterThan(0);
		// Warm carries the cold partition verbatim and accounts for the delta:
		// turn 1's persisted assistant reply + the appended rows.
		expect(r2?.tiers).toEqual(r1?.tiers);
		expect(r2?.summaryState).toBe(r1?.summaryState);
		expect(r2?.warm?.deltaMessages).toBe(deltaRows + 1);
		expect(r2?.retrievedRows).toBe((r1?.retrievedRows ?? 0) + (r2?.warm?.deltaMessages ?? 0));
		// What the driver received for the stubbed delta result is the stub.
		const warmSent = backend.lastTurn();
		const sentResults = (warmSent.messages as LLMMessage[]).filter(
			(m) => m.role === "tool_result" && m.tool_use_id === "d-call-0",
		);
		expect(sentResults).toHaveLength(1);
		expect(String(sentResults[0].content).length).toBeLessThan(2_000);
		expect(String(sentResults[0].content)).toContain("json_quote(substr(content, 1, 4000))");
		expect(String(sentResults[0].content)).toContain("id = 'd-tr-0000'");

		// Turn 3 — cold again after the turn state expires.
		store.delete(THREAD);
		insert("u-3", "user", "Summarize.");
		const cold2 = await runTurn(backend, store);
		expect(cold2.cachePath).toBe("cold");
		expect(cold2.cachePathReason).toBe("no-stored-state");
		const r3 = cold2.reduction;
		expect(r3?.path).toBe("cold");
		expect(r3?.reason).toBe("tiered");
		// The rebuilt cold partition covers everything warm covered plus the
		// turn-2 reply and the new user row — nothing silently fell out.
		expect(r3?.retrievedRows).toBe((r2?.retrievedRows ?? 0) + 2);
		expect(tierTotal(r3)).toBe(r3?.retrievedRows);
		expect(r3?.retrievalCapOmitted).toBe(0);
	});
});

describe("#484 driver/serialization boundary", () => {
	const image = (text: string) =>
		JSON.stringify([
			{ type: "text", text },
			{
				type: "image",
				source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
				description: "a screenshot",
			},
		]);

	/**
	 * Capability routing requires vision only for images among the newest five
	 * rows (`deriveCapabilityRequirements`). Push an image past that window so
	 * a non-vision route is legitimately selected while the image is still in
	 * history — the case where projection, not routing, must protect the driver.
	 */
	const pushPastVisionWindow = (prefix: string) => {
		for (let i = 0; i < 3; i++) {
			insert(`${prefix}-fu-${i}`, "user", `follow-up ${i}`);
			insert(`${prefix}-fa-${i}`, "assistant", `answer ${i}`);
		}
	};

	it("a warm delta image on a non-vision backend reaches the driver as a text placeholder", async () => {
		const store = new InMemoryTurnStateStore();
		const backend = new RecordingBackend(false, 200_000);
		insert("u-0", "user", "hello");
		const cold = await runTurn(backend, store);
		expect(cold.cachePath).toBe("cold");

		insert("u-1", "user", image("what is this?"));
		pushPastVisionWindow("w");
		const warm = await runTurn(backend, store);
		expect(warm.cachePath).toBe("warm");
		expect(warm.reduction?.warm?.deltaSubstituted).toBe(1);

		const sent = backend.lastTurn();
		const blocks = allBlocks(sent);
		expect(blocks.some((b) => b.type === "image")).toBe(false);
		expect(blocks.some((b) => b.type === "text" && b.text === "[Image: a screenshot]")).toBe(true);
		expect(blocks.some((b) => b.type === "text" && b.text === "what is this?")).toBe(true);
	});

	it("a vision backend receives the delta image block intact", async () => {
		const store = new InMemoryTurnStateStore();
		const backend = new RecordingBackend(true, 200_000);
		insert("u-0", "user", "hello");
		await runTurn(backend, store);
		insert("u-1", "user", image("what is this?"));
		const warm = await runTurn(backend, store);
		expect(warm.cachePath).toBe("warm");
		const imgs = allBlocks(backend.lastTurn()).filter((b) => b.type === "image");
		expect(imgs).toHaveLength(1);
	});

	it("a vision → non-vision model change between turns invalidates warm and re-projects carried images", async () => {
		const store = new InMemoryTurnStateStore();
		const visionBackend = new RecordingBackend(true, 200_000);
		insert("u-0", "user", image("first look"));
		const t1 = await runTurn(visionBackend, store, "model-vision");
		expect(t1.cachePath).toBe("cold");
		expect(allBlocks(visionBackend.lastTurn()).some((b) => b.type === "image")).toBe(true);

		// Same thread, cached state still live, but the next turn resolves to a
		// model without vision. Reusing the carried projection would ship an
		// image block the backend cannot accept.
		pushPastVisionWindow("m");
		const textBackend = new RecordingBackend(false, 200_000);
		const t2 = await runTurn(textBackend, store, "model-text");
		expect(t2.cachePath).toBe("cold");
		const blocks = allBlocks(textBackend.lastTurn());
		expect(blocks.some((b) => b.type === "image")).toBe(false);
		expect(blocks.some((b) => b.type === "text" && b.text === "[Image: a screenshot]")).toBe(true);
	});

	it("a vision capability flip on the SAME model id also invalidates warm", async () => {
		const store = new InMemoryTurnStateStore();
		insert("u-0", "user", image("first look"));
		await runTurn(new RecordingBackend(true, 200_000), store, "model-x");
		pushPastVisionWindow("s");
		const textBackend = new RecordingBackend(false, 200_000);
		const t2 = await runTurn(textBackend, store, "model-x");
		expect(t2.cachePath).toBe("cold");
		expect(allBlocks(textBackend.lastTurn()).some((b) => b.type === "image")).toBe(false);
	});
});
