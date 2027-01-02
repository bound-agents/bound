import { describe, expect, it } from "bun:test";
import { RouteHealth } from "../route-health";

describe("capacity failures (R-ET56)", () => {
	it("put no route in backoff", () => {
		const health = new RouteHealth(() => 0);
		health.recordFailure("agy", { errorKind: "capacity" });
		expect(health.getState("agy")).toEqual({ status: "healthy" });
		health.recordFailure("agy", { errorKind: "server" });
		expect(health.getState("agy").status).toBe("backoff");
	});
});
