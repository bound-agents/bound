import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { assembleContext, frozenClock } from "../context-assembly";

// #882 B1: the inner-loop refresh replaces the tail by object identity, so every
// assembly branch must return the exact object it placed in `messages`.
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const ADDITION = "TAIL-ADDITION";

let db: Database;
let threadId: string;
let userId: string;

function insertUser(content: string, offsetMs: number): void {
	const at = new Date(NOW - offsetMs).toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', ?, ?, ?, 'local', 0)",
		[randomUUID(), threadId, content, at, at],
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	threadId = randomUUID();
	userId = randomUUID();
	const at = new Date(NOW - 60_000).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, 'Test User', ?, ?, 0)",
		[userId, at, at],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, ?, ?, ?, 0)",
		[threadId, userId, at, at, at],
	);
	insertUser("hello there", 60_000);
});

afterEach(() => db.close());

describe("assembleContext tailMessage", () => {
	const cases: Array<{
		name: string;
		extra: Partial<Parameters<typeof assembleContext>[0]>;
		pressure: boolean;
		truncates?: boolean;
	}> = [
		{ name: "normal", extra: {}, pressure: false },
		{ name: "no-history", extra: { noHistory: true }, pressure: false },
		{
			name: "truncated",
			extra: { truncationTargetTokens: 3_000 },
			pressure: false,
			truncates: true,
		},
		{ name: "load-capped", extra: { historyLoadCap: 1 }, pressure: false },
		{ name: "budget pressure", extra: { contextWindow: 1_500 }, pressure: true },
		{
			name: "no-history budget pressure",
			extra: { noHistory: true, contextWindow: 1_500 },
			pressure: true,
		},
	];
	for (const { name, extra, pressure, truncates } of cases) {
		it(`returns the final tail object: ${name}`, () => {
			for (let i = 0; i < 20; i++) insertUser("word ".repeat(300), 50_000 - i * 1_000);
			const result = assembleContext({
				db,
				threadId,
				userId,
				currentModel: "opus",
				hostName: "test-host",
				siteId: "test-site",
				clock: frozenClock(NOW),
				systemPromptAddition: ADDITION,
				...extra,
			});
			expect(result.debug.budgetPressure).toBe(pressure);
			if (truncates) expect(result.debug.truncated).toBeGreaterThan(0);
			expect(result.tailMessage).toBeDefined();
			expect(result.messages.at(-1)).toBe(result.tailMessage);
			expect(result.messages.filter((m) => m === result.tailMessage)).toHaveLength(1);
			expect(String(result.tailMessage?.content).endsWith(ADDITION)).toBe(true);
		});
	}
});
