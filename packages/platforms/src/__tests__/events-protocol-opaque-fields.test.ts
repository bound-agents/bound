import { expect, it } from "bun:test";
import {
	eventNotificationParamsSchema,
	eventsPollParamsSchema,
	eventsStreamParamsSchema,
} from "../events-protocol.js";

it("preserves an own JSON property named __proto__ in event arguments and data", () => {
	const data = JSON.parse('{"__proto__":0}');
	for (const schema of [eventsPollParamsSchema, eventsStreamParamsSchema]) {
		expect(Object.entries(schema.parse({ name: "e", arguments: data }).arguments ?? {})).toEqual([
			["__proto__", 0],
		]);
	}
	const event = eventNotificationParamsSchema.parse({
		eventId: "e",
		name: "e",
		timestamp: "2026-12-09T00:00:00Z",
		data,
	});
	expect(Object.entries(event.data)).toEqual([["__proto__", 0]]);
});
