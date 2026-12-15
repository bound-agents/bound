import { expect, test } from "bun:test";
import fc from "fast-check";
import { RouteHealth } from "../route-health";

const ids = ["0", "1", "-1", "", "__proto__", "a:b/c"] as const;
const operations = fc.array(
	fc.record({
		id: fc.constantFrom(...ids),
		kind: fc.constantFrom(
			"fail",
			"fail",
			"tick",
			"claim",
			"release",
			"success",
			"clear",
			"reset",
			"observe",
		),
		errorKind: fc.constantFrom("rate_limit", "server", "transport"),
		retryAfterMs: fc.constantFrom(undefined, 0, 1, 30_001, 14_400_001),
		delta: fc.constantFrom(-1, 0, 1),
	}),
	{ minLength: 3, maxLength: 12 },
);

test("route health matches a deadline/claim model with eager and delayed observations", () => {
	fc.assert(
		fc.property(operations, (ops) => {
			for (const eager of [true, false]) {
				let now = 0;
				const health = new RouteHealth(() => now);
				const model = new Map<
					string,
					{
						count: number;
						deadline: number;
						claimed: boolean;
						errorKind: string;
						resetBacked: boolean;
					}
				>();
				function observe() {
					// Observe aggregate recovery BEFORE querying individual routes, which may promote lazily.
					const cooling = Array.from(model).filter(([, x]) => x.deadline > now);
					const earliest = (predicate: (id: string) => boolean) =>
						cooling
							.map(([id, x]) => (predicate(id) ? x.deadline : Infinity))
							.reduce((a, b) => Math.min(a, b), Infinity);
					const all = earliest(() => true);
					expect(health.earliestRecovery()).toBe(all === Infinity ? null : all);
					const selected = earliest((id) => id !== "0");
					expect(health.earliestRecovery((id) => id !== "0")).toBe(
						selected === Infinity ? null : selected,
					);
					for (const id of ids) {
						const x = model.get(id);
						const expected = !x
							? { status: "healthy" }
							: x.deadline > now
								? {
										status: "backoff",
										consecutive_failures: x.count,
										next_trial_at: x.deadline,
										last_error_kind: x.errorKind,
										...(x.resetBacked ? { reset_backed: true } : {}),
									}
								: {
										status: "half_open",
										consecutive_failures: x.count,
										trial_in_flight: x.claimed,
									};
						expect(health.getState(id)).toEqual(expected);
						expect(health.isAvailable(id)).toBe(expected.status !== "backoff");
						expect(health.canTrial(id, { coldOrNewThread: true })).toBe(
							expected.status === "half_open" && !x?.claimed,
						);
						expect(health.canTrial(id, { coldOrNewThread: false })).toBe(false);
					}
				}
				for (const { id, kind, errorKind, retryAfterMs, delta } of ops) {
					const x = model.get(id);
					switch (kind) {
						case "fail": {
							const count = (x?.count ?? 0) + 1;
							let wait = 30_000;
							for (let n = 1; n < count; n++) wait = Math.min(wait * 2, 14_400_000);
							const deadline = now + (errorKind === "rate_limit" ? (retryAfterMs ?? wait) : wait);
							const resetBacked = errorKind === "rate_limit" && retryAfterMs !== undefined;
							model.set(id, { count, deadline, claimed: false, errorKind, resetBacked });
							health.recordFailure(id, { errorKind, retryAfterMs });
							break;
						}
						case "tick":
							now = Math.max(now, (x?.deadline ?? now + 30_000) + delta);
							break;
						case "claim": {
							const canClaim = x !== undefined && now >= x.deadline && !x.claimed;
							expect(health.beginTrial(id)).toBe(canClaim);
							if (canClaim) x.claimed = true;
							break;
						}
						case "release":
							if (x) x.claimed = false;
							health.releaseTrial(id);
							break;
						case "success":
							model.delete(id);
							health.recordSuccess(id);
							break;
						case "clear":
							model.delete(id);
							health.clear(id);
							break;
						case "reset":
							model.clear();
							health.reset();
							break;
						case "observe":
							observe();
							break;
					}
					if (eager) observe();
				}
				observe();
			}
		}),
		{ numRuns: 160 },
	);
});
