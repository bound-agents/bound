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
