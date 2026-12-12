import { describe, expect, it } from "bun:test";
import {
	applyLiveMcpProgress,
	EMPTY_LIVE_TOOLS,
	formatElapsed,
	settleLiveTools,
	startLiveTools,
} from "../../lib/live-tool-activity";

// #628: the live in-flight tool tracker behind ToolCallCard's running cards.

describe("live tool activity", () => {
	it("starts calls once and keeps the first start time", () => {
		const a = startLiveTools(EMPTY_LIVE_TOOLS, [{ id: "t1", name: "boundless_bash" }], 1000);
		expect(a.get("t1")?.startedAt).toBe(1000);
		const b = startLiveTools(a, [{ id: "t1", name: "boundless_bash" }], 5000);
		expect(b).toBe(a);
		expect(b.get("t1")?.startedAt).toBe(1000);
	});

	it("starts calls with no progress line", () => {
		const s = startLiveTools(EMPTY_LIVE_TOOLS, [{ id: "t1", name: "bms_bash" }], 0);
		expect(s.get("t1")).toEqual({ id: "t1", name: "bms_bash", startedAt: 0, progress: null });
	});

	it("settles completed calls and ignores unknown ids", () => {
		const s = startLiveTools(
			EMPTY_LIVE_TOOLS,
			[
				{ id: "a", name: "x" },
				{ id: "b", name: "y" },
			],
			0,
		);
		const next = settleLiveTools(s, ["a"]);
		expect(next.has("a")).toBe(false);
		expect(next.has("b")).toBe(true);
		expect(settleLiveTools(next, ["zzz"])).toBe(next);
	});

	it("attaches MCP progress to the newest call for that tool or server", () => {
		let s = startLiveTools(EMPTY_LIVE_TOOLS, [{ id: "old", name: "github" }], 0);
		s = startLiveTools(s, [{ id: "new", name: "github" }], 10);
		s = applyLiveMcpProgress(s, {
			server: "github",
			tool: "search",
			progress: 3,
			total: 10,
			message: "indexing",
		});
		expect(s.get("new")?.progress).toBe("3/10 · indexing");
		expect(s.get("old")?.progress).toBeNull();
		expect(applyLiveMcpProgress(s, { server: "other", tool: "x", progress: 1 })).toBe(s);
	});

	it("formats elapsed clocks", () => {
		expect(formatElapsed(400)).toBe("0.4s");
		expect(formatElapsed(12_000)).toBe("12s");
		expect(formatElapsed(184_000)).toBe("3m 04s");
		expect(formatElapsed(3_720_000)).toBe("1h 02m");
		expect(formatElapsed(-5)).toBe("0.0s");
	});
});
