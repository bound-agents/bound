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

	it("names a host that did not confirm the stop, and a newer turn left running (#1077)", () => {
		const line = (host: string, status: string, extra = {}) => ({
			site_id: host,
			host,
			status,
			...extra,
		});
		expect(
			describeCancelResult({
				...result,
				run_stopped: false,
				stopped: [],
				hosts: [line("host-b", "no_answer"), line("host-c", "unreachable")],
			}),
		).toBe(
			"No run was stopped on the hosts that answered. Not confirmed on host-b, host-c: a turn there may still be running.",
		);
		expect(
			describeCancelResult({
				...result,
				run_stopped: false,
				stopped: [],
				hosts: [line("host-b", "answered", { run_stopped: false, run_spared: true, stopped: [] })],
			}),
		).toBe("A newer turn is still running on host-b.");
		// Once the run was stopped, a host that did not answer only served an earlier turn.
		expect(
			describeCancelResult({ ...result, stopped: ["run"], hosts: [line("host-b", "unreachable")] }),
		).toBeNull();
		expect(
			describeCancelResult({
				...result,
				stopped: ["run"],
				hosts: [line("host-b", "answered", { run_stopped: true, stopped: ["run"] })],
			}),
		).toBeNull();
	});
});
