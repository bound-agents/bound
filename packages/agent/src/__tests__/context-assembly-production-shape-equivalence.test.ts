import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { __tokenCacheStats } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { seedProductionShapeThread } from "../../scripts/production-shape-seed";
import { assembleContext, frozenClock } from "../context-assembly";

// #677: the fast counter must leave assembly output byte-identical on the
// long-thread shape whose cold history it speeds up (multi-tool calls,
// thinking blocks, text-block and tab-separated results, high-entropy ids).
const stats = __tokenCacheStats();

describe("assembleContext tokenizer equivalence, production thread shape (#677)", () => {
	let tmpDir: string;
	let db: Database;
	const threadId = "thread-prod-shape";
	const userId = "user-prod-shape";

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "ctx-prod-shape-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		const at = new Date(Date.UTC(2026, 11, 1)).toISOString();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[userId, "Shape", null, at, at],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'Shape', ?, ?, ?, 0)",
			[threadId, userId, at, at, at],
		);
		seedProductionShapeThread(db, threadId, { scale: 0.02, startMs: Date.UTC(2026, 11, 1) });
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
			contextWindow: 60_000,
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
		expect(JSON.parse(fast).debug.truncated).toBeGreaterThan(0);
		expect(fast).toBe(reference);
	}, 120_000);
});
