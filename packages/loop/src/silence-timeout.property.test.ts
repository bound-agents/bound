import { expect, it } from "bun:test";
import fc from "fast-check";
import { scaledSilenceTimeout, withSilenceTimeout } from "./silence-timeout";

it("adds a minute at each exact 50k-token boundary above 100k, not before", () => {
	fc.assert(
		fc.property(fc.nat(600_000), fc.integer({ min: 1, max: 40 }), (base, step) => {
			const boundary = 100_000 + 50_000 * step;
			expect(scaledSilenceTimeout(base, boundary - 1)).toBe(base + (step - 1) * 60_000);
			expect(scaledSilenceTimeout(base, boundary)).toBe(base + step * 60_000);
			expect(scaledSilenceTimeout(base, boundary + 1)).toBe(base + step * 60_000);
		}),
		{ numRuns: 60 },
	);
});

it("preserves the yielded prefix and closes once on source failure or consumer return", async () => {
	const data = fc.array(fc.constantFrom("0", "1", "-1", "", "__proto__", "\0"), {
		minLength: 3,
		maxLength: 12,
	});
	await fc.assert(
		fc.asyncProperty(
			data,
			fc.nat(12),
			fc.constantFrom("failure", "return", "done"),
			async (values, pick, termination) => {
				const error = new Error("source failed");
				const count = termination === "done" ? values.length : pick % values.length;
				let reads = 0;
				let returns = 0;
				const source: AsyncIterable<string> = {
					[Symbol.asyncIterator]: () => ({
						async next() {
							const i = reads++;
							if (i < count) return { done: false, value: values[i] };
							if (termination === "failure") throw error;
							return { done: true, value: undefined };
						},
						async return() {
							returns++;
							return { done: true, value: undefined };
						},
					}),
				};
				const stream = withSilenceTimeout(source, 5_000);
				const received: string[] = [];
				// A consumer must enter a generator before return() can finalize its source.
				const limit = termination === "return" ? Math.max(1, count) : count;
				for (let i = 0; i < limit; i++) {
					const result = await stream.next();
					if (!result.done) received.push(result.value);
				}
				expect(received).toEqual(values.slice(0, count));
				if (termination === "failure") {
					expect(
						await stream.next().then(
							() => null,
							(err: unknown) => err,
						),
					).toBe(error);
				} else if (termination === "return") {
					expect((await stream.return(undefined)).done).toBe(true);
				} else {
					expect((await stream.next()).done).toBe(true);
				}
				expect((await stream.next()).done).toBe(true);
				expect(reads).toBe(termination === "return" ? limit : count + 1);
				expect(returns).toBe(
					termination === "failure" || (termination === "return" && count > 0) ? 1 : 0,
				);
			},
		),
		{ numRuns: 60 },
	);
});
