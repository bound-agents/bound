import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyMetricsSchema, applySchema, recordTurn, softDelete } from "@bound/core";
import fc from "fast-check";
import { predictCacheState } from "../cache-prediction";

const keys = ["0", "1", "-1", "", "__proto__", "[a]="] as const;
const clock = 1_800_000_000_000;
const action = fc.record({
	kind: fc.constantFrom("record", "record", "record", "delete", "observe"),
	key: fc.constantFrom(...keys),
	age: fc.constantFrom(0, 1, 2, 3),
	read: fc.constantFrom(null, 0, 1),
	write: fc.constantFrom(null, 0, 1),
});

test("cache prediction uses the most recent live turn, including same-ms records", () => {
	fc.assert(
		fc.property(fc.array(action, { minLength: 3, maxLength: 12 }), (steps) => {
			using db = new Database(":memory:");
			applySchema(db);
			applyMetricsSchema(db);
			const turns: Array<{ id: string; step: (typeof steps)[number]; live: boolean }> = [];
			const observe = (key: string) => {
				const latest = turns
					.toReversed()
					.filter((t) => t.live && t.step.key === key)
					.sort((a, b) => a.step.age - b.step.age)[0]?.step;
				const warm =
					latest && latest.age < 3 && ((latest.read ?? 0) > 0 || (latest.write ?? 0) > 0);
				expect(predictCacheState(db, key, 3, clock)).toBe(warm ? "warm" : "cold");
			};
			for (const step of steps) {
				if (step.kind === "record") {
					const id = recordTurn(
						db,
						{
							thread_id: step.key,
							model_id: "probe",
							tokens_in: 5,
							tokens_out: 1,
							created_at: new Date(clock - step.age).toISOString(),
							tokens_cache_read: step.read,
							tokens_cache_write: step.write,
						},
						"site",
					);
					turns.push({ id, step, live: true });
				} else if (step.kind === "delete") {
					const target = turns.findLast((t) => t.live && t.step.key === step.key);
					if (!target) continue;
					softDelete(db, "turns", target.id, "site");
					target.live = false;
				} else observe(step.key);
			}
			for (const key of keys) observe(key);
		}),
		{ numRuns: 24 },
	);
});
