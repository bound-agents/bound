import { expect, it } from "bun:test";
import fc from "fast-check";
import { ConcurrentCap } from "../concurrent-cap";

it("accounts for overlapping holders through rejection, success, error and abort", async () => {
	const key = fc.constantFrom("0", "1", "-1", "", "__proto__", "@|:");
	const operation = fc.record({
		key,
		kind: fc.constantFrom("start", "start", "finish", "error", "abort", "observe"),
	});
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 3 }),
			fc.array(operation, { minLength: 3, maxLength: 12 }),
			fc.boolean(),
			async (capacity, operations, eager) => {
				const cap = new ConcurrentCap(capacity);
				const owners = new Set<string>();
				const running = new Map<
					string,
					{
						finish: (outcome: "finish" | "error") => void;
						abort: AbortController;
						result: Promise<string>;
					}
				>();
				for (const { key: id, kind } of operations) {
					if (kind === "start" && !owners.has(id)) {
						const accepted = owners.size < capacity;
						const acquired = cap.acquire();
						expect(acquired).toBe(accepted);
						if (acquired) {
							owners.add(id);
							const gate = Promise.withResolvers<"finish" | "error">();
							const abort = new AbortController();
							const result = (async () => {
								try {
									const cancelled = new Promise<"abort">((resolve) =>
										abort.signal.addEventListener("abort", () => resolve("abort"), { once: true }),
									);
									const outcome = await Promise.race([gate.promise, cancelled]);
									if (outcome !== "finish") throw new Error(outcome);
									return outcome;
								} finally {
									cap.release();
								}
							})().catch((error: Error) => error.message);
							running.set(id, { finish: gate.resolve, abort, result });
						}
					} else if (
						(kind === "finish" || kind === "error" || kind === "abort") &&
						owners.delete(id)
					) {
						const holder = running.get(id);
						if (!holder) throw new Error(`Missing holder for ${id}`);
						if (kind === "abort") holder.abort.abort();
						else holder.finish(kind);
						expect(await holder.result).toBe(kind);
						running.delete(id);
					}
					if (eager || kind === "observe") expect(cap.current).toBe(owners.size);
				}
				expect(cap.capacity).toBe(capacity);
				expect(cap.current).toBe(owners.size);
				for (const holder of running.values()) holder.abort.abort();
				await Promise.all([...running.values()].map((holder) => holder.result));
				expect(cap.current).toBe(0);
			},
		),
		{ numRuns: 90 },
	);
});
