import { describe, expect, it } from "bun:test";
import { normalizeAgentName } from "../agent-name";
import { MAX_AGENT_NAME_LENGTH } from "../types";

describe("normalizeAgentName", () => {
	it("trims surrounding whitespace", () => {
		expect(normalizeAgentName("  Polaris \t")).toEqual({ ok: true, value: "Polaris" });
	});

	it("rejects an empty or whitespace-only name", () => {
		expect(normalizeAgentName("").ok).toBe(false);
		expect(normalizeAgentName("   ").ok).toBe(false);
	});

	it("accepts exactly the length cap and rejects one over", () => {
		expect(normalizeAgentName("x".repeat(MAX_AGENT_NAME_LENGTH))).toEqual({
			ok: true,
			value: "x".repeat(MAX_AGENT_NAME_LENGTH),
		});
		const over = normalizeAgentName("x".repeat(MAX_AGENT_NAME_LENGTH + 1));
		expect(over.ok).toBe(false);
		if (!over.ok) expect(over.error).toContain("cap");
	});

	it("rejects interior newlines and control characters", () => {
		expect(normalizeAgentName("Pol\naris").ok).toBe(false);
		expect(normalizeAgentName("Pol\u0000aris").ok).toBe(false);
		expect(normalizeAgentName("Pol\u007faris").ok).toBe(false);
	});

	it("keeps XML-special characters (the annotator escapes them)", () => {
		expect(normalizeAgentName('A&B <"x">')).toEqual({ ok: true, value: 'A&B <"x">' });
	});
});
