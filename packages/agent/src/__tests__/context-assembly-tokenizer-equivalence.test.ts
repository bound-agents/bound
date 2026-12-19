import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { __tokenCacheStats } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { assembleContext, frozenClock } from "../context-assembly";

// #677: cold history preparation now counts tokens with a fast cl100k
// counter instead of js-tiktoken's encoder. Assembly output must be
// byte-identical either way, including on threads large enough that the
// budget stage truncates and folds history.
const stats = __tokenCacheStats();

let seed = 7;
function rand(): number {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed / 0x7fffffff;
}
const VOCAB = [
	"context",
	"assembly",
	"東海道",
	"🚆",
	"<|endoftext|>",
	"don't",
	"/src/agent/loop.ts",
	'{"k":1}',
	"\n\n",
	"Ελληνικά",
	"0x7fffffff",
];
function word(): string {
	const r = rand();
	if (r < 0.2) return String(Math.floor(rand() * 1e7));
	if (r < 0.45) return VOCAB[Math.floor(rand() * VOCAB.length)] as string;
	let w = "";
	const len = 2 + Math.floor(rand() * 10);
	for (let i = 0; i < len; i++) w += "abcdefghijklmnopqrstuvwxyz"[Math.floor(rand() * 26)];
	return w;
}
const prose = (n: number) => Array.from({ length: n }, word).join(" ");

describe("assembleContext tokenizer equivalence (#677)", () => {
	let tmpDir: string;
	let db: Database;
	const threadId = "thread-tok-equiv";
	const userId = "user-tok-equiv";

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "ctx-tok-equiv-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		const base = Date.UTC(2026, 11, 1);
		const iso = (ms: number) => new Date(ms).toISOString();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[userId, "Equiv", null, iso(base), iso(base)],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'Equiv', NULL, NULL, NULL, NULL, ?, ?, ?, 0)",
			[threadId, userId, iso(base), iso(base), iso(base)],
		);
		const insert = db.prepare(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		);
		let t = base;
		let n = 0;
		const put = (role: string, content: string, tool: string | null, model: string | null) => {
			t += 1000;
			insert.run(`m-${n++}`, threadId, role, content, model, tool, iso(t), iso(t));
		};
		db.transaction(() => {
			for (let turn = 0; turn < 150; turn++) {
				put("user", prose(30), null, null);
				const id = `toolu_${turn}`;
				put(
					"tool_call",
					JSON.stringify([{ type: "tool_use", id, name: "bash", input: { command: prose(8) } }]),
					null,
					"equiv-model",
				);
				put("tool_result", prose(150 + Math.floor(rand() * 300)), id, null);
				put("assistant", prose(60 + Math.floor(rand() * 60)), null, "equiv-model");
			}
		})();
	});

	afterAll(async () => {
		stats.useReferenceTokenizer(false);
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function assembleSerialized(reference: boolean): string {
		stats.useReferenceTokenizer(reference);
		const result = assembleContext({
			db,
			threadId,
			userId,
			contextWindow: 24_000,
			clock: frozenClock(Date.UTC(2026, 11, 2, 12)),
		});
		const { timing: _timing, ...debug } = result.debug as typeof result.debug & {
			timing?: unknown;
		};
		return JSON.stringify({ ...result, debug });
	}

	it("produces byte-identical output with the reference and fast tokenizers", () => {
		const reference = assembleSerialized(true);
		const fast = assembleSerialized(false);
		// The fixture must exercise truncation, or the comparison proves little.
		expect(JSON.parse(fast).debug.truncated).toBeGreaterThan(0);
		expect(fast).toBe(reference);
	});
});
