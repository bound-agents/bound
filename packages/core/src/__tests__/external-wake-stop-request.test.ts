import { describe, expect, it } from "bun:test";
import {
	createExternalWakeStopRequest,
	type ExternalWakeStopForwardReport,
} from "../external-wake-answers";

// Piece 13 step 7 item 3: the starting host's requestStop through the thread_cancel forwarder.

function forwarder(reports: ExternalWakeStopForwardReport[] | Error) {
	const calls: unknown[] = [];
	const forward = async (
		threadId: string,
		boundary: undefined,
		scope: { wakeId: string; targetSiteId: string },
	) => {
		calls.push({ threadId, boundary, scope });
		if (reports instanceof Error) throw reports;
		return reports;
	};
	return { calls, requestStop: createExternalWakeStopRequest(forward) };
}

const TARGET = { threadId: "th1", routeSiteId: "route", wakeId: "w1" };

describe("createExternalWakeStopRequest", () => {
	it("asks only the route host, carrying the wake_id, and is true for a confirmed stop", async () => {
		const f = forwarder([{ site_id: "route", status: "answered", run_stopped: true }]);
		expect(await f.requestStop(TARGET)).toBe(true);
		expect(f.calls).toEqual([
			{ threadId: "th1", boundary: undefined, scope: { wakeId: "w1", targetSiteId: "route" } },
		]);
	});

	it("is false for every unconfirmed answer", async () => {
		for (const report of [
			{ site_id: "route", status: "answered", run_stopped: false },
			{ site_id: "route", status: "failed" },
			{ site_id: "route", status: "expired" },
			{ site_id: "route", status: "no_answer" },
			{ site_id: "route", status: "unreachable" },
			{ site_id: "route", status: "unsupported" },
			{ site_id: "other", status: "answered", run_stopped: true },
		] as ExternalWakeStopForwardReport[]) {
			expect(await forwarder([report]).requestStop(TARGET)).toBe(false);
		}
		expect(await forwarder([]).requestStop(TARGET)).toBe(false);
	});

	it("is false with no route host, without asking anyone", async () => {
		const f = forwarder([{ site_id: "route", status: "answered", run_stopped: true }]);
		expect(await f.requestStop({ ...TARGET, routeSiteId: null })).toBe(false);
		expect(f.calls).toHaveLength(0);
	});

	it("is false when the forwarder throws", async () => {
		expect(await forwarder(new Error("boom")).requestStop(TARGET)).toBe(false);
	});
});
