import { describe, expect, it } from "bun:test";
import {
	buildIntrospectNotificationPrefix,
	NOTIFICATION_TAG_PREFIX,
	PROACTIVE_NOTIFICATION_PREFIX,
	parseNotificationMessage,
} from "../notification-format";

describe("notification prefixes", () => {
	it("keeps the exact provenance tags the agent reads", () => {
		expect(NOTIFICATION_TAG_PREFIX).toBe("[notification]");
		expect(PROACTIVE_NOTIFICATION_PREFIX).toBe(
			"[notification from background task — agent-authored summary, unverified; verify against source thread before relying]",
		);
		expect(buildIntrospectNotificationPrefix("t-1")).toBe(
			"[introspect request from thread t-1 — agent-authored framing, unverified; verify against source thread before relying]",
		);
	});
});

describe("parseNotificationMessage", () => {
	it("parses a proactive notification and strips the disclaimer", () => {
		expect(parseNotificationMessage(`${PROACTIVE_NOTIFICATION_PREFIX} Build finished.`)).toEqual({
			variant: "proactive",
			title: "Notification",
			subtitle: "background task",
			body: "Build finished.",
		});
	});

	it("keeps multiline proactive bodies intact", () => {
		const parsed = parseNotificationMessage(
			`${PROACTIVE_NOTIFICATION_PREFIX} ## Summary\n\n- one\n- two`,
		);
		expect(parsed?.body).toBe("## Summary\n\n- one\n- two");
	});

	it("returns an empty body for a bare proactive tag", () => {
		expect(parseNotificationMessage(PROACTIVE_NOTIFICATION_PREFIX)?.body).toBe("");
	});

	it("parses an introspect request with its source thread", () => {
		expect(
			parseNotificationMessage(
				`${buildIntrospectNotificationPrefix("abc-123")} What happened?\nDetails`,
			),
		).toEqual({
			variant: "introspect",
			title: "Introspect",
			subtitle: "from abc-123",
			sourceThread: "abc-123",
			body: "What happened?\nDetails",
		});
		expect(parseNotificationMessage(buildIntrospectNotificationPrefix("x"))?.body).toBe("");
	});

	it("parses task_complete, advisory, and generic notifications", () => {
		expect(parseNotificationMessage('[notification] Task "nightly" completed. Result: ok')).toEqual(
			{
				variant: "task_complete",
				title: "Notification",
				subtitle: "task complete",
				body: 'Task "nightly" completed. Result: ok',
			},
		);
		expect(parseNotificationMessage("[notification] New advisory: Disk. Low space")).toEqual({
			variant: "advisory_created",
			title: "Notification",
			subtitle: "advisory",
			body: "New advisory: Disk. Low space",
		});
		expect(parseNotificationMessage('[notification] {"type":"x"}')).toEqual({
			variant: "generic",
			title: "Notification",
			body: '{"type":"x"}',
		});
		expect(parseNotificationMessage("[notification]")).toEqual({
			variant: "generic",
			title: "Notification",
			body: "",
		});
	});

	it("parses MCP authorization wakes into a labelled card", () => {
		const resolved =
			'[notification] Authorization for MCP server "gh" resolved (challenge c1).\nIf the call still serves this thread, re-issue it.\nIf not, no action is needed.';
		expect(parseNotificationMessage(resolved)).toEqual({
			variant: "mcp_auth_resolution",
			title: "Notification",
			subtitle: "MCP authorization resolved",
			body: 'Authorization for MCP server "gh" resolved.',
		});
		const failed =
			'[notification] Authorization for MCP server "gh" failed (challenge c1): invalid_grant.\nThe server remains unauthenticated — no grant was obtained.\nThe demand cannot be met as raised.';
		expect(parseNotificationMessage(failed)).toEqual({
			variant: "mcp_auth_resolution",
			title: "Notification",
			subtitle: "MCP authorization failed",
			body: 'Authorization for MCP server "gh" failed: invalid_grant.\nThe server remains unauthenticated — no grant was obtained.',
		});
	});

	it("unwraps legacy JSON-formatted MCP authorization rows", () => {
		const legacy = `[notification] ${JSON.stringify({
			notification_id: "challenge-wake:c1:t",
			role: "developer",
			event_type: "mcp_auth_resolution",
			text: 'Authorization for MCP server "gh" resolved (challenge c1).\nYou may re-issue it now.',
			idempotency_key: "challenge-wake:c1:t",
		})}`;
		expect(parseNotificationMessage(legacy)).toEqual({
			variant: "mcp_auth_resolution",
			title: "Notification",
			subtitle: "MCP authorization resolved",
			body: 'Authorization for MCP server "gh" resolved.',
		});
		// Unrecognized wake text still gets the MCP card, with the text as body.
		expect(
			parseNotificationMessage(
				`[notification] ${JSON.stringify({ event_type: "mcp_auth_resolution", text: "Other." })}`,
			),
		).toEqual({
			variant: "mcp_auth_resolution",
			title: "Notification",
			subtitle: "MCP authorization",
			body: "Other.",
		});
		// Other JSON payloads and malformed JSON stay generic.
		expect(parseNotificationMessage('[notification] {"event_type":"x"}')?.variant).toBe("generic");
		expect(parseNotificationMessage("[notification] {not json")?.variant).toBe("generic");
	});

	it("returns null for developer text that is not a notification", () => {
		for (const text of [
			"[cache-warm-poke] This is an automated cache-warming turn.",
			"[Task wakeup] run the thing",
			"[Client tool call expired]",
			"New PR opened: #140",
			"[notification]x",
			"",
		]) {
			expect(parseNotificationMessage(text)).toBeNull();
		}
	});
});
