import { describe, expect, it } from "bun:test";
import { pausedRecovery, recoveryReason, type SyncRecoveryInfo } from "../sync-recovery";

function row(overrides: Partial<SyncRecoveryInfo> = {}): SyncRecoveryInfo {
	return {
		peer_site_id: "peer",
		replay_paused: true,
		first_missed_at: null,
		verification_blocked: null,
		merge_blocked: null,
		...overrides,
	};
}

describe("pausedRecovery", () => {
	it("returns the row only when the peer's outbound replay is paused", () => {
		expect(pausedRecovery([row()], "peer")).toEqual(row());
		expect(pausedRecovery([row({ replay_paused: false })], "peer")).toBeNull();
		expect(pausedRecovery([row()], "other")).toBeNull();
		expect(pausedRecovery(undefined, "peer")).toBeNull();
	});
});

describe("recoveryReason", () => {
	it("prefers a verification block, then a merge block, then the first missed write", () => {
		expect(
			recoveryReason(
				row({ verification_blocked: "deadline-exceeded", merge_blocked: "recovery merge blocked" }),
			),
		).toBe("recovery verification blocked: deadline-exceeded");
		expect(recoveryReason(row({ merge_blocked: "recovery merge blocked" }))).toBe(
			"recovery merge blocked",
		);
		expect(recoveryReason(row({ first_missed_at: "2026-12-30T10:00:00.000Z" }))).toBe(
			"awaiting recovery (first missed write: 2026-12-30T10:00:00.000Z)",
		);
		expect(recoveryReason(row())).toBe("awaiting recovery");
	});
});
