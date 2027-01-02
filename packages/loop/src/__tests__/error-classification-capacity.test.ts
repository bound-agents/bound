import { describe, expect, it } from "bun:test";
import { classifyRouteError, isRouteFailure } from "../error-classification";

/** The shape of the agent's `AgyGuestMemoryError` (R-ET56). */
class GuestMemoryError extends Error {
	readonly reason = "guest_memory" as const;
	readonly backoff = false;
}

describe("a start with no guest memory (R-ET56)", () => {
	it("classifies as capacity, still a route failure so the attempt may fail over", () => {
		const error = new GuestMemoryError("no memory after 60000 ms");
		expect(classifyRouteError(error)).toBe("capacity");
		expect(isRouteFailure(error)).toBe(true);
	});

	it("needs both the reason and the opt-out", () => {
		const backs = Object.assign(new Error("x"), { reason: "guest_memory", backoff: true });
		expect(classifyRouteError(backs)).not.toBe("capacity");
		const other = Object.assign(new Error("x"), { reason: "other", backoff: false });
		expect(classifyRouteError(other)).not.toBe("capacity");
	});
});
