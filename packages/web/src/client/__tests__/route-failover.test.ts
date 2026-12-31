import { describe, expect, it } from "bun:test";
import type { TurnProvenanceInfo } from "@bound/client";
import { buildRouteFailover } from "../lib/route-failover";

// #391: the route-failover notice surfaces on the FIRST failover (compact),
// escalating to the full notice once a route fails repeatedly.

function turn(id: string, at: string, over: Partial<TurnProvenanceInfo> = {}): TurnProvenanceInfo {
	return {
		id,
		created_at: at,
		model_id: "gpt-6-sol",
		route_id: "hub:bedrock:sol",
		substituted_from: null,
		status: "ok",
		cost_usd: 0,
		attempts: null,
		...over,
	};
}

const failed = (route: string) => ({
	model_id: "gpt-6-sol",
	route_id: route,
	outcome: "route-error" as const,
	refusal_category: null,
	credit_redeemed: false,
	cost_usd: 0,
});

const label = (r: string) => (r.startsWith("msi") ? "MSI / codex" : "hub / bedrock");

describe("buildRouteFailover", () => {
	it("returns null when no route failed", () => {
		expect(buildRouteFailover([turn("t1", "2026-01-01T00:00:00Z")], label)).toBeNull();
	});

	it("surfaces a compact notice on the first failover", () => {
		const out = buildRouteFailover(
			[turn("t1", "2026-01-01T00:00:00Z", { attempts: [failed("msi:codex:sol")] })],
			label,
		);
		expect(out).toMatchObject({
			failedRoute: "MSI / codex",
			servingRoute: "hub / bedrock",
			failedCount: 1,
			compact: true,
			noticeId: "failover:msi:codex:sol:t1",
		});
	});

	it("escalates to the full notice at the threshold", () => {
		const turns = ["t1", "t2", "t3"].map((id, i) =>
			turn(id, `2026-01-01T00:0${i}:00Z`, { attempts: [failed("msi:codex:sol")] }),
		);
		const out = buildRouteFailover(turns, label);
		expect(out?.compact).toBe(false);
		expect(out?.failedCount).toBe(3);
		expect(out?.noticeId).toBe("failover:msi:codex:sol:t3");
	});

	it("returns null when the failing route is still serving", () => {
		const out = buildRouteFailover(
			[
				turn("t1", "2026-01-01T00:00:00Z", {
					route_id: "msi:codex:sol",
					attempts: [failed("msi:codex:sol")],
				}),
			],
			label,
		);
		expect(out).toBeNull();
	});

	it("ignores open turns for the window and the serving route (#1087)", () => {
		const out = buildRouteFailover(
			[
				turn("t1", "2026-01-01T00:00:00Z", { attempts: [failed("msi:codex:sol")] }),
				turn("t2", "2026-01-01T00:01:00Z", { route_id: "msi:codex:sol", status: "open" }),
			],
			label,
		);
		expect(out).toMatchObject({ servingRoute: "hub / bedrock", windowSize: 1 });
	});

	it("does not let open turns push failures out of the window (#1087)", () => {
		const turns = [
			turn("t1", "2026-01-01T00:00:00Z", { attempts: [failed("msi:codex:sol")] }),
			...["o1", "o2", "o3", "o4", "o5"].map((id, i) =>
				turn(id, `2026-01-01T00:0${i + 1}:00Z`, { status: "open" }),
			),
		];
		expect(buildRouteFailover(turns, label)?.failedCount).toBe(1);
	});
});
