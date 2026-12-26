import { describe, expect, it } from "bun:test";
import { buildTaskWakeupContent, collapseTaskWakeups, taskWakeupAttributes } from "../task-wakeup";

// #724: a firing the agent scheduled from another thread reads as its own plan.

const base = {
	id: "task-1",
	type: "cron" as const,
	run_count: 0,
	last_run_at: null,
	consecutive_failures: 0,
	error: null as string | null,
	trigger_spec: '{"type":"cron","expression":"0 * * * *"}',
	origin_thread_id: null as string | null,
};
const FIRED = "2026-12-26T00:00:00.000Z";

function render(over: Partial<typeof base>): string {
	return buildTaskWakeupContent(taskWakeupAttributes({ ...base, ...over }, FIRED), "check CI", []);
}

describe("task wakeup attribution", () => {
	it("says the agent scheduled the task and from which thread", () => {
		expect(render({ origin_thread_id: "t-planning" })).toBe(
			`<task-wakeup id="task-1" type="cron" run="1" fired="${FIRED}" previous_run="none" previous_status="none" scheduled_by="you" origin_thread="t-planning">\ncheck CI\n</task-wakeup>`,
		);
	});

	it("claims no scheduler for a task with no origin thread", () => {
		expect(render({})).not.toContain("scheduled_by");
	});

	it("does not claim the agent scheduled an automatic usage-limit resume", () => {
		const text = render({
			origin_thread_id: "t-parked",
			trigger_spec: '{"type":"deferred","at":"x","reason":"rate_limit_park"}',
		});
		expect(text).not.toContain("scheduled_by");
	});

	it("still collapses an earlier attributed firing", () => {
		const row = (id: string, content: string) =>
			({ id, role: "developer", content, created_at: FIRED }) as never;
		const text = render({ origin_thread_id: "t-planning" });
		const [first, second] = collapseTaskWakeups([row("a", text), row("b", text)]);
		expect(first.content).toContain('collapsed="earlier firing; payload omitted"');
		expect(second.content).toBe(text);
	});
});

// #941: a retry must know that an earlier run may already have acted.
describe("task wakeup after an interrupted run", () => {
	const NOTE = "An earlier run of this task was interrupted";

	for (const error of ["interrupted by a host restart", "evicted due to heartbeat timeout"]) {
		it(`warns after "${error}" even when no run ever finished`, () => {
			const text = render({ error, consecutive_failures: 1 });
			expect(text).toContain('run="1"');
			expect(text).toContain('previous_status="interrupted"');
			expect(text).toContain(NOTE);
			expect(text).toContain("check CI");
		});
	}

	it("keeps the current wording for a first run, a recurring run and an ordinary failure", () => {
		const last_run_at = "2026-12-25T00:00:00.000Z" as never;
		for (const [over, status] of [
			[{}, "none"],
			[{ error: "", run_count: 3, last_run_at }, "succeeded"],
			[{ error: "model unavailable", consecutive_failures: 1, last_run_at }, "failed"],
		] as const) {
			const text = render(over);
			expect(text).toContain(`previous_status="${status}">\ncheck CI\n</task-wakeup>`);
		}
	});
});
