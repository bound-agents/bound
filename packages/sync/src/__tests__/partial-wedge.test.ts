import { describe, expect, it } from "bun:test";
import { DEFAULT_PARTIAL_WEDGE_THRESHOLD, PartialWedgeDetector } from "../partial-wedge.js";

const C1 = "2026-12-01T23:01:46.439Z_0000_hub";
const C2 = "2026-12-02T00:05:00.000Z_0000_hub";
const C3 = "2026-12-02T00:10:00.000Z_0000_hub";

const stalled = (cursor: string | null = C1) => ({ remoteDrift: true, changelogCursor: cursor });

/** A detector seeded the way WsSyncClient.handleOpen seeds it. */
function seeded(threshold: number, cursor: string | null = C1): PartialWedgeDetector {
	const detector = new PartialWedgeDetector(threshold);
	detector.reset(cursor);
	return detector;
}

describe("PartialWedgeDetector (#377)", () => {
	it("threshold 3 trips on the third qualifying pass, not earlier and not the fourth", () => {
		const detector = seeded(3);
		expect(detector.observe(stalled())).toEqual({ action: "none", stalledObservations: 1 });
		expect(detector.observe(stalled())).toEqual({ action: "none", stalledObservations: 2 });
		expect(detector.observe(stalled())).toEqual({
			action: "reconnect",
			stalledObservations: 3,
			changelogCursor: C1,
		});
		// One wedge, one request: the trip clears the baseline, so the fourth pass
		// (still on the old socket) does not trip again.
		expect(detector.stalledObservations).toBe(0);
		expect(detector.observe(stalled()).action).toBe("none");
	});

	it("the first pass counts against the open-time baseline", () => {
		const detector = seeded(1);
		expect(detector.observe(stalled()).action).toBe("reconnect");
	});

	it("changelog progress since open is not a stall", () => {
		const detector = seeded(3, C1);
		// The reconnect re-drain moved the cursor before the first pass.
		expect(detector.observe(stalled(C2))).toEqual({ action: "none", stalledObservations: 0 });
		expect(detector.observe(stalled(C2)).action).toBe("none");
		expect(detector.observe(stalled(C2)).action).toBe("none");
		expect(detector.observe(stalled(C2)).action).toBe("reconnect");
	});

	it("resets the count when the changelog cursor advances mid-run", () => {
		const detector = seeded(3, C1);
		detector.observe(stalled(C1));
		detector.observe(stalled(C1));
		expect(detector.stalledObservations).toBe(2);
		expect(detector.observe(stalled(C3))).toEqual({ action: "none", stalledObservations: 0 });
		expect(detector.observe(stalled(C3)).action).toBe("none");
		expect(detector.observe(stalled(C3)).action).toBe("none");
		expect(detector.observe(stalled(C3)).action).toBe("reconnect");
	});

	it("resets the count when a pass finds no remote drift", () => {
		const detector = seeded(2);
		detector.observe(stalled());
		expect(detector.observe({ remoteDrift: false, changelogCursor: C1 })).toEqual({
			action: "none",
			stalledObservations: 0,
		});
		expect(detector.observe(stalled()).action).toBe("none");
		expect(detector.observe(stalled()).action).toBe("reconnect");
	});

	it("a reconnect re-seed drops the count and re-bases on the new cursor", () => {
		const detector = seeded(3, C1);
		detector.observe(stalled(C1));
		detector.observe(stalled(C1));
		detector.reset(C2);
		expect(detector.stalledObservations).toBe(0);
		expect(detector.observe(stalled(C2)).stalledObservations).toBe(1);
		expect(detector.observe(stalled(C2)).stalledObservations).toBe(2);
		expect(detector.observe(stalled(C2)).action).toBe("reconnect");
	});

	it("a null open-time cursor is a baseline value", () => {
		const detector = seeded(2, null);
		expect(detector.observe(stalled(null)).stalledObservations).toBe(1);
		// The first cursor appearing is progress.
		expect(detector.observe(stalled(C1)).stalledObservations).toBe(0);
	});

	it("an unseeded detector spends its first observation on the baseline", () => {
		const detector = new PartialWedgeDetector(1);
		expect(detector.observe(stalled()).action).toBe("none");
		expect(detector.observe(stalled()).action).toBe("reconnect");
		detector.reset();
		expect(detector.observe(stalled()).action).toBe("none");
	});

	it("validates the threshold and defaults to 3", () => {
		expect(new PartialWedgeDetector().threshold).toBe(DEFAULT_PARTIAL_WEDGE_THRESHOLD);
		expect(DEFAULT_PARTIAL_WEDGE_THRESHOLD).toBe(3);
		expect(() => new PartialWedgeDetector(0)).toThrow(RangeError);
		expect(() => new PartialWedgeDetector(1.5)).toThrow(RangeError);
	});
});
