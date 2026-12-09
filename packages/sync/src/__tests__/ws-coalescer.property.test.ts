import { expect, it } from "bun:test";
import fc from "fast-check";
import { MicrotaskCoalescer } from "../ws-coalescer.js";

const items = fc.constantFrom("0", "1", "-1", "", "__proto__", "a:b|c", "😀");
const step = fc.oneof(
	{ weight: 3, arbitrary: items.map((item) => ({ kind: "add" as const, item })) },
	{ weight: 1, arbitrary: fc.constant({ kind: "yield" as const }) },
);

type Step = ReturnType<typeof step.generate>["value"];

it("groups FIFO adds by microtask boundary, with eager or delayed observation", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 12 }), async (trace) => {
			const expected: string[][] = [[]];
			for (const op of trace) {
				if (op.kind === "yield") expected.push([]);
				else expected[expected.length - 1].push(op.item);
			}

			for (const eager of [true, false]) {
				const delivered: string[][] = [];
				const coalescer = new MicrotaskCoalescer<string>((batch) => delivered.push(batch));
				let turn = 0;
				let added = 0;
				const steps: Step[] = [...trace, { kind: "yield" }];
				for (const op of steps) {
					if (op.kind === "add") {
						coalescer.add(op.item);
						added++;
					} else {
						await Promise.resolve();
						turn++;
						added = 0;
					}
					if (eager) {
						expect(coalescer.pendingCount).toBe(added);
						expect(delivered).toEqual(expected.slice(0, turn).filter((batch) => batch.length));
					}
				}
				expect(delivered).toEqual(expected.filter((batch) => batch.length));
			}
		}),
		{ numRuns: 100 },
	);
});

it("enqueues adds from inside the flush into a separate FIFO batch", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(items, { minLength: 1, maxLength: 6 }),
			fc.array(items, { minLength: 1, maxLength: 6 }),
			async (first, second) => {
				const delivered: string[][] = [];
				const coalescer = new MicrotaskCoalescer<string>((batch) => {
					delivered.push(batch);
					if (delivered.length === 1) for (const item of second) coalescer.add(item);
				});
				for (const item of first) coalescer.add(item);
				await Promise.resolve();
				expect(delivered).toEqual([first]);
				expect(coalescer.pendingCount).toBe(second.length);
				await Promise.resolve();
				expect(delivered).toEqual([first, second]);
				expect(coalescer.pendingCount).toBe(0);
			},
		),
		{ numRuns: 60 },
	);
});
