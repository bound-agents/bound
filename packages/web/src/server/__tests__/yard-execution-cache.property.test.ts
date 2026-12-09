import { expect, it } from "bun:test";
import type { YardExecutionEvent } from "@bound/shared";
import fc from "fast-check";
import { YardExecutionCache } from "../yard-execution-cache";

const threads = ["0", "1", "-1", "", "__proto__", ":/[]"] as const;
const actions = fc.record({
	slot: fc.nat(threads.length * 2 - 1),
	action: fc.constantFrom("event", "duplicate", "complete", "fail", "late"),
});
type Transition = { event: YardExecutionEvent; terminal: boolean };

function replay(history: Transition[], thread: string): YardExecutionEvent[] {
	const closed = history.filter((row) => row.terminal).map((row) => row.event.trace_id);
	return history
		.map((row) => row.event)
		.filter(
			(event, i, stream) =>
				event.thread_id === thread &&
				!closed.includes(event.trace_id) &&
				stream.findIndex((e) => e.trace_id === event.trace_id && e.seq === event.seq) === i,
		)
		.sort((a, b) => a.seq - b.seq);
}

for (const eager of [true, false]) {
	it(`replays active Yard history to ${eager ? "an eager" : "a late"} subscriber`, () => {
		const lateAfterFailure = [
			{ slot: 0, action: "event" },
			{ slot: 0, action: "fail" },
			{ slot: 0, action: "late" },
		];
		fc.assert(
			fc.property(fc.array(actions, { minLength: 3, maxLength: 12 }), (steps) => {
				const cache = new YardExecutionCache();
				const history: Transition[] = [];
				const slots = threads.flatMap((thread_id) =>
					[0, 1].map(() => ({
						thread_id,
						trace: undefined as YardExecutionEvent | undefined,
						closed: undefined as YardExecutionEvent | undefined,
					})),
				);
				const observe = () => {
					for (const thread of [...threads, "absent"]) {
						const actual = cache.forThread(thread);
						const expected = replay(history, thread);
						// Across traces sequence numbers can tie; only their per-trace order is promised.
						expect(actual.map((e) => e.seq)).toEqual(expected.map((e) => e.seq));
						expect(actual).toHaveLength(expected.length);
						for (const event of expected) expect(actual).toContainEqual(event);
					}
				};
				for (const [i, op] of steps.entries()) {
					const slot = slots[op.slot];
					const prior = slot.trace;
					const terminal = Boolean(prior && (op.action === "complete" || op.action === "fail"));
					const late = op.action === "late" ? slot.closed : undefined;
					const event: YardExecutionEvent = late
						? {
								// A deadline can end a root while an async descendant is still unwinding.
								...late,
								seq: late.seq + 1,
								node_id: `effect:${i}`,
								parent_id: late.run_id,
								phase: "failed",
								node: { kind: "tool", name: "read" },
							}
						: !prior
							? {
									thread_id: slot.thread_id,
									trace_id: `${slot.thread_id}:${i}`,
									run_id: String(i),
									node_id: String(i),
									parent_id: null,
									seq: 1,
									phase: "started",
									node: { kind: "run", depth: 0 },
								}
							: terminal
								? {
										...prior,
										seq: prior.seq + 1,
										node_id: prior.run_id,
										parent_id: null,
										phase: op.action === "fail" ? "failed" : "completed",
										node: { kind: "run", depth: 0 },
									}
								: op.action === "duplicate"
									? {
											...prior,
											summary: "duplicate must not replace the first event",
										}
									: {
											...prior,
											seq: prior.seq + 1,
											node_id: `nested:${i}`,
											parent_id: prior.run_id,
											phase: "failed",
											node: { kind: "run", depth: 1 },
										};
					cache.add(event);
					history.push({ event, terminal });
					if (terminal || late) slot.closed = event;
					if (!late) slot.trace = terminal ? undefined : event;
					if (eager) observe();
				}
				observe();
			}),
			{ numRuns: 180, examples: [[lateAfterFailure]] },
		);
	});
}
