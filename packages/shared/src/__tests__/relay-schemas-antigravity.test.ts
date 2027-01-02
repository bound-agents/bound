/**
 * `oauth_provider_request` Antigravity actions (R-ET67–R-ET69).
 */
import { describe, expect, it } from "bun:test";
import { oauthProviderRequestPayloadSchema, parseNotifyWakeup } from "../relay-schemas";

const ok = (v: unknown) => oauthProviderRequestPayloadSchema.safeParse(v).success;

describe("oauthProviderRequestPayloadSchema Antigravity actions", () => {
	it("accepts complete with a code or a redirect URL", () => {
		expect(ok({ action: "complete", backend_id: "antigravity", session_id: "s", code: "c" })).toBe(
			true,
		);
		expect(
			ok({ action: "complete", backend_id: "codex", session_id: "s", redirect_url: "u" }),
		).toBe(true);
		expect(ok({ action: "complete", backend_id: "antigravity", session_id: "s", code: "" })).toBe(
			false,
		);
	});

	it("accepts confirm only with an account", () => {
		expect(
			ok({ action: "confirm", backend_id: "antigravity", session_id: "s", account: "a@b.co" }),
		).toBe(true);
		expect(ok({ action: "confirm", backend_id: "antigravity", session_id: "s" })).toBe(false);
	});

	it("accepts sign_out and rejects extra fields", () => {
		expect(ok({ action: "sign_out", backend_id: "antigravity" })).toBe(true);
		expect(ok({ action: "sign_out", backend_id: "antigravity", login: "x" })).toBe(false);
	});
});

// #1085 piece 14d (R-ET36, §4.3): route host -> starting host continuation.
describe("parseNotifyWakeup continuation form", () => {
	const rec = (id: string, role = "assistant") => ({
		id,
		role,
		content: "x",
		created_at: "2027-01-02T00:00:00.000Z",
	});
	const wake = (extra: Record<string, unknown> = {}) =>
		JSON.stringify({
			thread_id: "t",
			continues: "turn-1",
			wake_id: "w-1",
			records: [rec("m1"), rec("m2", "tool_call"), rec("m3", "tool_result")],
			...extra,
		});

	it("parses a complete continuation and keeps record IDs", () => {
		const parsed = parseNotifyWakeup(wake());
		expect(parsed.form).toBe("continuation");
		if (parsed.form !== "continuation") return;
		expect(parsed.value.records.map((r) => r.id)).toEqual(["m1", "m2", "m3"]);
		expect(parsed.value.continues).toBe("turn-1");
		expect(parsed.value.wake_id).toBe("w-1");
	});

	it("refuses a continuation missing wake_id or records, never falling back to legacy", () => {
		const noWake = JSON.parse(wake());
		delete noWake.wake_id;
		expect(parseNotifyWakeup(JSON.stringify(noWake)).form).toBe("continuation-invalid");
		const noRecords = JSON.parse(wake());
		delete noRecords.records;
		expect(parseNotifyWakeup(JSON.stringify(noRecords)).form).toBe("continuation-invalid");
	});

	it("refuses duplicate record IDs and a system role", () => {
		expect(parseNotifyWakeup(wake({ records: [rec("a"), rec("a")] })).form).toBe(
			"continuation-invalid",
		);
		expect(parseNotifyWakeup(wake({ records: [rec("a", "system")] })).form).toBe(
			"continuation-invalid",
		);
	});

	// S1: only the roles a turn records; S2: an ISO timestamp.
	it("refuses user and alert roles and a created_at that is not an ISO datetime", () => {
		for (const role of ["user", "alert"])
			expect(parseNotifyWakeup(wake({ records: [rec("a", role)] })).form).toBe(
				"continuation-invalid",
			);
		expect(parseNotifyWakeup(wake({ records: [{ ...rec("a"), created_at: "x" }] })).form).toBe(
			"continuation-invalid",
		);
		expect(
			parseNotifyWakeup(
				wake({ records: [{ ...rec("a"), created_at: "2027-01-02T00:00:00.000+09:00" }] }),
			).form,
		).toBe("continuation");
	});

	it("leaves legacy wakes untouched", () => {
		expect(parseNotifyWakeup(JSON.stringify({ thread_id: "t", message_id: "m" })).form).toBe(
			"legacy",
		);
	});
});
