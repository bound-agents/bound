import { expect, it } from "bun:test";
import fc from "fast-check";
import {
	eventNotificationParamsSchema,
	eventsPollParamsSchema,
	eventsStreamParamsSchema,
	grantHeartbeatMs,
	normalizeCursor,
	readSubscriptionId,
	SUBSCRIPTION_ID_META,
} from "../events-protocol.js";

it("round-trips valid raw poll/stream and notification frames without conflating falsy values", () => {
	const token = fc.constantFrom("0", "1", "-1", "", "__proto__", "|", ":", '\\"');
	const cursor = fc.oneof(token, fc.constant(null), fc.constant(undefined));
	const id = fc.oneof(token, fc.integer());
	fc.assert(
		fc.property(
			cursor,
			id,
			token,
			fc.integer({ min: 1, max: 100_000 }),
			(position, subId, key, heartbeatMs) => {
				const arguments_ = Object.fromEntries([[key, { ids: [] }]]);
				const params = {
					name: "event",
					cursor: position,
					arguments: arguments_,
					_meta: { [SUBSCRIPTION_ID_META]: subId },
				};
				const raw = JSON.parse(
					JSON.stringify({
						jsonrpc: "2.0",
						method: "events/stream",
						id: subId,
						params: { ...params, heartbeatMs },
					}),
				);
				const stream = eventsStreamParamsSchema.parse(raw.params);
				const poll = eventsPollParamsSchema.parse(JSON.parse(JSON.stringify(params)));
				for (const parsed of [stream, poll]) {
					expect(normalizeCursor(parsed.cursor)).toBe(position ?? null);
					expect(readSubscriptionId(parsed)).toBe(subId);
					expect(Object.entries(parsed.arguments ?? {})).toEqual(Object.entries(arguments_));
				}
				expect(grantHeartbeatMs(stream.heartbeatMs)).toBe(
					heartbeatMs < 1000 ? 1000 : Math.min(heartbeatMs, 55_000),
				);
				const msg = JSON.parse(
					JSON.stringify({
						...params,
						eventId: "0",
						timestamp: "2026-12-09T00:00:00Z",
						data: arguments_,
					}),
				);
				expect(Object.entries(eventNotificationParamsSchema.parse(msg).data)).toEqual(
					Object.entries(arguments_),
				);
			},
		),
		{ numRuns: 120 },
	);
});

it("rejects out-of-contract cursor, age, and heartbeat types rather than coercing them", () => {
	fc.assert(
		fc.property(fc.oneof(fc.integer(), fc.boolean(), fc.array(fc.string())), (cursor) => {
			expect(eventsStreamParamsSchema.safeParse({ name: "e", cursor }).success).toBe(false);
			expect(eventsPollParamsSchema.safeParse({ name: "e", cursor }).success).toBe(false);
			expect(eventsStreamParamsSchema.safeParse({ name: "e", heartbeatMs: 0 }).success).toBe(false);
			expect(eventsPollParamsSchema.safeParse({ name: "e", maxAgeMs: -1 }).success).toBe(false);
		}),
		{ numRuns: 40 },
	);
});
