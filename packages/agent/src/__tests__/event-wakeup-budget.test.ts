import Database from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema, getDurableWork, insertDurableWork } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import type { ContextSection, Task } from "@bound/shared";
import { countTokens } from "@bound/shared";
import { assembleContext, rebuildWarmSections, type VolatileContext } from "../context-assembly";
import { buildEventWakeupContent } from "../event-payload";
import { buildTaskWakeupContent, taskWakeupAttributes } from "../task-wakeup";

/**
 * #748: an event wakeup folded every pending intake row into one unbounded
 * `<task-wakeup>`, and context_debug never counted the wakeup row, so a
 * webhook burst shipped prompts past the model window while the estimate
 * reported a fraction of the real size.
 */

function makeTask(threadId: string): Task {
	const now = new Date().toISOString();
	return {
		id: randomUUID(),
		type: "event",
		status: "claimed",
		trigger_spec: "webhook:bound",
		payload: null,
		thread_id: threadId,
		origin_thread_id: null,
		claimed_by: null,
		claimed_at: null,
		lease_id: null,
		next_run_at: null,
		last_run_at: null,
		run_count: 0,
		max_runs: null,
		requires: null,
		model_hint: null,
		no_history: 0,
		inject_mode: "results",
		depends_on: null,
		require_success: 0,
		alert_threshold: 3,
		consecutive_failures: 0,
		event_depth: 0,
		no_quiescence: 0,
		system_prompt_addition: null,
		heartbeat_at: null,
		result: null,
		error: null,
		created_at: now,
		created_by: null,
		modified_at: now,
		deleted: 0,
	} as Task;
}

describe("buildEventWakeupContent budget (#748)", () => {
	let db: Database;
	let siteId: string;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		siteId = randomUUID();
	});

	function insertIntake(threadId: string, payload: string, receivedAt: string): string {
		const id = randomUUID();
		insertDurableWork(db, {
			id,
			target_site_id: siteId,
			kind: "webhook_intake",
			payload,
			idempotency_key: randomUUID(),
			ref_id: threadId,
			source_site: siteId,
			received_at: receivedAt,
		});
		return id;
	}

	test("a 200-event burst over the budget splits across firings oldest-first, with no loss or duplicates", () => {
		const threadId = randomUUID();
		const task = makeTask(threadId);
		const ids: string[] = [];
		for (let i = 0; i < 200; i++) {
			const payload = JSON.stringify({ seq: i, pad: "p".repeat(900) });
			ids.push(
				insertIntake(threadId, payload, new Date(Date.UTC(2026, 11, 15, 0, 0, i)).toISOString()),
			);
		}

		const budget = 5_000;
		const firings: string[][] = [];
		for (let n = 0; n < 200; n++) {
			const result = buildEventWakeupContent(db, task, siteId, { budgetTokens: budget });
			if (result.durableClaims.length === 0) {
				expect(result.content).toBe("Execute scheduled task.");
				break;
			}
			expect(countTokens(result.content)).toBeLessThanOrEqual(budget + 200);
			const claimed = result.durableClaims.map((c) => c.id);
			const remaining = 200 - firings.flat().length - claimed.length;
			if (remaining > 0) {
				// Rows past the cap stay pending for the next firing, and the
				// wakeup says more are queued.
				expect(result.content).toContain(`remaining="${remaining}"`);
				const next = ids[firings.flat().length + claimed.length];
				expect(getDurableWork(db, next)?.claim_state).toBe("pending");
			} else {
				expect(result.content).not.toContain("remaining=");
			}
			firings.push(claimed);
		}

		expect(firings.length).toBeGreaterThan(1);
		expect(firings.flat()).toEqual(ids);
	});

	test("one row larger than the budget is truncated with a pointer to its full body; the next row waits", () => {
		const threadId = randomUUID();
		const task = makeTask(threadId);
		const bigBody = JSON.stringify({ blob: "q".repeat(100_000) });
		const bigId = insertIntake(threadId, bigBody, "2026-12-15T00:00:00.000Z");
		const nextId = insertIntake(
			threadId,
			JSON.stringify({ blob: "r".repeat(100_000) }),
			"2026-12-15T00:00:01.000Z",
		);

		const result = buildEventWakeupContent(db, task, siteId, { budgetTokens: 1_000 });

		expect(result.durableClaims.map((c) => c.id)).toEqual([bigId]);
		expect(countTokens(result.content)).toBeLessThan(1_300);
		const path = `/home/user/.wakeup-payloads/${bigId}.txt`;
		expect(result.content).toContain(path);
		expect(result.content).toContain("Event body truncated");
		const file = db.query("SELECT content FROM files WHERE path = ? AND deleted = 0").get(path) as {
			content: string;
		} | null;
		expect(file?.content).toBe(bigBody);
		expect(getDurableWork(db, nextId)?.claim_state).toBe("pending");

		// A re-fold of the same row (boot recovery reset it to pending) reuses
		// the stored body instead of colliding on the unique path.
		db.run("UPDATE durable_work SET claim_state = 'pending' WHERE id = ?", [bigId]);
		const again = buildEventWakeupContent(db, task, siteId, { budgetTokens: 1_000 });
		expect(again.durableClaims.map((c) => c.id)).toEqual([bigId]);
		expect(again.content).toContain(path);
	});
});

describe("context_debug counts the task wakeup (#748)", () => {
	let db: Database;
	let threadId: string;
	let userId: string;
	let wakeupText: string;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		userId = randomUUID();
		threadId = randomUUID();
		const now = "2026-12-15T00:00:00.000Z";
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[userId, "Test User", null, now, now, 0],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[threadId, userId, "web", "local", 0, "Wakeup", null, null, null, null, now, now, now, 0],
		);
		const payload = Array.from({ length: 5_000 }, (_, i) => `event-${i}`).join(" ");
		wakeupText = buildTaskWakeupContent(
			taskWakeupAttributes(
				{
					id: randomUUID(),
					type: "event",
					run_count: 0,
					last_run_at: null,
					consecutive_failures: 0,
				},
				now,
			),
			payload,
			[],
		);
		const insert = (role: string, content: string, at: string) =>
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), threadId, role, content, null, null, at, at, "local"],
			);
		insert("user", "watch the repo", "2026-12-15T00:00:00.000Z");
		insert("developer", wakeupText, "2026-12-15T00:01:00.000Z");
	});

	function wakeupChild(sections: ContextSection[]): ContextSection | undefined {
		return sections
			.find((s) => s.name === "history")
			?.children?.find((c) => c.name === "task-wakeup");
	}

	test("the cold path gives the wakeup its own history section and counts it in totalEstimated", () => {
		const expected = countTokens(wakeupText);
		const result = assembleContext({ db, threadId, userId, contextWindow: 1_000_000 });
		const child = wakeupChild(result.debug.sections);
		expect(child?.tokens ?? 0).toBeGreaterThan(expected * 0.9);
		expect(result.debug.totalEstimated).toBeGreaterThan(expected * 0.9);
	});

	test("budgetPressure accounts for the wakeup, which history reduction cannot shrink", () => {
		const expected = countTokens(wakeupText);
		const result = assembleContext({ db, threadId, userId, contextWindow: expected + 1_500 });
		expect(result.debug.budgetPressure).toBe(true);
	});

	test("the warm rebuild counts the wakeup but not the trailing volatile tail", () => {
		const volatileCtx = {
			content: "tail",
			stableContent: "",
			varyingContent: "tail",
			tokenEstimate: 1,
			stableTokenEstimate: 0,
			varyingTokenEstimate: 1,
			enrichmentStartIdx: 1,
			enrichmentEndIdx: 1,
			varyingEnrichmentStartIdx: 1,
			varyingEnrichmentEndIdx: 1,
			allVolatileLines: ["tail"],
			allVaryingLines: ["tail"],
			taskDigestLines: [],
			totalMemCount: 0,
		} as unknown as VolatileContext;
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "watch the repo" },
			{ role: "developer", content: wakeupText },
			{ role: "developer", content: "<task-wakeup-lookalike-tail/>" },
		];
		const sections = rebuildWarmSections({ cachedSections: [], storedMessages, volatileCtx });
		const child = wakeupChild(sections);
		expect(child?.tokens ?? 0).toBeGreaterThan(countTokens(wakeupText) * 0.9);
	});
});
