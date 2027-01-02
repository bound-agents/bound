import { describe, expect, it } from "bun:test";
import { externalWakeProbeAnswerSchema, externalWakeProbePayloadSchema } from "../relay-schemas";
import { RELAY_KIND_REGISTRY } from "../types";

// #1085 R-ET178 to R-ET181: the eviction question a peer asks the host of a wake's route.

describe("external_wake_probe", () => {
	it("is an async request kind", () => {
		expect(RELAY_KIND_REGISTRY.external_wake_probe).toEqual({ dispatch: "async" });
	});

	it("carries the wake and its task, both required", () => {
		expect(externalWakeProbePayloadSchema.parse({ wake_id: "w", task_id: "t" })).toEqual({
			wake_id: "w",
			task_id: "t",
		});
		expect(externalWakeProbePayloadSchema.safeParse({ wake_id: "w" }).success).toBe(false);
		expect(externalWakeProbePayloadSchema.safeParse({ task_id: "t" }).success).toBe(false);
		expect(externalWakeProbePayloadSchema.safeParse({ wake_id: "", task_id: "t" }).success).toBe(
			false,
		);
	});

	it("answers running, voided, refused, declined, or an ended turn with its ID, status and final message", () => {
		for (const status of ["running", "voided", "refused", "declined"])
			expect(externalWakeProbeAnswerSchema.parse({ status })).toEqual({ status });
		const ended = {
			status: "ended",
			turn_id: "turn-1",
			turn_status: "completed",
			final_message_id: null,
		};
		expect(externalWakeProbeAnswerSchema.parse(ended)).toEqual(ended);
		expect(externalWakeProbeAnswerSchema.safeParse({ status: "ended" }).success).toBe(false);
		expect(externalWakeProbeAnswerSchema.safeParse({ status: "stopped" }).success).toBe(false);
	});
});
