import { describe, expect, it } from "bun:test";
import type { McpAuthChallenge } from "@bound/core";
import {
	type NotificationVariant,
	parseNotificationMessage,
} from "@bound/shared/notification-format";
import { formatWakeText } from "../mcp-auth/wake";
import { formatNotification } from "../notification-injection";

function challenge(
	status: "resolved" | "failed",
	failure_reason: string | null = null,
	granted_scopes = "",
): McpAuthChallenge {
	return {
		id: "c-1",
		server_name: "github",
		status,
		failure_reason,
		granted_scopes,
	} as McpAuthChallenge;
}

// The transcript surfaces (#323) parse formatNotification's output back into a
// header + clean body. Every payload shape the writer emits must round-trip.
describe("formatNotification ↔ parseNotificationMessage", () => {
	const cases: Array<[Record<string, unknown>, NotificationVariant, string]> = [
		[
			{ type: "task_complete", task_name: "sync", result: "done" },
			"task_complete",
			'Task "sync" completed. Result: done',
		],
		[
			{ type: "task_complete", task_name: "sync" },
			"task_complete",
			'Task "sync" completed. Result: success',
		],
		[
			{ type: "advisory_created", title: "Cost", detail: "High" },
			"advisory_created",
			"New advisory: Cost. High",
		],
		[{ type: "advisory_created" }, "advisory_created", "New advisory: Untitled."],
		[{ type: "proactive", content: "**bold** note" }, "proactive", "**bold** note"],
		[{ type: "proactive" }, "proactive", ""],
		[
			{ type: "introspect", source_thread: "t-9", content: "line1\nline2" },
			"introspect",
			"line1\nline2",
		],
		[{ type: "introspect" }, "introspect", ""],
		[{ type: "weird", a: 1 }, "generic", '{"type":"weird","a":1}'],
		[
			{
				event_type: "mcp_auth_resolution",
				text: formatWakeText(challenge("resolved")),
			},
			"mcp_auth_resolution",
			'Authorization for MCP server "github" resolved.',
		],
		[
			{
				event_type: "mcp_auth_resolution",
				text: formatWakeText(challenge("failed", "access_denied", "")),
			},
			"mcp_auth_resolution",
			'Authorization for MCP server "github" failed: access_denied.\nThe server remains unauthenticated — no grant was obtained.',
		],
	];

	for (const [payload, variant, body] of cases) {
		it(`round-trips ${JSON.stringify(payload)}`, () => {
			const parsed = parseNotificationMessage(formatNotification(payload));
			expect(parsed?.variant).toBe(variant);
			expect(parsed?.body).toBe(body);
		});
	}

	it("carries the introspect source thread, defaulting to unknown", () => {
		expect(
			parseNotificationMessage(formatNotification({ type: "introspect", source_thread: "t-9" }))
				?.sourceThread,
		).toBe("t-9");
		expect(parseNotificationMessage(formatNotification({ type: "introspect" }))?.sourceThread).toBe(
			"unknown",
		);
	});

	it("does not treat a cache-warm poke as a notification", () => {
		expect(parseNotificationMessage(formatNotification({ type: "cache_warm_poke" }))).toBeNull();
	});

	it("stores the full wake text for the model and labels the card", () => {
		const text = formatWakeText(challenge("failed", "denied", "repo"));
		const stored = formatNotification({ event_type: "mcp_auth_resolution", text });
		expect(stored).toBe(`[notification] ${text}`);
		const parsed = parseNotificationMessage(stored);
		expect(parsed?.subtitle).toBe("MCP authorization failed");
		expect(parsed?.body).toContain("scopes held: repo");
		expect(parsed?.body).not.toContain("challenge c-1");
	});

	it("unwraps a legacy JSON-formatted MCP wake row", () => {
		const legacy = `[notification] ${JSON.stringify({
			notification_id: "challenge-wake:c-1:t",
			role: "developer",
			event_type: "mcp_auth_resolution",
			text: formatWakeText(challenge("resolved")),
			idempotency_key: "challenge-wake:c-1:t",
		})}`;
		expect(parseNotificationMessage(legacy)).toEqual({
			variant: "mcp_auth_resolution",
			title: "Notification",
			subtitle: "MCP authorization resolved",
			body: 'Authorization for MCP server "github" resolved.',
		});
	});
});
