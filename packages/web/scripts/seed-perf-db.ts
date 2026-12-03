#!/usr/bin/env bun
/**
 * Deterministic perf-fixture seeder (#257-A).
 *
 * Seeds a bound SQLite database (real schema via `applySchema`, writes through
 * `insertRow` so the change-log outbox stays consistent) with a large thread
 * directory and memory graph for landing-page / thread-list perf traces.
 *
 * Same options → byte-identical rows: ids come from `deterministicUUID`,
 * timestamps from a fixed epoch, and every "random" choice from a seeded PRNG.
 *
 * CLI:
 *   bun packages/web/scripts/seed-perf-db.ts <db-path> \
 *     [--threads 2000] [--memories 5000] [--edges 2500] [--seed 257]
 */
import type { Database } from "bun:sqlite";
import { applySchema, CANONICAL_RELATIONS, createDatabase, insertRow } from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID, type MemoryTier } from "@bound/shared";

export interface SeedPerfOptions {
	threadCount?: number;
	memoryCount?: number;
	edgeCount?: number;
	/** PRNG seed; change it to get a different (still deterministic) fixture. */
	seed?: number;
	/** Thread owner. Defaults to the e2e test server's operator ("test-user"). */
	userName?: string;
	siteId?: string;
	/** Newest thread's last_message_at; older rows step back from here. */
	baseTime?: string;
}

export interface SeedPerfResult {
	userId: string;
	threads: number;
	messages: number;
	memories: number;
	edges: number;
	tiers: Record<MemoryTier, number>;
}

export const SEED_PERF_DEFAULTS = {
	threadCount: 2000,
	memoryCount: 5000,
	edgeCount: 2500,
	seed: 257,
	userName: "test-user",
	siteId: "perf-seed-site",
	baseTime: "2026-11-01T00:00:00.000Z",
} as const;

/**
 * Tier mix of a long-lived install: a handful of pinned rules, a few
 * percent summaries, the bulk default, a large detail archive.
 */
const TIER_WEIGHTS: Array<[MemoryTier, number]> = [
	["pinned", 0.004],
	["summary", 0.06],
	["default", 0.536],
	["detail", 0.4],
];

const KEY_PREFIXES = [
	"curiosity",
	"bound:issue",
	"research",
	"_outcome:heartbeat",
	"_feedback:correction",
	"person:karashiiro",
	"_tool_error",
	"universalis",
];

const WORDS =
	"sync relay hub spoke outbox reducer change-log memory tier pinned summary detail thread scheduler task heartbeat inference route model fallback sandbox lowbox bubblewrap seatbelt context assembly stable prefix cache breakpoint volatile archive cluster webhook connector discord svelte hono kysely sqlite wal checkpoint".split(
		" ",
	);

/** mulberry32 — tiny, fast, good enough for fixture shuffling. */
function prng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pickTier(r: number): MemoryTier {
	let acc = 0;
	for (const [tier, w] of TIER_WEIGHTS) {
		acc += w;
		if (r < acc) return tier;
	}
	return "detail";
}

function sentence(rand: () => number, words: number): string {
	const out: string[] = [];
	for (let i = 0; i < words; i++) out.push(WORDS[Math.floor(rand() * WORDS.length)] as string);
	const s = out.join(" ");
	return `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
}

function iso(baseMs: number, offsetMinutes: number): string {
	return new Date(baseMs - offsetMinutes * 60_000).toISOString();
}

export function seedPerfDb(db: Database, options: SeedPerfOptions = {}): SeedPerfResult {
	const threadCount = options.threadCount ?? SEED_PERF_DEFAULTS.threadCount;
	const memoryCount = options.memoryCount ?? SEED_PERF_DEFAULTS.memoryCount;
	const edgeCount = options.edgeCount ?? SEED_PERF_DEFAULTS.edgeCount;
	const seed = options.seed ?? SEED_PERF_DEFAULTS.seed;
	const userName = options.userName ?? SEED_PERF_DEFAULTS.userName;
	const siteId = options.siteId ?? SEED_PERF_DEFAULTS.siteId;
	const baseMs = Date.parse(options.baseTime ?? SEED_PERF_DEFAULTS.baseTime);

	for (const [name, n] of [
		["threadCount", threadCount],
		["memoryCount", memoryCount],
		["edgeCount", edgeCount],
	] as const) {
		if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
	}
	if (edgeCount > 0 && memoryCount < 2) {
		throw new Error("edgeCount > 0 requires memoryCount >= 2");
	}
	const maxEdges = memoryCount * (memoryCount - 1);
	if (edgeCount > maxEdges) {
		throw new Error(`edgeCount ${edgeCount} exceeds the ${maxEdges} distinct directed pairs`);
	}

	applySchema(db);
	const rand = prng(seed);
	const userId = deterministicUUID(BOUND_NAMESPACE, userName);
	const tiers: Record<MemoryTier, number> = { pinned: 0, summary: 0, default: 0, detail: 0 };
	const threadIds: string[] = [];
	let messages = 0;

	db.transaction(() => {
		const existingUser = db.query("SELECT 1 FROM users WHERE id = ?").get(userId);
		if (!existingUser) {
			insertRow(
				db,
				"users",
				{
					id: userId,
					display_name: userName,
					platform_ids: null,
					first_seen_at: iso(baseMs, 525_600),
					modified_at: iso(baseMs, 525_600),
					deleted: 0,
				},
				siteId,
			);
		}

		for (let i = 0; i < threadCount; i++) {
			const id = deterministicUUID(BOUND_NAMESPACE, `perf-thread:${seed}:${i}`);
			threadIds.push(id);
			// Newest first; ~17 minutes apart with jitter so ordering is stable
			// but timestamps are not perfectly regular.
			const lastOffset = i * 17 + Math.floor(rand() * 10);
			const createdOffset = lastOffset + 30 + Math.floor(rand() * 600);
			const iface = rand() < 0.7 ? "web" : rand() < 0.5 ? "boundless" : "discord";
			insertRow(
				db,
				"threads",
				{
					id,
					user_id: userId,
					interface: iface,
					host_origin: siteId,
					color: Math.floor(rand() * 10),
					title: `${sentence(rand, 3 + Math.floor(rand() * 5)).slice(0, -1)} #${i}`,
					summary: rand() < 0.5 ? sentence(rand, 18) : null,
					summary_through: null,
					summary_model_id: null,
					extracted_through: null,
					created_at: iso(baseMs, createdOffset),
					last_message_at: iso(baseMs, lastOffset),
					modified_at: iso(baseMs, lastOffset),
					deleted: 0,
					model_hint: null,
				},
				siteId,
			);
			// One user message so the directory's default (non-empty) filter keeps
			// the thread visible.
			insertRow(
				db,
				"messages",
				{
					id: deterministicUUID(BOUND_NAMESPACE, `perf-message:${seed}:${i}`),
					thread_id: id,
					role: "user",
					content: sentence(rand, 8 + Math.floor(rand() * 20)),
					model_id: null,
					tool_name: null,
					created_at: iso(baseMs, lastOffset),
					modified_at: iso(baseMs, lastOffset),
					host_origin: siteId,
					deleted: 0,
					exit_code: null,
					metadata: null,
				},
				siteId,
			);
			messages++;
		}

		const keys: string[] = [];
		for (let i = 0; i < memoryCount; i++) {
			const tier = pickTier(rand());
			tiers[tier]++;
			const prefix = KEY_PREFIXES[Math.floor(rand() * KEY_PREFIXES.length)] as string;
			const key = `${prefix}:perf-${i}`;
			keys.push(key);
			const modifiedOffset = Math.floor(rand() * 60 * 24 * 120);
			const valueWords =
				tier === "detail" ? 40 + Math.floor(rand() * 120) : 10 + Math.floor(rand() * 40);
			insertRow(
				db,
				"semantic_memory",
				{
					id: deterministicUUID(BOUND_NAMESPACE, `perf-memory:${seed}:${i}`),
					key,
					value: sentence(rand, valueWords),
					source:
						threadIds.length > 0 && rand() < 0.75
							? (threadIds[Math.floor(rand() * threadIds.length)] as string)
							: null,
					created_at: iso(baseMs, modifiedOffset + 60),
					modified_at: iso(baseMs, modifiedOffset),
					last_accessed_at: rand() < 0.3 ? iso(baseMs, Math.floor(modifiedOffset / 2)) : null,
					deleted: 0,
					tier,
				},
				siteId,
			);
		}

		const seen = new Set<string>();
		let edges = 0;
		while (edges < edgeCount) {
			const a = Math.floor(rand() * memoryCount);
			let b = Math.floor(rand() * (memoryCount - 1));
			if (b >= a) b++;
			const pair = `${a}>${b}`;
			if (seen.has(pair)) continue;
			seen.add(pair);
			const relation = CANONICAL_RELATIONS[Math.floor(rand() * CANONICAL_RELATIONS.length)];
			const ts = iso(baseMs, Math.floor(rand() * 60 * 24 * 90));
			insertRow(
				db,
				"memory_edges",
				{
					id: deterministicUUID(BOUND_NAMESPACE, `perf-edge:${seed}:${edges}`),
					source_key: keys[a] as string,
					target_key: keys[b] as string,
					relation: relation as string,
					weight: Math.round((0.25 + rand() * 0.75) * 100) / 100,
					created_at: ts,
					modified_at: ts,
					deleted: 0,
					context: null,
				},
				siteId,
			);
			edges++;
		}
	})();

	return {
		userId,
		threads: threadCount,
		messages,
		memories: memoryCount,
		edges: edgeCount,
		tiers,
	};
}

function parseCliArgs(argv: string[]): { dbPath: string; options: SeedPerfOptions } {
	const [dbPath, ...rest] = argv;
	if (!dbPath || dbPath.startsWith("--")) {
		throw new Error(
			"usage: seed-perf-db.ts <db-path> [--threads N] [--memories N] [--edges N] [--seed N]",
		);
	}
	const options: SeedPerfOptions = {};
	for (let i = 0; i < rest.length; i += 2) {
		const flag = rest[i];
		const value = Number(rest[i + 1]);
		if (!Number.isFinite(value)) throw new Error(`${flag} needs a numeric value`);
		if (flag === "--threads") options.threadCount = value;
		else if (flag === "--memories") options.memoryCount = value;
		else if (flag === "--edges") options.edgeCount = value;
		else if (flag === "--seed") options.seed = value;
		else throw new Error(`unknown flag ${flag}`);
	}
	return { dbPath, options };
}

if (import.meta.main) {
	const { dbPath, options } = parseCliArgs(process.argv.slice(2));
	const db = createDatabase(dbPath);
	const started = performance.now();
	const result = seedPerfDb(db, options);
	db.close();
	console.log(
		JSON.stringify({ dbPath, ms: Math.round(performance.now() - started), ...result }, null, 2),
	);
}
