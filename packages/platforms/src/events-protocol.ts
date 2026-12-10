/**
 * Wire vocabulary of the MCP Events extension (SEP-3415), shared by the
 * in-process connector servers (`connectors/discord-server.ts`) and the
 * consuming `PlatformMcpRegistry`.
 *
 * Both ends speak protocol revision 2026-07-28 over an in-process
 * `InMemoryTransport`. The server advertises the extension under
 * `capabilities.extensions` in its `server/discover` result; the client
 * declares it under `clientCapabilities.extensions` in the per-request
 * `_meta` envelope that rides every request and notification. The webhook
 * delivery mode (`events/subscribe` / `events/unsubscribe`) is not offered:
 * a connector in the same process has no callback URL to POST to.
 */
import type { ClientExtension } from "@modelcontextprotocol/client";
import {
	ProtocolError,
	type ServerContext,
	type ServerExtension,
} from "@modelcontextprotocol/server";
import { z } from "zod";

/** Protocol revision the in-process connector connections are pinned to. */
export const PLATFORM_MCP_PROTOCOL_VERSION = "2026-07-28";

/** Extension identifier advertised under `capabilities.extensions`. */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

/** `_meta` key carrying the `events/stream` request id on every stream message. */
export const SUBSCRIPTION_ID_META = "io.modelcontextprotocol/subscriptionId";

/** Stream notifications a subscribing client receives; all carry the stream id in `_meta`. */
export const EVENTS_NOTIFICATION_METHODS = [
	"notifications/events/active",
	"notifications/events/event",
	"notifications/events/heartbeat",
	"notifications/events/error",
	"notifications/events/terminated",
] as const;

export type EventsNotificationMethod = (typeof EVENTS_NOTIFICATION_METHODS)[number];

/** Error codes the extension defines (alongside the base JSON-RPC `InvalidParams`). */
export const EventsErrorCode = {
	InvalidParams: -32602,
	NotFound: -32023,
	Forbidden: -32024,
	ResourceExhausted: -32025,
	Unsupported: -32026,
	CallbackEndpointError: -32027,
} as const;

/** Delivery modes the in-process connectors offer. */
export type DeliveryMode = "poll" | "push";

/** One event occurrence as carried by a poll result or a push notification. */
export interface EventOccurrence {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	/** Push only; poll carries the cursor at the response level. `null`/absent = no replay. */
	cursor?: string | null;
	_meta?: Record<string, unknown>;
}

/** Descriptor of one event type in an `events/list` result. */
export interface EventDescriptor {
	name: string;
	description?: string;
	delivery: DeliveryMode[];
	inputSchema: Record<string, unknown>;
	payloadSchema?: Record<string, unknown>;
}

/** Default heartbeat interval granted when the client suggests none. */
export const DEFAULT_HEARTBEAT_MS = 30_000;
/** Lower clamp on a suggested heartbeat interval (bounds idle-stream CPU). */
export const MIN_HEARTBEAT_MS = 1_000;
/** Upper clamp, kept below the 60–100 s idle timeouts common to intermediaries. */
export const MAX_HEARTBEAT_MS = 55_000;

/** Server default for `maxEvents` on `events/poll`. */
export const DEFAULT_POLL_MAX_EVENTS = 100;
/** Poll interval the connectors recommend via `nextPollMs`. */
export const SERVER_NEXT_POLL_MS = 2_000;
/** Client floor on the delay between polls, whatever `nextPollMs` says. */
export const CLIENT_POLL_FLOOR_MS = 1_000;
/** Ceiling on the client's poll-failure backoff. */
export const POLL_BACKOFF_CAP_MS = 60_000;

/**
 * Request timeout for the long-lived `events/stream` request. The heartbeat
 * watchdog is the liveness signal, so the SDK's 60 s default must not apply;
 * this is the largest delay `setTimeout` accepts without overflowing to 1 ms.
 */
export const STREAM_REQUEST_TIMEOUT_MS = 2_147_483_647;

/**
 * Grants a heartbeat interval for a stream. An absent suggestion receives the
 * default; a suggestion is honored within `[MIN_HEARTBEAT_MS, MAX_HEARTBEAT_MS]`
 * and clamped otherwise. The grant is authoritative.
 */
export function grantHeartbeatMs(suggested: number | undefined): number {
	if (suggested === undefined) return DEFAULT_HEARTBEAT_MS;
	return Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, Math.trunc(suggested)));
}

/** An absent cursor is identical to an explicit `null` ("start from now"). */
export function normalizeCursor(cursor: string | null | undefined): string | null {
	return cursor === undefined ? null : cursor;
}

/** Builds an extension error the SDK serializes as JSON-RPC `{code, message, data}`. */
export function eventsError(
	code: (typeof EventsErrorCode)[keyof typeof EventsErrorCode],
	message: string,
	data?: Record<string, unknown>,
): ProtocolError {
	return new ProtocolError(code, message, data);
}

/** Throws `Unsupported` when `mode` is not in the event type's `delivery` list. */
export function assertDeliveryOffered(descriptor: EventDescriptor, mode: DeliveryMode): void {
	if (!descriptor.delivery.includes(mode)) {
		throw eventsError(
			EventsErrorCode.Unsupported,
			`Event type ${descriptor.name} does not offer ${mode} delivery`,
			{ feature: "deliveryMode", value: mode },
		);
	}
}

/** Reads the stream id from a notification's `_meta`, or `undefined` when absent. */
export function readSubscriptionId(
	params: { _meta?: Record<string, unknown> } | undefined,
): string | number | undefined {
	const id = params?._meta?.[SUBSCRIPTION_ID_META];
	return typeof id === "string" || typeof id === "number" ? id : undefined;
}

const cursorField = z.string().nullable().optional();
// These are opaque JSON objects, not typed dictionaries. Zod's record parser
// drops the own "__proto__" property while making a copy. Validate the outer
// shape without rewriting keys; the values arrive from JSON-RPC as JSON.
const wireObject = z.custom<Record<string, unknown>>((value) => {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
});
const argumentsField = wireObject.optional();
const metaField = wireObject.optional();

const eventsListParamsSchema = z
	.object({ cursor: z.string().optional(), _meta: metaField })
	.passthrough();

export const eventsPollParamsSchema = z
	.object({
		name: z.string(),
		arguments: argumentsField,
		cursor: cursorField,
		maxAgeMs: z.number().int().min(0).optional(),
		maxEvents: z.number().int().min(1).optional(),
		_meta: metaField,
	})
	.passthrough();

export const eventsStreamParamsSchema = z
	.object({
		name: z.string(),
		arguments: argumentsField,
		cursor: cursorField,
		maxAgeMs: z.number().int().min(0).optional(),
		heartbeatMs: z.number().int().positive().optional(),
		_meta: metaField,
	})
	.passthrough();

const streamMeta = z.object({ _meta: metaField });

const errorObject = z.object({
	code: z.number().int(),
	message: z.string(),
	data: wireObject.optional(),
});

export const activeNotificationParamsSchema = streamMeta
	.extend({
		cursor: cursorField,
		truncated: z.boolean().optional(),
		heartbeatMs: z.number().int().positive(),
	})
	.passthrough();

export const eventNotificationParamsSchema = streamMeta
	.extend({
		eventId: z.string(),
		name: z.string(),
		timestamp: z.string(),
		data: wireObject,
		cursor: cursorField,
	})
	.passthrough();

export const heartbeatNotificationParamsSchema = streamMeta
	.extend({ cursor: cursorField })
	.passthrough();

/** Params of `notifications/events/error` and `notifications/events/terminated` (same shape). */
export const errorNotificationParamsSchema = streamMeta
	.extend({ error: errorObject })
	.passthrough();

export const eventsListResultSchema = z
	.object({
		events: z.array(
			z
				.object({
					name: z.string(),
					description: z.string().optional(),
					delivery: z.array(z.string()).optional(),
					inputSchema: wireObject.optional(),
					payloadSchema: wireObject.optional(),
				})
				.passthrough(),
		),
		nextCursor: z.string().optional(),
	})
	.passthrough();

export const eventsPollResultSchema = z
	.object({
		events: z.array(
			z
				.object({
					eventId: z.string(),
					name: z.string(),
					timestamp: z.string(),
					data: wireObject,
				})
				.passthrough(),
		),
		cursor: cursorField,
		truncated: z.boolean().optional(),
		hasMore: z.boolean().optional(),
		nextPollMs: z.number().optional(),
	})
	.passthrough();

/**
 * Bound's loop-activity signal from the platform registry to a connector
 * (not part of SEP-3415, so it stays outside the reserved
 * `notifications/events/*` prefix). `params` echoes the subscription's
 * arguments so the connector can locate the channel.
 */
export const ACTIVITY_NOTIFICATION = "notifications/bound/activity";

export const activityNotificationParamsSchema = z.object({
	params: wireObject,
	state: z.enum(["working", "idle"]),
});

/**
 * True when the connected server advertises the Events extension. A
 * 2026-07-28 connection reads it from the `server/discover` result; a client
 * connected through the 2025 `initialize` handshake has no discover result,
 * so its InitializeResult capabilities are consulted instead.
 */
export function serverAdvertisesEvents(client: {
	getDiscoverResult(): { capabilities: { extensions?: Record<string, unknown> } } | undefined;
	getServerCapabilities(): { extensions?: Record<string, unknown> } | undefined;
}): boolean {
	const discover = client.getDiscoverResult();
	const extensions = discover
		? discover.capabilities.extensions
		: client.getServerCapabilities()?.extensions;
	return extensions?.[EVENTS_EXTENSION_ID] !== undefined;
}

export type EventsHandlerResult = { resultType: "complete" } & Record<string, unknown>;
export type EventsStreamParams = z.infer<typeof eventsStreamParamsSchema>;
export type EventsPollParams = z.infer<typeof eventsPollParamsSchema>;

/** Per-connector handlers for the Events extension's request methods. */
export interface EventsServerHandlers {
	/** Single-page `events/list` result; `cursor` is accepted and no `nextCursor` is returned. */
	descriptors: readonly EventDescriptor[];
	stream(params: EventsStreamParams, ctx: ServerContext): Promise<EventsHandlerResult>;
	poll(params: EventsPollParams, ctx: ServerContext): Promise<EventsHandlerResult>;
}

/**
 * The Events extension as an SDK `ServerExtension` (`McpServer` `extensions`
 * option, SDK 2.5+): advertises `capabilities.extensions[EVENTS_EXTENSION_ID]`
 * and registers `events/list`, `events/stream`, and `events/poll` through the
 * extension context, which refuses core method names and duplicate handlers.
 * `setup` runs inside the `McpServer` constructor, so handlers must only touch
 * connector state when a request arrives, never at registration.
 */
export function eventsServerExtension(handlers: EventsServerHandlers): ServerExtension {
	return {
		id: EVENTS_EXTENSION_ID,
		setup(ctx) {
			ctx.setRequestHandler("events/list", { params: eventsListParamsSchema }, async () => ({
				resultType: "complete",
				events: [...handlers.descriptors],
			}));
			ctx.setRequestHandler("events/stream", { params: eventsStreamParamsSchema }, (params, c) =>
				handlers.stream(params, c),
			);
			ctx.setRequestHandler("events/poll", { params: eventsPollParamsSchema }, (params, c) =>
				handlers.poll(params, c),
			);
		},
	};
}

/**
 * The client side of the Events extension as an SDK `ClientExtension`
 * (`Client` `extensions` option, SDK 2.5+): advertises
 * `capabilities.extensions[EVENTS_EXTENSION_ID]` so a server knows this
 * client consumes `events/*`. The extension owns that entry: a hand-written
 * duplicate under `capabilities.extensions` fails `Client` construction.
 * Stream notifications are server-to-client notifications, which the
 * extension context cannot register, so their handlers stay on the client.
 */
export function eventsClientExtension(): ClientExtension {
	return { id: EVENTS_EXTENSION_ID, setup() {} };
}
