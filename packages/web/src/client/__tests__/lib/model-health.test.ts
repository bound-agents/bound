import { describe, expect, it } from "bun:test";
import {
	HEALTH_STATE_LABELS,
	modelHealthState,
	routeHealthDetail,
	routeHealthLabel,
} from "../../lib/model-health";

describe("model-health", () => {
	it("classifies model state", () => {
		expect(modelHealthState(undefined)).toBe("unknown");
		expect(modelHealthState([{ drained: true, health: "healthy" }])).toBe("none");
		expect(modelHealthState([{ drained: false, health: "backoff" }])).toBe("degraded");
		expect(modelHealthState([{ drained: false, health: "healthy" }])).toBe("healthy");
		expect(HEALTH_STATE_LABELS.unknown).toBe("Unknown");
	});
	it("labels routes with one vocabulary", () => {
		expect(routeHealthLabel({ drained: true, health: "healthy" })).toBe("Disabled");
		expect(routeHealthLabel({ drained: false, health: "half_open" })).toBe("Retrying");
		expect(routeHealthLabel({ drained: false, health: "unknown" })).toBe("Unknown");
		expect(routeHealthLabel({ drained: false, health: "backoff", next_trial_at: 120_000 }, 0)).toBe(
			"Backing off, retrying in 2m",
		);
	});
});

describe("routeHealthDetail", () => {
	it("appends the unknown reason, or the age of a peer report", () => {
		expect(
			routeHealthDetail(
				{ drained: false, health: "unknown", health_unknown_reason: "heartbeat_stale" },
				0,
			),
		).toBe("Unknown (host heartbeat is stale)");
		expect(
			routeHealthDetail(
				{
					drained: false,
					health: "healthy",
					health_source: "remote",
					health_observed_at: 0,
				},
				120_000,
			),
		).toBe("Healthy (reported 2m ago)");
		expect(routeHealthDetail({ drained: false, health: "unknown" }, 0)).toBe("Unknown");
		expect(
			routeHealthDetail(
				{ drained: false, health: "healthy", health_source: "local", health_observed_at: 0 },
				120_000,
			),
		).toBe("Healthy");
	});
});
