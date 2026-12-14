/**
 * Repeatable large-history benchmark for cold vs warm `assembleContext`.
 *
 * Seeds a long synthetic thread (user/assistant turns interleaved with tool
 * call/result cycles) into a temp SQLite DB, then runs `assembleContext` once
 * in a fresh process (cold: empty token caches) and N more times (warm: token
 * caches populated). Per-phase timings come from the same
 * `context.*_ms` attributes production records on `agent-loop.assemble-context`.
 *
 *   bun run packages/agent/scripts/context-assembly-bench.ts [--turns 1500] [--runs 5]
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { assembleContext } from "../src/context-assembly";

function arg(name: string, fallback: number): number {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}

const TURNS = arg("turns", 1500);
const RUNS = arg("runs", 5);
const CONTEXT_WINDOW = arg("window", 240_000);

// Deterministic pseudo-random content so every run tokenizes the same bytes.
let seed = 42;
function rand(): number {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed / 0x7fffffff;
}
// Mostly-novel tokens (random identifiers, numbers, paths) so the BPE
// tokenizer's per-piece cache cannot collapse the work the way a small
// vocabulary would; real tool output is similarly high-entropy.
const ALPHA = "abcdefghijklmnopqrstuvwxyz";
function word(): string {
	const r = rand();
	if (r < 0.15) return String(Math.floor(rand() * 1e6));
	const len = 2 + Math.floor(rand() * 9);
	let w = "";
	for (let i = 0; i < len; i++) w += ALPHA[Math.floor(rand() * 26)];
	if (r < 0.25) return `/${w}/${word()}.ts`;
	return w;
}
function prose(words: number): string {
	const out: string[] = [];
	for (let i = 0; i < words; i++) out.push(word());
	return out.join(" ");
}
const tmpDir = mkdtempSync(join(tmpdir(), "ctx-bench-"));
const db = createDatabase(join(tmpDir, "bench.db"));
applySchema(db);
applyMetricsSchema(db);

const userId = randomUUID();
const threadId = randomUUID();
const base = Date.parse("2026-12-01T00:00:00.000Z");
db.run(
	"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
	[userId, "Bench", null, new Date(base).toISOString(), new Date(base).toISOString(), 0],
);
db.run(
	"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	[
		threadId,
		userId,
		"web",
		"local",
		0,
		"Bench",
		null,
		null,
		null,
		null,
		new Date(base).toISOString(),
		new Date(base).toISOString(),
		new Date(base).toISOString(),
		0,
	],
);

const insert = db.prepare(
	"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
);
let t = base;
let totalChars = 0;
db.transaction(() => {
	const put = (role: string, content: string, toolName: string | null, model: string | null) => {
		t += 1000;
		const at = new Date(t).toISOString();
		totalChars += content.length;
		insert.run(randomUUID(), threadId, role, content, model, toolName, at, at, "local");
	};
	for (let turn = 0; turn < TURNS; turn++) {
		put("user", prose(40), null, null);
		const cycles = 1 + Math.floor(rand() * 3);
		for (let c = 0; c < cycles; c++) {
			const toolUseId = `toolu_${turn}_${c}`;
			put(
				"tool_call",
				JSON.stringify([
					{ type: "tool_use", id: toolUseId, name: "bash", input: { command: prose(12) } },
				]),
				null,
				"bench-model",
			);
			put("tool_result", prose(200 + Math.floor(rand() * 600)), toolUseId, null);
		}
		put("assistant", prose(80 + Math.floor(rand() * 120)), null, "bench-model");
	}
})();

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const provider = new TracerProvider({
	spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })],
});
trace.setGlobalTracerProvider(provider);

type Attrs = Record<string, unknown>;
function runOnce(): { wallMs: number; attrs: Attrs; messages: number } {
	const parent = trace.getTracer("bench").startSpan("agent-loop.assemble-context");
	const start = performance.now();
	const result = context.with(trace.setSpan(context.active(), parent), () =>
		assembleContext({ db, threadId, userId, contextWindow: CONTEXT_WINDOW }),
	);
	const wallMs = performance.now() - start;
	const attrs = { ...(parent as unknown as { attributes: Attrs }).attributes };
	parent.end();
	return { wallMs, attrs, messages: result.messages.length };
}

const fmt = (n: unknown) => (typeof n === "number" ? n.toFixed(0).padStart(6) : "     -");
console.log(
	`thread: ${TURNS} turns, ${db.query("SELECT count(*) AS n FROM messages").get()?.n ?? "?"} rows, ${(totalChars / 1e6).toFixed(2)} MB content, window ${CONTEXT_WINDOW}`,
);
console.log("run    wall  assembly  history  contextualize  budget  out_msgs");
const rows: Array<{ wallMs: number; attrs: Attrs }> = [];
for (let i = 0; i <= RUNS; i++) {
	const r = runOnce();
	rows.push(r);
	console.log(
		`${(i === 0 ? "cold" : `warm${i}`).padEnd(5)} ${fmt(r.wallMs)} ${fmt(r.attrs["context.assembly_ms"])}    ${fmt(r.attrs["context.history_ms"])}         ${fmt(r.attrs["context.contextualize_ms"])}  ${fmt(r.attrs["context.budget_ms"])}  ${r.messages}`,
	);
}

db.close();
await provider.shutdown();
await cleanupTmpDir(tmpDir);
