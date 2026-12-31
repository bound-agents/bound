/**
 * Repeatable large-history benchmark for cold vs warm `assembleContext`,
 * including restart and cache-loss cases (#705).
 *
 * Seeds a long synthetic thread (user/assistant turns interleaved with tool
 * call/result cycles) into a temp SQLite DB, then measures three cases:
 *
 *   seeded     The seeding process assembles once (cold token caches) and N
 *              more times (warm). This is the original cold/warm comparison.
 *   cache-loss Same process, every token memo cache cleared before each run
 *              (content, per-message identity and per-piece caches). The
 *              cl100k rank map, JIT state and SQLite page cache survive, so
 *              `cache-loss history - warm history` is the first-pass
 *              tokenization cost that persisted or warmed counts could save.
 *   restart    Each sample is a fresh `bun` process opening the same DB file:
 *              empty caches, cold JIT, cold SQLite page cache. The child loads
 *              the cl100k rank map first and reports that separately
 *              (`ranks`), then runs one cold and N warm assemblies.
 *
 * Per-phase timings come from the same `context.*_ms` attributes production
 * records on `agent-loop.assemble-context`. Memory is `process.memoryUsage()`
 * in MB before the first assembly and after the last one.
 *
 *   bun run packages/agent/scripts/context-assembly-bench.ts \
 *     [--turns 1500] [--runs 5] [--restarts 3] [--window 240000]
 *     [--shape production [--scale 1]]
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { __tokenCacheStats } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { assembleContext } from "../src/context-assembly";
import { seedProductionShapeThread } from "./production-shape-seed";

function arg(name: string, fallback: number): number {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}
function strArg(name: string): string | undefined {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

const TURNS = arg("turns", 1500);
const RUNS = arg("runs", 5);
const RESTARTS = arg("restarts", 3);
const CONTEXT_WINDOW = arg("window", 240_000);
const CHILD_DB = strArg("child-db");
// `--shape production` seeds the long-thread shape from #677 instead.
const SHAPE = strArg("shape") ?? "synthetic";
const SCALE = arg("scale", 1);

type Attrs = Record<string, unknown>;
interface Sample {
	label: string;
	wallMs: number;
	attrs: Attrs;
	messages: number;
}
interface Memory {
	rssMb: number;
	heapMb: number;
}
interface ChildReport {
	ranksMs: number;
	samples: Sample[];
	before: Memory;
	after: Memory;
	idEntries: number;
	contentEntries: number;
	contentMb: number;
}

const tokenStats = __tokenCacheStats;

function memory(): Memory {
	const m = process.memoryUsage();
	return { rssMb: m.rss / 1e6, heapMb: m.heapUsed / 1e6 };
}

/** Clears every token memo cache (content, identity, per-piece); keeps the rank map. */
function dropTokenCaches(): void {
	tokenStats().useReferenceTokenizer(false);
}

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const provider = new TracerProvider({
	spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })],
});
trace.setGlobalTracerProvider(provider);

function runOnce(
	db: ReturnType<typeof createDatabase>,
	threadId: string,
	userId: string,
	label: string,
): Sample {
	const parent = trace.getTracer("bench").startSpan("agent-loop.assemble-context");
	const start = performance.now();
	const result = context.with(trace.setSpan(context.active(), parent), () =>
		assembleContext({ db, threadId, userId, contextWindow: CONTEXT_WINDOW }),
	);
	const wallMs = performance.now() - start;
	const attrs = { ...(parent as unknown as { attributes: Attrs }).attributes };
	parent.end();
	return { label, wallMs, attrs, messages: result.messages.length };
}

if (CHILD_DB) {
	// Restart sample: fresh process over an existing DB.
	const threadId = strArg("thread") as string;
	const userId = strArg("user") as string;
	const before = memory();
	const ranksStart = performance.now();
	tokenStats().fastCount("load cl100k ranks");
	const ranksMs = performance.now() - ranksStart;
	const db = createDatabase(CHILD_DB);
	const samples: Sample[] = [];
	for (let i = 0; i <= RUNS; i++) {
		samples.push(runOnce(db, threadId, userId, i === 0 ? "cold" : `warm${i}`));
	}
	const stats = tokenStats();
	const report: ChildReport = {
		ranksMs,
		samples,
		before,
		after: memory(),
		idEntries: stats.idSize,
		contentEntries: stats.size,
		contentMb: stats.bytes / 1e6,
	};
	db.close();
	await provider.shutdown();
	console.log(JSON.stringify(report));
	process.exit(0);
}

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
const dbPath = join(tmpDir, "bench.db");
const db = createDatabase(dbPath);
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
if (SHAPE === "production") {
	// --turns is ignored; --scale sizes the thread against the 14,616-row original.
	totalChars = seedProductionShapeThread(db, threadId, { scale: SCALE, startMs: base }).chars;
} else {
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
}

const fmt = (n: unknown) => (typeof n === "number" ? n.toFixed(0).padStart(6) : "     -");
const fmtMb = (m: Memory) => `rss ${m.rssMb.toFixed(0)} MB, heap ${m.heapMb.toFixed(0)} MB`;
const header = "case        run    wall  assembly  history  contextualize  budget  out_msgs";
function line(kase: string, s: Sample): string {
	return `${kase.padEnd(11)} ${s.label.padEnd(5)} ${fmt(s.wallMs)} ${fmt(s.attrs["context.assembly_ms"])}    ${fmt(s.attrs["context.history_ms"])}         ${fmt(s.attrs["context.contextualize_ms"])}  ${fmt(s.attrs["context.budget_ms"])}  ${s.messages}`;
}
const median = (xs: number[]): number => {
	const sorted = [...xs].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};
const hist = (s: Sample) => (s.attrs["context.history_ms"] as number) ?? Number.NaN;

console.log(
	`thread: ${TURNS} turns, ${db.query("SELECT count(*) AS n FROM messages").get()?.n ?? "?"} rows, ${(totalChars / 1e6).toFixed(2)} MB content, window ${CONTEXT_WINDOW}`,
);
console.log(header);

// Case 1: seeded process, cold then warm.
const seededBefore = memory();
const seeded: Sample[] = [];
for (let i = 0; i <= RUNS; i++) {
	const s = runOnce(db, threadId, userId, i === 0 ? "cold" : `warm${i}`);
	seeded.push(s);
	console.log(line("seeded", s));
}
const seededAfter = memory();
const warmCaches = tokenStats();
const warmCacheLine = `token caches: ${warmCaches.idSize} identity entries, ${warmCaches.size} content entries (${(warmCaches.bytes / 1e6).toFixed(1)} MB of keys)`;

// Case 2: in-process cache loss before every run.
const lost: Sample[] = [];
for (let i = 1; i <= RUNS; i++) {
	dropTokenCaches();
	const s = runOnce(db, threadId, userId, `lost${i}`);
	lost.push(s);
	console.log(line("cache-loss", s));
}
const lostAfter = memory();

// Case 3: fresh processes over the same DB file.
const restarts: ChildReport[] = [];
for (let i = 1; i <= RESTARTS; i++) {
	const child = Bun.spawnSync(
		[
			process.execPath,
			import.meta.path,
			"--child-db",
			dbPath,
			"--thread",
			threadId,
			"--user",
			userId,
			"--runs",
			String(RUNS),
			"--window",
			String(CONTEXT_WINDOW),
		],
		{ stdout: "pipe", stderr: "inherit" },
	);
	if (child.exitCode !== 0) throw new Error(`restart sample ${i} exited ${child.exitCode}`);
	const out = child.stdout.toString().trim().split("\n").pop() ?? "";
	const report = JSON.parse(out) as ChildReport;
	restarts.push(report);
	for (const s of report.samples) console.log(line(`restart${i}`, s));
}

const warmHistory = median(seeded.slice(1).map(hist));
const lostHistory = median(lost.map(hist));
const restartHistory = median(restarts.map((r) => hist(r.samples[0] as Sample)));
const restartRanks = median(restarts.map((r) => r.ranksMs));
const restartWall = median(restarts.map((r) => (r.samples[0] as Sample).wallMs));
const restartWarmWall = median(restarts.flatMap((r) => r.samples.slice(1).map((s) => s.wallMs)));
console.log("");
console.log(warmCacheLine);
console.log(`memory seeded:     before ${fmtMb(seededBefore)}; after warm ${fmtMb(seededAfter)}`);
console.log(`memory cache-loss: after ${fmtMb(lostAfter)}`);
for (const [i, r] of restarts.entries()) {
	console.log(
		`memory restart${i + 1}:   before ${fmtMb(r.before)}; after ${fmtMb(r.after)}; ${r.idEntries} identity entries`,
	);
}
console.log(
	`median history_ms: warm ${warmHistory.toFixed(0)}, cache-loss ${lostHistory.toFixed(0)}, restart cold ${restartHistory.toFixed(0)} (+ ranks load ${restartRanks.toFixed(0)})`,
);
console.log(
	`first-pass tokenization (cache-loss - warm history): ${(lostHistory - warmHistory).toFixed(0)} ms`,
);
console.log(
	`median restart wall: cold ${restartWall.toFixed(0)} ms (+ ranks ${restartRanks.toFixed(0)}), warm ${restartWarmWall.toFixed(0)} ms`,
);

db.close();
await provider.shutdown();
await cleanupTmpDir(tmpDir);
