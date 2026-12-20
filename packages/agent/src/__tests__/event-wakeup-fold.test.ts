import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	getDurableWork,
	insertDurableWork,
} from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { Task } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";
import { foldEventWakeup } from "../event-payload";
import { taskWakeupAttributes } from "../task-wakeup";

/**
 * #748: the event fold is sized by what the turn actually has left. The loop
 * assembles system prompt, tools, history, and volatile tail first, then folds
 * only the intake that fits the remaining room; the rest stays pending.
 */

class WindowBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly window: number) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: "ok" };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 10,
				output_tokens: 5,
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
			prompt_caching: false,
			vision: false,
			max_context: this.window,
			max_output_tokens: 4_000,
		};
	}
}

describe("event wakeup folds to the room left in the assembled turn (#748)", () => {
	let tmpDir: string;
	let db: Database;
	let threadId: string;
	const siteId = "test-site-id";

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "event-fold-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	beforeEach(() => {
		threadId = randomUUID();
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId,
		} as unknown as AppContext;
	}

	function makeRouter(window: number): ModelRouter {
		const config: BackendConfig = {
			id: "route-a",
			provider: "openai-compatible",
			model: "m1",
			logicalModel: "m1",
		};
		return new ModelRouter(
			new Map<string, LLMBackend>([["route-a", new WindowBackend(window)]]),
			"route-a",
			undefined,
			new Map([["route-a", config]]),
		);
	}

	function makeTask(): Task {
		return {
			id: randomUUID(),
			type: "event",
			trigger_spec: "webhook:bound",
			payload: null,
			thread_id: threadId,
			run_count: 0,
			last_run_at: null,
			consecutive_failures: 0,
		} as Task;
	}

	function seedBurst(count: number): string[] {
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			const id = randomUUID();
			insertDurableWork(db, {
				id,
				target_site_id: siteId,
				kind: "webhook_intake",
				payload: JSON.stringify({ seq: i, text: `event ${i} `.repeat(600) }),
				idempotency_key: randomUUID(),
				ref_id: threadId,
				source_site: siteId,
				received_at: new Date(Date.UTC(2026, 11, 15, 0, 0, i)).toISOString(),
			});
			ids.push(id);
		}
		return ids;
	}

	function seedHistory(chars: number): void {
		const now = "2026-12-14T00:00:00.000Z";
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[randomUUID(), threadId, "user", "history ".repeat(chars / 8), null, null, now, now, siteId],
		);
	}

	/** One firing through a real MainAgentLoop; returns the fold's row count and room. */
	async function fire(router: ModelRouter, modelId = "m1") {
		const task = makeTask();
		let folded = -1;
		let room = -1;
		const loop = new MainAgentLoop(
			makeCtx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{
				threadId,
				userId: "test-user",
				modelId,
				taskId: task.id,
				taskType: "event",
				eventWakeup: {
					fold: (budgetTokens) => {
						room = budgetTokens;
						const result = foldEventWakeup(db, task, siteId, {
							messageId: randomUUID(),
							threadId,
							attrs: taskWakeupAttributes(task, new Date().toISOString()),
							createdAt: new Date().toISOString(),
							budgetTokens,
						});
						folded = result.durableClaims.length;
						return { folded };
					},
				},
			},
		);
		const result = await loop.run();
		return { result, folded, room };
	}

	function pending(ids: string[]): number {
		return ids.filter((id) => getDurableWork(db, id)?.claim_state === "pending").length;
	}

	it("a burst over a small window folds only what fits; the rest waits for later firings", async () => {
		const ids = seedBurst(40);
		const router = makeRouter(40_000);

		const first = await fire(router);
		expect(first.result.error).toBeUndefined();
		expect(first.folded).toBeGreaterThan(0);
		expect(first.folded).toBeLessThan(40);
		expect(pending(ids)).toBe(40 - first.folded);
		// The oldest rows went first.
		for (const id of ids.slice(0, first.folded)) {
			expect(getDurableWork(db, id)?.claim_state).toBe("consumed");
		}

		// Later firings drain the rest with no loss or duplication.
		let consumed = first.folded;
		for (let n = 0; n < 40 && pending(ids) > 0; n++) {
			const next = await fire(router);
			expect(next.folded).toBeGreaterThan(0);
			consumed += next.folded;
		}
		expect(pending(ids)).toBe(0);
		expect(consumed).toBe(40);
	}, 60_000);

	it("the same burst folds more on a larger window", async () => {
		seedBurst(40);
		const small = await fire(makeRouter(40_000));
		threadId = randomUUID();
		seedBurst(40);
		const large = await fire(makeRouter(200_000));
		expect(large.room).toBeGreaterThan(small.room);
		expect(large.folded).toBeGreaterThan(small.folded);
	}, 60_000);

	it("the same burst folds more next to a smaller history", async () => {
		seedHistory(60_000);
		seedBurst(40);
		const heavy = await fire(makeRouter(40_000));
		threadId = randomUUID();
		seedBurst(40);
		const light = await fire(makeRouter(40_000));
		expect(light.room).toBeGreaterThan(heavy.room);
		expect(light.folded).toBeGreaterThan(heavy.folded);
	}, 60_000);

	it("an unresolved model never folds: rows stay pending and the run reports the resolution error", async () => {
		const ids = seedBurst(5);
		const { result, folded } = await fire(makeRouter(40_000), "no-such-model");
		expect(folded).toBe(-1);
		expect(result.error).toBeDefined();
		expect(result.error).toContain("no-such-model");
		expect(pending(ids)).toBe(5);
	}, 30_000);
});
