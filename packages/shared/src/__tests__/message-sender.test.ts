import { describe, expect, it } from "bun:test";
import {
	DEFAULT_AGENT_SENDER_NAME,
	resolveAssistantLabel,
	resolveUserMessageSender,
} from "../message-sender";

describe("resolveUserMessageSender", () => {
	it("uses the user_name stamped on the message metadata", () => {
		expect(
			resolveUserMessageSender({
				metadata: JSON.stringify({ user_id: "u1", user_name: "Kara" }),
				userDisplayName: "Someone Else",
			}),
		).toEqual({ kind: "user", name: "Kara" });
	});

	it("accepts an already-parsed metadata object", () => {
		expect(resolveUserMessageSender({ metadata: { user_name: "Kara" } })).toEqual({
			kind: "user",
			name: "Kara",
		});
	});

	it("falls back to the users-table display name when metadata carries no user_name", () => {
		expect(resolveUserMessageSender({ metadata: null, userDisplayName: "Kara" })).toEqual({
			kind: "user",
			name: "Kara",
		});
		expect(
			resolveUserMessageSender({ metadata: '{"tz_offset":-480}', userDisplayName: "Kara" }),
		).toEqual({ kind: "user", name: "Kara" });
	});

	it("returns a null user name when no identity is known", () => {
		expect(resolveUserMessageSender({ metadata: undefined })).toEqual({ kind: "user", name: null });
		expect(resolveUserMessageSender({ metadata: "not json", userDisplayName: "" })).toEqual({
			kind: "user",
			name: null,
		});
	});

	it("labels a main-agent message (sender_role=main) as the agent, not the operator", () => {
		expect(
			resolveUserMessageSender({
				metadata: JSON.stringify({ sender_role: "main" }),
				userDisplayName: "Kara",
			}),
		).toEqual({ kind: "agent", name: "agent" });
	});

	it("uses the agent's name for a main-agent message when one is available", () => {
		expect(
			resolveUserMessageSender({
				metadata: JSON.stringify({ sender_role: "main" }),
				agentName: "polaris",
			}),
		).toEqual({ kind: "agent", name: "polaris" });
	});

	it("treats sender_role=user as an operator message", () => {
		expect(
			resolveUserMessageSender({
				metadata: JSON.stringify({ sender_role: "user", user_name: "Kara" }),
			}),
		).toEqual({ kind: "user", name: "Kara" });
	});
});

describe("resolveUserMessageSender main-agent rows (#339)", () => {
	it("prefers the name stamped on the row over the live agent name", () => {
		expect(
			resolveUserMessageSender({
				metadata: JSON.stringify({ sender_role: "main", user_name: "Polaris" }),
				agentName: "Vega",
				userDisplayName: "Kara",
			}),
		).toEqual({ kind: "agent", name: "Polaris" });
	});

	it("keeps the frozen stamp after a rename", () => {
		const metadata = { sender_role: "main", user_name: "Old Name" };
		expect(resolveUserMessageSender({ metadata, agentName: "New Name" })).toEqual({
			kind: "agent",
			name: "Old Name",
		});
	});

	it("falls back to the live agent name when the stamp is missing or blank", () => {
		expect(
			resolveUserMessageSender({ metadata: { sender_role: "main" }, agentName: "Vega" }),
		).toEqual({ kind: "agent", name: "Vega" });
		expect(
			resolveUserMessageSender({
				metadata: { sender_role: "main", user_name: "   " },
				agentName: "Vega",
			}),
		).toEqual({ kind: "agent", name: "Vega" });
		expect(
			resolveUserMessageSender({
				metadata: { sender_role: "main", user_name: 42 },
				agentName: "Vega",
			}),
		).toEqual({ kind: "agent", name: "Vega" });
	});

	it("falls back to the default when neither stamp nor live name is set", () => {
		expect(
			resolveUserMessageSender({
				metadata: { sender_role: "main" },
				agentName: "  ",
				userDisplayName: "Kara",
			}),
		).toEqual({ kind: "agent", name: DEFAULT_AGENT_SENDER_NAME });
		expect(
			resolveUserMessageSender({ metadata: { sender_role: "main" }, agentName: null }),
		).toEqual({ kind: "agent", name: "agent" });
	});

	it("never uses the operator display name for a main-agent row", () => {
		const sender = resolveUserMessageSender({
			metadata: JSON.stringify({ sender_role: "main" }),
			userDisplayName: "Kara",
		});
		expect(sender.kind).toBe("agent");
		expect(sender.name).not.toBe("Kara");
	});

	it("does not apply the live agent name to operator rows", () => {
		expect(
			resolveUserMessageSender({ metadata: { user_name: "Kara" }, agentName: "Polaris" }),
		).toEqual({ kind: "user", name: "Kara" });
		expect(resolveUserMessageSender({ metadata: null, agentName: "Polaris" })).toEqual({
			kind: "user",
			name: null,
		});
	});
});

describe("resolveAssistantLabel", () => {
	it("returns the aux identity's name in an aux thread", () => {
		expect(resolveAssistantLabel({ auxAgentName: "reviewer", agentName: "Polaris" })).toBe(
			"reviewer",
		);
	});

	it("returns the main agent's name in a main thread", () => {
		expect(resolveAssistantLabel({ auxAgentName: null, agentName: "Polaris" })).toBe("Polaris");
		expect(resolveAssistantLabel({ agentName: "Polaris" })).toBe("Polaris");
	});

	it("trims both names", () => {
		expect(resolveAssistantLabel({ auxAgentName: "  scout  " })).toBe("scout");
		expect(resolveAssistantLabel({ agentName: "  Polaris " })).toBe("Polaris");
	});

	it("falls through a blank aux name to the main agent's name", () => {
		expect(resolveAssistantLabel({ auxAgentName: "   ", agentName: "Polaris" })).toBe("Polaris");
	});

	it("returns null when no name applies so the surface keeps its default", () => {
		expect(resolveAssistantLabel({})).toBeNull();
		expect(resolveAssistantLabel({ auxAgentName: null, agentName: null })).toBeNull();
		expect(resolveAssistantLabel({ auxAgentName: "", agentName: "  " })).toBeNull();
	});
});
