import { describe, expect, it } from "bun:test";
import { StepTimer } from "./step-timer";

describe("StepTimer (#1017)", () => {
	function start() {
		let now = 0;
		const printed: string[] = [];
		const timer = new StepTimer(
			"boot",
			1_000,
			() => now,
			(text) => printed.push(text),
		);
		timer.step("config");
		now = 200;
		timer.step("reseed");
		return { timer, printed, advanceTo: (ms: number) => (now = ms) };
	}

	it("prints nothing for a fast test that finished", () => {
		const { timer, printed, advanceTo } = start();
		advanceTo(999);
		timer.finish();
		timer.report();
		expect(printed).toEqual([]);
	});

	it("prints every step of a slow test", () => {
		const { timer, printed, advanceTo } = start();
		advanceTo(1_500);
		timer.finish();
		advanceTo(9_000);
		timer.report();
		expect(printed).toEqual(["[boot] 1500 ms in total\n  config: 200 ms\n  reseed: 1300 ms"]);
	});

	it("names the step that a failed or timed-out test stopped in", () => {
		const { timer, printed, advanceTo } = start();
		advanceTo(300);
		timer.report();
		expect(printed).toEqual([
			"[boot] 300 ms in total\n  config: 200 ms\n  reseed: 100 ms (did not finish)",
		]);
	});
});
