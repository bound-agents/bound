import { describe, expect, it } from "bun:test";
import {
	advisoryDeleteEmits,
	buildAdvisoryChangedEvent,
	classifyAppliedAdvisory,
	deriveAdvisoryEventKeys,
} from "../advisory-events";
import type { Advisory } from "../types";

function advisory(overrides: Partial<Advisory> = {}): Advisory {
	return {
		id: "a1",
		type: "general",
		status: "proposed",
		title: "t",
		detail: "d",
		action: null,
		impact: null,
		evidence: null,
		proposed_at: "2026-01-01T00:00:00.000Z",
		defer_until: null,
		resolved_at: null,
		created_by: "site",
		thread_id: null,
		resolved_by: null,
		resolution_note: null,
		modified_at: "2026-01-01T00:00:00.000Z",
		deleted: 0,
		...overrides,
	};
}

describe("advisory events (#343)", () => {
	it("builds the event with stamp = resolved_at ?? defer_until ?? proposed_at", () => {
		expect(buildAdvisoryChangedEvent(advisory(), "created").stamp).toBe("2026-01-01T00:00:00.000Z");
		expect(
			buildAdvisoryChangedEvent(advisory({ status: "deferred", defer_until: "D" }), "status").stamp,
		).toBe("D");
		const approved = buildAdvisoryChangedEvent(
			advisory({
				status: "approved",
				defer_until: "D",
				resolved_at: "R",
				resolved_by: "op",
				resolution_note: "ship it",
			}),
			"status",
		);
		expect(approved).toMatchObject({
			status: "approved",
			stamp: "R",
			resolved_by: "op",
			resolution_note: "ship it",
		});
		expect(buildAdvisoryChangedEvent(advisory({ status: "approved" }), "deleted").status).toBe(
			"deleted",
		);
	});

	it("classifies synced rows as created / status / deleted, suppressing terminal deletes", () => {
		expect(classifyAppliedAdvisory(advisory())).toBe("created");
		expect(classifyAppliedAdvisory(advisory({ modified_at: "later" }))).toBe("status");
		expect(classifyAppliedAdvisory(advisory({ status: "approved", modified_at: "later" }))).toBe(
			"status",
		);
		expect(classifyAppliedAdvisory(advisory({ status: "approved", deleted: 1 }))).toBe("deleted");
		expect(classifyAppliedAdvisory(advisory({ status: "deferred", deleted: 1 }))).toBe("deleted");
		expect(classifyAppliedAdvisory(advisory({ status: "applied", deleted: 1 }))).toBeNull();
		expect(classifyAppliedAdvisory(advisory({ status: "dismissed", deleted: 1 }))).toBeNull();
		expect(advisoryDeleteEmits("proposed")).toBe(true);
		expect(advisoryDeleteEmits("applied")).toBe(false);
	});

	it("derives trigger keys per transition", () => {
		const ev = (a: Partial<Advisory>, t: "created" | "status" | "deleted") =>
			deriveAdvisoryEventKeys(buildAdvisoryChangedEvent(advisory(a), t));
		expect(ev({ type: "friction" }, "created")).toEqual(["advisory:created:friction"]);
		for (const status of ["approved", "dismissed", "applied", "deferred"] as const) {
			expect(ev({ status }, "status")).toEqual([`advisory:${status}:a1`, "advisory:resolved:a1"]);
		}
		expect(ev({ status: "proposed" }, "status")).toEqual(["advisory:proposed:a1"]);
		expect(ev({ status: "approved" }, "deleted")).toEqual(["advisory:resolved:a1"]);
	});
});
