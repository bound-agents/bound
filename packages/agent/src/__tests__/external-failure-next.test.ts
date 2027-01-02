import { describe, expect, it } from "bun:test";
import { externalFailureNext } from "../external-turn-runner";

// #1085 piece 14d (R-ET34, R-ET35): external route failure, known vs unknown outcome.
describe("externalFailureNext", () => {
	it("continues natively only when every tool outcome is known and budget remains", () => {
		expect(externalFailureNext({ toolOutcomesKnown: true, switchesUsed: 0, maxSwitches: 1 })).toBe(
			"continue_native",
		);
		expect(externalFailureNext({ toolOutcomesKnown: false, switchesUsed: 0, maxSwitches: 1 })).toBe(
			"interrupted",
		);
		expect(externalFailureNext({ toolOutcomesKnown: true, switchesUsed: 1, maxSwitches: 1 })).toBe(
			"end",
		);
		expect(externalFailureNext({ toolOutcomesKnown: false, switchesUsed: 1, maxSwitches: 1 })).toBe(
			"interrupted",
		);
	});
});
