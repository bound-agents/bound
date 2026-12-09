import { expect, it } from "bun:test";
import fc from "fast-check";
import { PartialWedgeDetector } from "../partial-wedge.js";

const cursor = fc.constantFrom(null, "", "0", "1", "-1", "__proto__", "a:b|c");
const baseline = fc.oneof(
	fc.constant([] as []),
	cursor.map((value): [string | null] => [value]),
);
const observation = fc.record({ remoteDrift: fc.boolean(), changelogCursor: cursor });
const operation = fc.oneof(
	{ weight: 4, arbitrary: observation.map((value) => ({ kind: "observe" as const, value })) },
	{ weight: 1, arbitrary: baseline.map((args) => ({ kind: "reset" as const, args })) },
	{
		weight: 1,
		arbitrary: fc
			.constantFrom(0, -1, 0.5, NaN, Infinity)
			.map((value) => ({ kind: "bad", value }) as const),
	},
);

it("counts the qualifying suffix since the last baseline reset or reconnect", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 4 }),
			baseline,
			fc.array(operation, { minLength: 3, maxLength: 12 }),
			(threshold, initial, trace) => {
				const detector = new PartialWedgeDetector(threshold);
				detector.reset(...initial);
				let history = initial.map((changelogCursor) => ({ changelogCursor, remoteDrift: false }));
				let remaining = 0;
				for (const op of trace) {
					if (op.kind === "bad") {
						expect(() => new PartialWedgeDetector(op.value)).toThrow(RangeError);
					} else if (op.kind === "reset") {
						detector.reset(...op.args);
						history = op.args.map((changelogCursor) => ({ changelogCursor, remoteDrift: false }));
						remaining = 0;
					} else {
						const { changelogCursor } = op.value;
						history.push(op.value);
						const comparisons = history
							.slice(1)
							.map(
								(pass, i) =>
									pass.remoteDrift && pass.changelogCursor === history[i].changelogCursor,
							);
						const suffix = comparisons.length - 1 - comparisons.lastIndexOf(false);
						const trips = suffix === threshold;
						expect(detector.observe(op.value)).toEqual(
							trips
								? { action: "reconnect", stalledObservations: suffix, changelogCursor }
								: { action: "none", stalledObservations: suffix },
						);
						if (trips) history = [];
						remaining = trips ? 0 : suffix;
					}
					expect(detector.stalledObservations).toBe(remaining);
				}
			},
		),
		{ numRuns: 160 },
	);
});
