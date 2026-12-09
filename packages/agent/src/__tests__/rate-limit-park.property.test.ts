import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, findTaskById, listPendingRateLimitParkTasksForThread } from "@bound/core";
import { LLMError } from "@bound/llm";
import fc from "fast-check";
import {
	cancelRateLimitParkTasks,
	decideRateLimitPark,
	parseRateLimitParkSpec,
	scheduleRateLimitResume,
} from "../rate-limit-park";

const now = 1_800_000_000_000;
const site = "test";
const keys = ["0", "1", "-1", "__proto__", "@|:"] as const;

it("parks only rate-limit errors with future resets inside the wait and chain budgets", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(429, 402, 529, 401, 500),
			fc.constantFrom(undefined, NaN, Infinity, Number.MAX_VALUE, -1, 0, 1, 40, 41),
			fc.integer({ min: 0, max: 5 }),
			(status, delta, attempts) => {
				const resetsAt = delta === undefined ? undefined : now + delta;
				const actual = decideRateLimitPark(
					new LLMError("provider error", "p", status, undefined, undefined, resetsAt),
					now,
					attempts,
					40,
				);
				const validDate = resetsAt !== undefined && Math.abs(resetsAt) <= 8.64e15;
				const reason = !validDate
					? "unknown_reset"
					: resetsAt <= now
						? "reset_passed"
						: resetsAt > now + 40
							? "beyond_cap"
							: attempts >= 3
								? "chain_exhausted"
								: null;
				const expected =
					status === 401 || status === 500
						? null
						: reason === null
							? { kind: "park", resetsAt, waitMs: delta }
							: { kind: "terminal", reason, ...(validDate ? { resetsAt } : {}) };
				expect(actual).toEqual(expected);
			},
		),
		{ numRuns: 110 },
	);
});

it("keeps at most the latest pending resume per thread across cancels and rejected replacements", () => {
	const op = fc.record({
		threadId: fc.constantFrom(...keys),
		model: fc.constantFrom("0", "", "__proto__", "a:@|"),
		kind: fc.constantFrom("park", "park", "cancel", "reject", "query"),
	});
	fc.assert(
		fc.property(fc.array(op, { minLength: 3, maxLength: 12 }), fc.boolean(), (ops, eager) => {
			using db = new Database(":memory:");
			applySchema(db);
			const pending = new Map<string, { taskId: string; runAt: string; model: string }>();
			function check() {
				for (const thread of keys) {
					const expected = pending.get(thread);
					const tasks = listPendingRateLimitParkTasksForThread(db, thread);
					expect(tasks.map((task) => [task.id, findTaskById(db, task.id)?.next_run_at])).toEqual(
						expected ? [[expected.taskId, expected.runAt]] : [],
					);
					if (expected)
						expect(parseRateLimitParkSpec(tasks[0].trigger_spec)).toMatchObject({
							model: expected.model,
							at: expected.runAt,
							route_id: null,
							attempt: 1,
						});
				}
			}
			for (const [index, { threadId, kind, model }] of ops.entries()) {
				const params = {
					threadId,
					model,
					modelHint: model,
					routeId: null,
					resetsAt: now + 1000 + index,
					attempt: 1,
				};
				if (kind === "park") {
					const result = scheduleRateLimitResume(db, site, params);
					expect(result.runAt).toBe(new Date(params.resetsAt + 2000).toISOString());
					pending.set(threadId, { ...result, model });
				} else if (kind === "cancel") {
					const expected = pending.get(threadId);
					expect(cancelRateLimitParkTasks(db, site, threadId)).toEqual(
						expected ? [expected.taskId] : [],
					);
					pending.delete(threadId);
				} else if (kind === "reject") {
					// A failed task insert must not destroy the existing pending resume.
					db.run(
						"CREATE TEMP TRIGGER reject_resume BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'test insert failure'); END",
					);
					try {
						expect(() => scheduleRateLimitResume(db, site, params)).toThrow("test insert failure");
					} finally {
						db.run("DROP TRIGGER reject_resume");
					}
				}
				if (eager || kind === "query") check();
			}
			check();
		}),
		{ numRuns: 45 },
	);
});
