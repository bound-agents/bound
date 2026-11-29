import { describe, expect, it } from "bun:test";
import {
	type NotificationVariant,
	parseNotificationMessage,
} from "@bound/shared/notification-format";
import { formatNotification } from "../notification-injection";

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
});
