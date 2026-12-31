/**
 * #1090 through MainAgentLoop: a wakeup-driven thread with a stale user
 * message rebuilds cold once, then its wakeup turns stay warm and read bytes
 * the previous request wrote.
 */

import { Database } from "bun:sqlite";
import { beforeEach, expect, it, setDefaultTimeout } from "bun:test";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, InMemoryTurnStateStore } from "@bound/core";
import type { ChatParams, LLMBackend, LLMMessage, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { ContextDebugInfo } from "@bound/shared";
import { toModelMessages } from "../../../llm/src/bridge/messages";
import { MainAgentLoop } from "../agent-loop";
import { redactMessage } from "../redaction";

setDefaultTimeout(60_000);

// Each test gets its own thread and row ids: process-level projection caches
// are keyed by row id, and every test reuses the same timestamps.
let threadSeq = 0;
let THREAD = "thread-1090-loop";
const USER = "user-1090-loop";
const USER_TEXT = "Watch the cluster and act on notifications. END-OF-USER-TEXT";
let db: Database;
let clock = 0;

function insert(
	id: string,
	role: string,
	content: string,
	toolName: string | null = null,
	at?: string,
) {
	clock++;
	// Seeded history is old; wakeups arrive after the rows the loop persisted.
	at ??= new Date(Date.UTC(2026, 0, 1) + clock * 1000).toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		[`${THREAD}:${id}`, THREAD, role, content, toolName, at, at],
	);
}

function filler(chars: number): string {
	let out = "";
	for (let i = 0; out.length < chars; i++) out += `w${i % 997} `;
	return out.slice(0, chars);
}

const usage = {
	input_tokens: 0,
	output_tokens: 3,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

/** Each agent turn: one bash call, then a finished text reply. */
class Backend implements LLMBackend {
	readonly turns: ChatParams[] = [];
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		const msgs = params.messages as LLMMessage[];
		// Background summary/memory extraction sends one synthetic user message.
		const isTurn = msgs.length > 1;
		if (isTurn) this.turns.push({ ...params, messages: JSON.parse(JSON.stringify(msgs)) });
		const last = msgs.filter((m) => m.role !== "cache" && m.role !== "developer").at(-1);
		if (isTurn && last?.role !== "tool_result") {
			const id = `call-${this.turns.length}`;
			yield { type: "tool_use_start", id, name: "bash" };
			yield { type: "tool_use_args", id, partial_json: JSON.stringify({ command: "true" }) };
			yield { type: "tool_use_end", id };
		} else {
			yield { type: "text", content: `reply ${this.turns.length}` };
		}
		yield { type: "done", usage };
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: true,
			vision: false,
			max_context: 24_000,
		};
	}
}

const sandbox = { exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }) };

async function runTurn(backend: Backend, store: InMemoryTurnStateStore) {
	const ctx = {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		hostName: "test-host",
		siteId: "test-site",
		turnStateStore: store,
	} as unknown as AppContext;
	const router = new ModelRouter(new Map([["model-a", backend]]), "model-a");
	const loop = new MainAgentLoop(ctx, sandbox, router, { threadId: THREAD, userId: USER });
	const res = await loop.run();
	expect(res.error).toBeUndefined();
	return (loop as unknown as { lastContextDebug: ContextDebugInfo }).lastContextDebug;
}

beforeEach(() => {
	clock = 0;
	THREAD = `thread-1090-loop-${++threadSeq}`;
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

it("cold rebuild, tool rounds, reply, then warm wakeup turns", async () => {
	insert("u-0", "user", USER_TEXT);
	for (let c = 0; c < 120; c++) {
		insert(
			`tc-${c}`,
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: `h${c}`, name: "bash", input: {} }]),
		);
		insert(`tr-${c}`, "tool_result", `Exit code: 0\n${filler(600)}`, `h${c}`);
		if (c % 10 === 9) {
			insert(`a-${c}`, "assistant", `noted ${c}`);
			insert(`d-${c}`, "developer", `[notification] task ${c} finished`);
		}
	}
	const store = new InMemoryTurnStateStore();
	const backend = new Backend();

	const cold = await runTurn(backend, store);
	expect(cold.cachePath).toBe("cold");
	expect((cold.truncated ?? 0) > 0).toBe(true);
	const coldReq = backend.turns.at(-1) as ChatParams;
	const sentText = JSON.stringify(coldReq.messages);
	expect(sentText).toContain("END-OF-USER-TEXT");

	let warmTurns = 0;
	let rebuiltAfter = -1;
	for (let w = 0; w < 200; w++) {
		const prev = backend.turns.at(-1) as ChatParams;
		insert(`wake-${w}`, "developer", `[notification] wake ${w}`, null, new Date().toISOString());
		const dbg = await runTurn(backend, store);
		const first = backend.turns[backend.turns.length - 2] as ChatParams;
		if (dbg.cachePath !== "warm") {
			console.log(`#1090 rebuild at wakeup ${w}: ${dbg.cachePathReason}`);
			rebuiltAfter = w;
			break;
		}
		warmTurns++;
		if (w === 0) {
			// One of the warm request's markers sits on bytes the previous request wrote.
			const msgs = first.messages as LLMMessage[];
			const markers = msgs.flatMap((m, i) => (m.role === "cache" ? [i] : []));
			expect(markers.length).toBeGreaterThan(0);
			expect(markers.length).toBeLessThanOrEqual(3);
			const prevMsgs = prev.messages as LLMMessage[];
			const hit = markers.some((idx) => {
				const before = msgs.slice(0, idx).filter((m) => m.role !== "cache");
				const prevBefore = prevMsgs.filter((m) => m.role !== "cache").slice(0, before.length);
				return before.length > 0 && JSON.stringify(before) === JSON.stringify(prevBefore);
			});
			expect(hit).toBe(true);
			expect(JSON.stringify(msgs)).toContain("END-OF-USER-TEXT");
		}
	}
	console.log(
		`#1090 warm wakeup turns before next rebuild: ${warmTurns} (rebuild at ${rebuiltAfter})`,
	);
	expect(warmTurns).toBeGreaterThanOrEqual(3);
});

// History over the soft target and under the physical ceiling, with tool
// results too short for warm compaction to stub: without the fold every
// wakeup turn bails cold with "budget-exceeded".
const ROUNDS = 40;
const CALL_CHARS = 400;
function seedOverTarget() {
	insert("u-0", "user", USER_TEXT);
	for (let c = 0; c < ROUNDS; c++) {
		insert(
			`tc-${c}`,
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: `h${c}`, name: "bash", input: { command: filler(CALL_CHARS) } },
			]),
		);
		insert(`tr-${c}`, "tool_result", `Exit code: 0\n${filler(450)}`, `h${c}`);
		if (c % 10 === 9) {
			insert(`a-${c}`, "assistant", `noted ${c}`);
			insert(`d-${c}`, "developer", `[notification] task ${c} finished`);
		}
	}
}

it("over target, under the ceiling: one rebuild, then warm wakeup turns", async () => {
	seedOverTarget();
	const store = new InMemoryTurnStateStore();
	const backend = new Backend();
	const coldDbg = await runTurn(backend, store);
	expect(coldDbg.cachePath).toBe("cold");
	const paths: string[] = [];
	for (let w = 0; w < 4; w++) {
		insert(`wake-${w}`, "developer", `[notification] wake ${w}`, null, new Date().toISOString());
		const dbg = await runTurn(backend, store);
		paths.push(dbg.cachePath === "warm" ? "warm" : `cold:${dbg.cachePathReason}`);
	}
	console.log(`#1090 over-target wakeup paths: ${paths.join(", ")}`);
	expect(paths).toEqual(["warm", "warm", "warm", "warm"]);
	// Cache points on the converted request: at most 3 message markers beside
	// the system marker, on the cold rebuild, its tool round and every wakeup turn.
	for (const req of backend.turns) {
		const wire = JSON.stringify(
			toModelMessages(req.messages as LLMMessage[], { cacheProvider: "bedrock" }),
		);
		expect(wire.split('"cachePoint"').length - 1).toBeLessThanOrEqual(3);
	}
});

it("a user message redacted after the cold rebuild is gone from the next warm turn", async () => {
	seedOverTarget();
	const store = new InMemoryTurnStateStore();
	const backend = new Backend();
	await runTurn(backend, store);
	expect(JSON.stringify(backend.turns.at(-1)?.messages)).toContain("END-OF-USER-TEXT");
	expect(redactMessage(db, `${THREAD}:u-0`, "test-site").ok).toBe(true);
	insert("wake-r", "developer", "[notification] wake r", null, new Date().toISOString());
	await runTurn(backend, store);
	expect(JSON.stringify(backend.turns.at(-1)?.messages)).not.toContain("END-OF-USER-TEXT");
});
