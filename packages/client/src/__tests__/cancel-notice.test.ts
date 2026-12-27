import { describe, expect, it } from "bun:test";
import { describeCancelResult } from "../cancel-notice";

const result = { cancelled: true as const, thread_id: "t1", run_stopped: true };

describe("describeCancelResult (#993)", () => {
	it("says that messages were dropped, also when a run was stopped", () => {
		expect(describeCancelResult({ ...result, stopped: ["run", "queued_work"] })).toBe(
			"Queued messages will not start a turn.",
		);
		expect(describeCancelResult({ ...result, stopped: ["run"] })).toBeNull();
	});

	it("uses the caller's way to retry", () => {
		const failed = { ...result, stopped: ["run"], failed_steps: ["queued_work"] };
		expect(describeCancelResult(failed)).toContain("Cancel again to retry.");
		expect(describeCancelResult(failed, "Press X.")).toEndWith("may still run. Press X.");
	});

	it("says how many notifications wait for the next turn (#998)", () => {
		const one = { ...result, stopped: ["run"], waiting_notifications: 1 };
		expect(describeCancelResult(one)).toStartWith("1 queued notification waits");
		const two = { ...one, waiting_notifications: 2 };
		expect(describeCancelResult(two)).toStartWith("2 queued notifications wait ");
	});
});
