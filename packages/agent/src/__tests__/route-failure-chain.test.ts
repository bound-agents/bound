import { describe, expect, it } from "bun:test";
import { formatRouteFailureChain } from "../route-failure-chain";

describe("formatRouteFailureChain (#748)", () => {
	it("returns the final error alone when no route failed before it", () => {
		expect(formatRouteFailureChain("boom", [])).toBe("boom");
	});

	it("headlines the earliest request-scoped cause, not the last route's error", () => {
		const out = formatRouteFailureChain("Payment Required: monthly quota", [
			{ routeId: "bedrock-a", error: "prompt is too long: 1206928 tokens", requestScoped: true },
			{ routeId: "copilot", error: "Payment Required: monthly quota" },
		]);
		expect(out.startsWith("prompt is too long: 1206928 tokens [all 2 routes failed:")).toBe(true);
		expect(out).toContain("2. copilot: Payment Required: monthly quota");
	});

	it("keeps the final error as headline when no step was request-scoped", () => {
		const out = formatRouteFailureChain("quota", [
			{ routeId: "a", error: "401" },
			{ routeId: "b", error: "quota" },
		]);
		expect(out).toBe("quota [all 2 routes failed: 1. a: 401; 2. b: quota]");
	});

	it("names the single route and untried routes", () => {
		expect(
			formatRouteFailureChain(
				"quota",
				[{ routeId: "a", error: "quota" }],
				[{ route: "b", state: "backoff" }],
			),
		).toBe("quota [route a] [not tried: b: backoff]");
	});
});
