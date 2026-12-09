import { expect, it } from "bun:test";
import fc from "fast-check";
import { rankDepartures } from "../departure-sort";
import { sortTasks } from "../task-sort";

type Task = Parameters<typeof sortTasks>[0][number];
const now = Date.parse("2026-08-20T00:00:00Z");
const statuses = ["running", "claimed", "pending", "failed", "cancelled", "completed"] as const;
const times = [-2, -1, 0, 1, 2].map((delta) => new Date(now + delta).toISOString());
const missing = [null, "", "invalid"] as const;
const stamp = fc.constantFrom(...missing, ...times, "2026-08-20T01:00:00+01:00");
const rows = fc
	.array(
		fc.record({ status: fc.constantFrom(...statuses), next_run_at: stamp, last_run_at: stamp }),
		{ maxLength: 12 },
	)
	.map((items) =>
		items.map((row, i) => ({
			...row,
			id: String(i),
			type: "cron",
			displayName: String(i),
			schedule: null,
			hostName: null,
		})),
	);

// Enumerate equivalence buckets, independently of the production comparators.
const descending = [...times].reverse().map(Date.parse).concat(NaN);
const byStatus: Task["status"][][] = [
	["running"],
	["failed"],
	["pending", "claimed"],
	["cancelled"],
	["completed"],
];
const active = (task: Task) => task.status === "running" || task.status === "claimed";
const time = (stamp: string | null) => (stamp ? Date.parse(stamp) : NaN);
const sameTime = (left: number, right: number) => Object.is(left, right);

it("sortTasks flattens stable next-time, status, and last-time equivalence classes", () => {
	fc.assert(
		fc.property(rows, (input) => {
			for (const tasks of [input, [...input].reverse()]) {
				const before = structuredClone(tasks);
				const expected = descending.flatMap((next) =>
					byStatus.flatMap((statuses) =>
						descending.flatMap((last) =>
							tasks.filter(
								(task) =>
									sameTime(time(task.next_run_at), next) &&
									statuses.includes(task.status) &&
									sameTime(time(task.last_run_at), last),
							),
						),
					),
				);
				expect(sortTasks(tasks)).toEqual(expected);
				expect(tasks).toEqual(before);
			}
		}),
		{ numRuns: 150 },
	);
});

it("rankDepartures takes a stable prefix of active and upcoming equivalence classes", () => {
	fc.assert(
		fc.property(rows, fc.integer({ min: 0, max: 12 }), (input, limit) => {
			for (const tasks of [input, [...input].reverse()]) {
				const before = structuredClone(tasks);
				const activeTimes = times.map(Date.parse).concat(NaN);
				// Active runs can be overdue or unscheduled; only scheduled future rows qualify otherwise.
				const ranking = [
					...activeTimes.flatMap((next) =>
						tasks.filter((task) => active(task) && sameTime(time(task.next_run_at), next)),
					),
					...times
						.slice(2)
						.map(Date.parse)
						.flatMap((next) =>
							tasks.filter(
								(task) =>
									!active(task) &&
									task.status !== "completed" &&
									task.status !== "cancelled" &&
									sameTime(time(task.next_run_at), next),
							),
						),
				];
				expect(rankDepartures(tasks, limit, now)).toEqual(ranking.slice(0, limit));
				expect(tasks).toEqual(before);
			}
		}),
		{ numRuns: 150 },
	);
});
