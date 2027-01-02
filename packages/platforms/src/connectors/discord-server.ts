import { randomUUID } from "node:crypto";
import { PROVIDER_IMAGE_BASE64_MAX_BYTES, sniffImageMediaType } from "@bound/llm";
import { type Logger, mcpSdkOptions, type PlatformConnectorConfig } from "@bound/shared";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { z } from "zod";
import { compareCursors } from "../cursor-order.js";
import {
	ACTIVITY_NOTIFICATION,
	activityNotificationParamsSchema,
	assertDeliveryOffered,
	DEFAULT_POLL_MAX_EVENTS,
	type EventDescriptor,
	type EventOccurrence,
	EventsErrorCode,
	type EventsHandlerResult,
	type EventsPollParams,
	type EventsStreamParams,
	eventsError,
	eventsServerExtension,
	grantHeartbeatMs,
	normalizeCursor,
	SERVER_NEXT_POLL_MS,
	SUBSCRIPTION_ID_META,
} from "../events-protocol.js";
import type { PlatformCommandSpec } from "../platform-commands.js";
import { createTypingTracker, type TypingTracker } from "./discord-typing.js";

// Discord.js types imported dynamically to avoid hard dep at module load
type DiscordClient = import("discord.js").Client;
type DiscordMessage = import("discord.js").Message;
type DiscordInteraction = import("discord.js").Interaction;

/** Local type for event data attachments (supports file_ref not in @bound/llm ContentBlock) */
type EventAttachment =
	| {
			type: "image";
			filename?: string;
			source: { type: "base64"; media_type: string; data: string };
	  }
	| {
			type: "file";
			filename: string;
			size: number;
			media_type?: string;
			source: { type: "base64"; data: string };
	  }
	| { type: "file_ref"; file_id: string; filename: string; size: number };

/** Non-image attachments at or above this size are surfaced as metadata only. */
const ATTACHMENT_FILE_REF_THRESHOLD = 1024 * 1024;

/** Exact base64-encoded length of `rawBytes` bytes (with padding). */
function base64EncodedLength(rawBytes: number): number {
	return Math.ceil(rawBytes / 3) * 4;
}

/**
 * Map one downloaded Discord attachment to its event-data block. A sniffable
 * image whose base64 encoding fits `PROVIDER_IMAGE_BASE64_MAX_BYTES` becomes
 * an inline-base64 image block; the platform registry rewrites it to a
 * persisted `files` row + `file_ref` before the event is stored (#506).
 * Larger images are never persisted — Stage 5b would drop them at inference
 * time anyway, and a multi-MB `files` row risks oversized sync frames — so
 * they surface as metadata-only `file_ref` blocks, like large non-image
 * files. A non-image file under `ATTACHMENT_FILE_REF_THRESHOLD` becomes an
 * inline-base64 `file` block, which the registry likewise persists to `files`
 * and rewrites to a block naming the file's id and workspace path (#1121).
 */
function toEventAttachment(
	attachment: { id: string; name: string; size: number; contentType?: string | null },
	bytes: Uint8Array,
): EventAttachment {
	const mediaType = sniffImageMediaType(bytes);
	if (mediaType && base64EncodedLength(bytes.byteLength) <= PROVIDER_IMAGE_BASE64_MAX_BYTES) {
		return {
			type: "image",
			filename: attachment.name,
			source: {
				type: "base64",
				media_type: mediaType,
				data: Buffer.from(bytes).toString("base64"),
			},
		};
	}
	if (mediaType) {
		return {
			type: "file_ref",
			file_id: attachment.id,
			filename: attachment.name,
			size: bytes.byteLength,
		};
	}
	if (
		attachment.size >= ATTACHMENT_FILE_REF_THRESHOLD ||
		bytes.byteLength >= ATTACHMENT_FILE_REF_THRESHOLD
	) {
		return {
			type: "file_ref",
			file_id: attachment.id,
			filename: attachment.name,
			size: Math.max(attachment.size, bytes.byteLength),
		};
	}
	return {
		type: "file",
		filename: attachment.name,
		size: bytes.byteLength,
		...(attachment.contentType ? { media_type: attachment.contentType } : {}),
		source: { type: "base64", data: Buffer.from(bytes).toString("base64") },
	};
}

/** Discord application command type for slash (CHAT_INPUT) commands. */
const CHAT_INPUT_COMMAND_TYPE = 1;

interface ManagedAppCommand {
	name: string;
	description: string;
	options: Array<{ name: string; description: string; required: boolean; type: number }>;
}

/**
 * Minimal structural view of discord.js's `ApplicationCommandManager` — only
 * the per-command endpoints. The bulk-overwrite `set()` is deliberately not
 * used: it maps to `PUT /applications/{id}/commands`, which deletes every
 * global command missing from the list, including ones registered out of
 * band (e.g. the "File for Later" message context-menu command).
 */
interface CommandManagerLike {
	fetch(): Promise<{ values(): Iterable<{ id: string; name: string; type?: number }> }>;
	create(data: ManagedAppCommand): Promise<unknown>;
	edit(id: string, data: ManagedAppCommand): Promise<unknown>;
}

/**
 * Non-destructive registration (#505): fetch the existing global commands,
 * edit a managed slash command in place when one with the same name exists,
 * create it otherwise. Commands this connector does not manage — other slash
 * commands, user/message context-menu commands — are never touched.
 */
async function upsertManagedCommands(
	client: DiscordClient,
	managed: ManagedAppCommand[],
): Promise<void> {
	const manager = client.application?.commands as unknown as CommandManagerLike | undefined;
	if (!manager) return;
	const existing = await manager.fetch();
	const slashByName = new Map<string, string>();
	for (const cmd of existing.values()) {
		// Names are unique per command TYPE; a context-menu command may share a
		// slash command's name, so only CHAT_INPUT entries are edit targets.
		if ((cmd.type ?? CHAT_INPUT_COMMAND_TYPE) === CHAT_INPUT_COMMAND_TYPE) {
			slashByName.set(cmd.name, cmd.id);
		}
	}
	for (const cmd of managed) {
		const id = slashByName.get(cmd.name);
		if (id) await manager.edit(id, cmd);
		else await manager.create(cmd);
	}
}

/**
 * Throws `Forbidden` if the bot definitively cannot view the target channel of
 * a `message.received` subscription. DMs are exempt — they are gated by the
 * `allowed_users` allowlist, not per-channel permissions, and carry no
 * `guild`/`permissionsFor`. A guild channel is rejected ONLY on a definitive
 * negative: the channel is fetched, its guild + bot member + channel
 * permissions all resolve, and `ViewChannel` is absent. Every unresolvable
 * case (fetch throws, channel missing, cold guild-member cache, no
 * `permissionsFor`) is treated as "cannot confirm" and does NOT throw — a
 * subscription-time gate must not nuke a legitimate handle just because the
 * cache is cold during a failover reconnect. The extension error code rides
 * on the JSON-RPC error so the registry can tell a permanent access denial
 * (roll the handle back) from a transient stream failure (leave it, retry).
 */
async function assertBotCanViewChannel(client: DiscordClient, channelId: string): Promise<void> {
	let channel: unknown;
	try {
		channel = await client.channels.fetch(channelId);
	} catch {
		return; // transient/unresolvable — do not block
	}
	if (!channel) return;
	const c = channel as {
		isDMBased?: () => boolean;
		guild?: { members?: { me?: unknown } };
		permissionsFor?: (member: unknown) => { has: (flag: bigint) => boolean } | null;
	};
	// DMs are gated by allowed_users, not channel permissions.
	if (c.isDMBased?.() === true) return;
	const me = c.guild?.members?.me;
	if (!me || typeof c.permissionsFor !== "function") return; // unresolvable — do not block
	const perms = c.permissionsFor(me);
	if (!perms) return; // unresolvable — do not block
	if (!perms.has(PermissionFlagsBits.ViewChannel)) {
		throw eventsError(
			EventsErrorCode.Forbidden,
			`Cannot subscribe to channel ${channelId}: bot lacks View Channel permission`,
			{ reason: "missing_view_channel" },
		);
	}
}

/** One live `events/stream` request (push subscription). */
interface StreamSubscription {
	/** JSON-RPC id of the `events/stream` request; echoed in every stream message's `_meta`. */
	streamId: string | number;
	eventName: string;
	params: Record<string, unknown>;
	/** Position the server has checked up to; carried by heartbeats. */
	position: string;
	heartbeatMs: number;
	heartbeatTimer: ReturnType<typeof setTimeout> | null;
	notify: (method: string, params: Record<string, unknown>) => void;
	release: () => void;
}

/** Event types this connector offers. Both are emit-only with snowflake replay. */
const EVENT_DESCRIPTORS: EventDescriptor[] = [
	{
		name: "message.received",
		description: "Discord message received from a user",
		delivery: ["push", "poll"],
		inputSchema: {
			type: "object",
			properties: {
				channel_id: {
					type: "string",
					description: "Discord channel ID to subscribe to",
				},
			},
			required: ["channel_id"],
		},
		payloadSchema: {
			type: "object",
			properties: {
				author: {
					type: "object",
					properties: {
						id: { type: "string" },
						username: { type: "string" },
						display_name: { type: "string" },
					},
				},
				channel_id: { type: "string" },
				guild_id: { type: ["string", "null"], description: "null for DMs" },
				channel_name: { type: "string" },
				content: { type: "string" },
				attachments: {
					type: "array",
					description:
						"Images as image blocks (persisted to Bound files and delivered as file_ref); non-image files under 1 MiB as file blocks persisted to Bound files (file_id, path, filename, media_type, size); larger files as file_ref metadata",
					items: { type: "object" },
				},
				message_id: { type: "string" },
			},
			required: ["author", "channel_id", "guild_id", "content", "attachments", "message_id"],
		},
	},
	{
		name: "interaction.received",
		description: "Discord interaction (slash command or context menu) received",
		delivery: ["push", "poll"],
		inputSchema: {
			type: "object",
			properties: {},
			required: [],
		},
		payloadSchema: {
			type: "object",
			properties: {
				callback_id: { type: "string" },
				interaction_type: { type: "string", enum: ["slash_command", "context_menu"] },
				user: {
					type: "object",
					properties: {
						id: { type: "string" },
						username: { type: "string" },
						display_name: { type: "string" },
					},
				},
				channel_id: { type: "string" },
				command: {
					type: "object",
					description: "Slash commands only",
					properties: { name: { type: "string" }, options: { type: "object" } },
				},
				target_message: {
					type: "object",
					description: "Context-menu commands only",
					properties: {
						content: { type: "string" },
						author: { type: "object" },
						attachments: { type: "array", items: { type: "object" } },
					},
				},
			},
			required: ["callback_id", "interaction_type", "user", "channel_id"],
		},
	},
];

/** Ring-buffer capacity for emit-only replay. */
const EVENT_BUFFER_CAPACITY = 1000;

function maxCursor(a: string, b: string): string {
	return compareCursors(a, b) >= 0 ? a : b;
}

function matchesParams(params: Record<string, unknown>, data: Record<string, unknown>): boolean {
	return Object.entries(params).every(([key, value]) => data[key] === value);
}
interface BufferedEvent {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	/**
	 * Cursor is the Discord-issued snowflake (msg.id / interaction.id), which
	 * is monotonic per channel, globally unique, and survives daemon restarts.
	 * Using an in-process counter here previously caused a cursor collision
	 * after restart: a fresh `nextCursor = 1` would re-emit cursor "1" while
	 * the persisted handle.cursor in DB still held "1" from the prior delivery,
	 * so deliverBatch's `compareCursors > 0` filter dropped every "first
	 * message after restart" as a stale replay. Snowflakes monotonically
	 * advance (~ms-precision timestamp + worker + sequence), so collisions
	 * across restarts are not a thing.
	 */
	cursor: string;
}

/** Interaction store entry */
interface StoredInteraction {
	interaction: DiscordInteraction;
	createdAt: number;
}

/** Settings a running connector applies without a restart (#900). */
export type LiveConnectorSettings = Pick<PlatformConnectorConfig, "allowed_users">;

/** McpServer plus the live settings hook the reload path drives. */
export interface DiscordMcpServer extends McpServer {
	/** Apply a new `allowed_users` list to every gate from the next event on. */
	updateConfig(settings: LiveConnectorSettings): void;
}

/**
 * Factory function to create a Discord MCP Server.
 *
 * Returns a configured MCP Server that:
 * - Advertises the MCP Events extension (SEP-3415) under `capabilities.extensions`
 * - Lists event types via `events/list`, offering push (`events/stream`) and poll (`events/poll`)
 * - Exposes discord_send_message and discord_respond_interaction tools
 * - Filters by allowlist
 * - Handles attachments (images and small non-image files persisted as Bound files by the registry; large files as file_ref metadata)
 */
export function createDiscordServer(
	config: PlatformConnectorConfig,
	client: DiscordClient,
	logger: Logger,
	commands?: PlatformCommandSpec[],
): DiscordMcpServer {
	// Every gate reads `live` at event time, so updateConfig() takes effect on
	// the next message or interaction without touching the gateway client.
	const live: PlatformConnectorConfig = { ...config, allowed_users: [...config.allowed_users] };
	const mcpServer = new McpServer(
		{
			name: "discord-mcp",
			version: "1.0.0",
		},
		{
			...mcpSdkOptions(logger, { server: "discord-mcp" }),
			// Events extension (SEP-3415) via the SDK extension mechanism: it owns
			// `capabilities.extensions[EVENTS_EXTENSION_ID]` and the three request
			// handlers. The handlers are hoisted function declarations below, so
			// they exist at construction but touch connector state only per request.
			extensions: [
				eventsServerExtension({
					descriptors: EVENT_DESCRIPTORS,
					stream: handleEventsStream,
					poll: handleEventsPoll,
				}),
			],
			// Server-level orientation prose, surfaced to threads bound to this
			// connector via PlatformMcpRegistry.getInstructionsForThread(). This
			// is the decoupled channel for connector-specific guidance: bound
			// core makes no claims about a connector's tools or formatting — the
			// connector authors its own. Send semantics and the character limit
			// are already self-described by the send tool's description/schema;
			// this carries only the Discord markdown dialect, which has no other
			// protocol-native home.
			instructions:
				"Discord formatting: **bold**, *italic*, __underline__, ~~strikethrough~~, " +
				"`inline code`, ```code blocks```, > block quotes, >>> multi-line quotes, " +
				"# ## ### headers, -# subtext, [masked links](url), ||spoilers||, " +
				"- bulleted lists (2-space indent to nest). " +
				"Tables do NOT render — use lists or code blocks instead. " +
				"Messages over 2000 characters are rejected; split long content across multiple calls.",
		},
	);
	const server = mcpServer.server;
	const typing = createTypingTracker(client, logger);

	// Internal state. NOTE: no in-process cursor counter — we use the
	// Discord-issued snowflake (msg.id / interaction.id) directly as cursor.
	// See BufferedEvent.cursor docstring for the restart-collision rationale.
	const eventBuffer: BufferedEvent[] = [];
	/** Cursor of the newest event the ring buffer has evicted; `null` until one is. */
	let evictedThrough: string | null = null;
	const subscriptions = new Set<StreamSubscription>();
	const interactionStore = new Map<string, StoredInteraction>();
	const recentMessageIds = new Set<string>();

	// Cleanup expired interactions every 60 seconds
	const interactionCleanupInterval = setInterval(() => {
		const now = Date.now();
		const ttl = 14 * 60 * 1000; // 14 minutes
		for (const [callbackId, { createdAt }] of interactionStore.entries()) {
			if (now - createdAt > ttl) {
				interactionStore.delete(callbackId);
			}
		}
	}, 60_000);
	interactionCleanupInterval.unref();

	/** Latest buffered position, or "0" when nothing has been buffered yet. */
	function latestPosition(): string {
		return eventBuffer[eventBuffer.length - 1]?.cursor ?? "0";
	}

	function toOccurrence(e: BufferedEvent, withCursor: boolean): EventOccurrence {
		const occurrence: EventOccurrence = {
			eventId: e.eventId,
			name: e.name,
			timestamp: e.timestamp,
			data: e.data,
		};
		if (withCursor) occurrence.cursor = e.cursor;
		return occurrence;
	}

	/**
	 * Validates a subscription statically: known name (`NotFound`), offered
	 * delivery mode (`Unsupported`), and well-formed arguments (`InvalidParams`).
	 */
	function validateSubscription(
		name: string,
		args: Record<string, unknown> | undefined,
		mode: "push" | "poll",
	): Record<string, unknown> {
		const descriptor = EVENT_DESCRIPTORS.find((d) => d.name === name);
		if (!descriptor) {
			throw eventsError(EventsErrorCode.NotFound, `Unknown event type: ${name}`, {
				kind: "event",
			});
		}
		assertDeliveryOffered(descriptor, mode);
		const eventArgs = args ?? {};
		if (name === "message.received") {
			if (!eventArgs.channel_id || typeof eventArgs.channel_id !== "string") {
				throw eventsError(
					EventsErrorCode.InvalidParams,
					"message.received requires a string channel_id argument",
				);
			}
		}
		return eventArgs;
	}

	/**
	 * Rejects a `message.received` subscription to a guild channel the bot
	 * cannot view. Such a subscription would sit in the handle/task tables
	 * forever, never delivering — Discord never sends messageCreate for a
	 * channel the bot can't see.
	 */
	async function assertAccess(name: string, args: Record<string, unknown>): Promise<void> {
		if (name === "message.received") {
			await assertBotCanViewChannel(client, args.channel_id as string);
		}
	}

	/**
	 * Replays buffered events after a non-null cursor. `truncated` is set when
	 * the ring buffer has evicted events past the cursor, or when the
	 * `maxAgeMs` floor skipped matching events.
	 */
	function replayFrom(
		name: string,
		args: Record<string, unknown>,
		cursor: string,
		maxAgeMs: number | undefined,
	): { events: BufferedEvent[]; truncated: boolean } {
		let events = eventBuffer.filter(
			(e) => compareCursors(e.cursor, cursor) > 0 && e.name === name && matchesParams(args, e.data),
		);
		let truncated = evictedThrough !== null && compareCursors(evictedThrough, cursor) > 0;
		if (maxAgeMs !== undefined) {
			const floor = Date.now() - maxAgeMs;
			const kept = events.filter((e) => Date.parse(e.timestamp) >= floor);
			if (kept.length < events.length) truncated = true;
			events = kept;
		}
		return { events, truncated };
	}

	function armHeartbeat(sub: StreamSubscription): void {
		if (sub.heartbeatTimer) clearTimeout(sub.heartbeatTimer);
		sub.heartbeatTimer = setTimeout(() => {
			if (!subscriptions.has(sub)) return;
			sendOnStream(sub, "notifications/events/heartbeat", { cursor: sub.position });
		}, sub.heartbeatMs);
		sub.heartbeatTimer.unref?.();
	}

	/** Sends one stream message tagged with the stream id; any message resets the heartbeat. */
	function sendOnStream(
		sub: StreamSubscription,
		method: string,
		params: Record<string, unknown>,
	): void {
		sub.notify(method, { ...params, _meta: { [SUBSCRIPTION_ID_META]: sub.streamId } });
		armHeartbeat(sub);
	}

	// Helper to add event to buffer and emit to subscriptions. Returns the
	// number of live streams the event was delivered to.
	function emitEvent(
		eventId: string,
		eventName: string,
		eventData: Record<string, unknown>,
	): number {
		const bufferedEvent: BufferedEvent = {
			eventId,
			name: eventName,
			timestamp: new Date().toISOString(),
			data: eventData,
			// eventId === cursor for Discord (both are the snowflake). Kept as
			// distinct fields because the wire shape allows other connectors to
			// decouple them if their identity scheme differs from their ordering.
			cursor: eventId,
		};

		eventBuffer.push(bufferedEvent);
		if (eventBuffer.length > EVENT_BUFFER_CAPACITY) {
			const evicted = eventBuffer.shift();
			if (evicted) evictedThrough = evicted.cursor;
		}

		let delivered = 0;
		for (const sub of subscriptions) {
			// Every stream has now checked up to this event, matched or not.
			sub.position = maxCursor(sub.position, bufferedEvent.cursor);
			if (sub.eventName === eventName && matchesParams(sub.params, eventData)) {
				sendOnStream(sub, "notifications/events/event", { ...toOccurrence(bufferedEvent, true) });
				delivered++;
			}
		}
		return delivered;
	}

	// Loop-activity signal from the registry: a thread bound to one of this
	// server's subscriptions started ("working") or finished ("idle") a loop.
	server.setNotificationHandler(
		ACTIVITY_NOTIFICATION,
		{ params: activityNotificationParamsSchema },
		(params) => {
			const channelId = params.params.channel_id;
			if (typeof channelId !== "string" || channelId.length === 0) return;
			if (params.state === "working") typing.start(channelId);
			else typing.stop(channelId);
		},
	);

	// ── Events extension handlers (registered by eventsServerExtension) ──

	// events/stream: a long-lived request per push subscription. Validation
	// failures reject immediately; otherwise `notifications/events/active`
	// confirms the stream, events and heartbeats follow, and the request stays
	// pending until the client cancels it (or the server closes).
	async function handleEventsStream(
		params: EventsStreamParams,
		ctx: ServerContext,
	): Promise<EventsHandlerResult> {
		const eventArgs = validateSubscription(params.name, params.arguments, "push");
		await assertAccess(params.name, eventArgs);

		const streamId = ctx.mcpReq.id;
		const cursor = normalizeCursor(params.cursor);
		// maxAgeMs is ignored for a null cursor: null already means "now".
		const replay =
			cursor === null
				? { events: [], truncated: false }
				: replayFrom(params.name, eventArgs, cursor, params.maxAgeMs);

		let resolveDone: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const sub: StreamSubscription = {
			streamId,
			eventName: params.name,
			params: eventArgs,
			position: cursor === null ? latestPosition() : maxCursor(cursor, latestPosition()),
			heartbeatMs: grantHeartbeatMs(params.heartbeatMs),
			heartbeatTimer: null,
			notify: (method, notificationParams) => {
				ctx.mcpReq.notify({ method, params: notificationParams }).catch((err: unknown) => {
					logger.debug("[discord-server] stream notification failed", {
						method,
						error: String(err),
					});
				});
			},
			release: () => {
				if (!subscriptions.delete(sub)) return;
				if (sub.heartbeatTimer) clearTimeout(sub.heartbeatTimer);
				sub.heartbeatTimer = null;
				resolveDone();
			},
		};
		// Registration, confirmation, and replay run synchronously, so no
		// emitEvent can interleave between the replay snapshot and going live.
		subscriptions.add(sub);
		sendOnStream(sub, "notifications/events/active", {
			cursor: cursor ?? sub.position,
			truncated: replay.truncated,
			heartbeatMs: sub.heartbeatMs,
		});
		for (const e of replay.events) {
			sendOnStream(sub, "notifications/events/event", { ...toOccurrence(e, true) });
		}

		const signal = ctx.mcpReq.signal;
		if (signal.aborted) sub.release();
		else signal.addEventListener("abort", () => sub.release(), { once: true });
		await done;
		return { resultType: "complete", _meta: { [SUBSCRIPTION_ID_META]: streamId } };
	}

	// events/poll: stateless. A null (or absent) cursor starts from now and
	// returns no events; a non-null cursor replays the buffer after it.
	async function handleEventsPoll(params: EventsPollParams): Promise<EventsHandlerResult> {
		const eventArgs = validateSubscription(params.name, params.arguments, "poll");
		await assertAccess(params.name, eventArgs);

		const cursor = normalizeCursor(params.cursor);
		if (cursor === null) {
			return {
				resultType: "complete",
				events: [],
				cursor: latestPosition(),
				truncated: false,
				hasMore: false,
				nextPollMs: SERVER_NEXT_POLL_MS,
			};
		}

		const replay = replayFrom(params.name, eventArgs, cursor, params.maxAgeMs);
		const maxEvents = params.maxEvents ?? DEFAULT_POLL_MAX_EVENTS;
		const batch = replay.events.slice(0, maxEvents);
		const hasMore = replay.events.length > maxEvents;
		const lastReturned = batch[batch.length - 1];
		return {
			resultType: "complete",
			events: batch.map((e) => toOccurrence(e, false)),
			cursor: hasMore && lastReturned ? lastReturned.cursor : maxCursor(cursor, latestPosition()),
			truncated: replay.truncated,
			hasMore,
			nextPollMs: SERVER_NEXT_POLL_MS,
		};
	}

	mcpServer.registerTool(
		"discord_send_message",
		{
			description:
				"Send a message to a Discord channel — a DM or a guild text channel. " +
				"Returns an error if content exceeds 2000 characters.",
			inputSchema: z.object({
				channel_id: z.string().describe("The Discord channel ID to send to (DM or guild channel)"),
				content: z.string().describe("Message content (must be <= 2000 chars)"),
			}),
		},
		async ({ channel_id, content }) => {
			if (content.length > 2000) {
				return {
					content: [
						{
							type: "text",
							text: `Error: content exceeds Discord's 2000-character limit (got ${content.length})`,
						},
					],
					isError: true,
				};
			}

			try {
				const channel = await client.channels.fetch(channel_id);
				// Accept any text-bearing channel (DM or guild text). isTextBased()
				// covers DMs, guild text, threads, and announcement channels;
				// non-text channels (category, stage, voice-without-text) lack a
				// usable send() surface and are rejected.
				if (channel?.isTextBased?.() !== true) {
					return {
						content: [{ type: "text", text: "Error: channel not found or not a text channel" }],
						isError: true,
					};
				}

				const sendableChannel = channel as DiscordMessage["channel"] & {
					sendTyping(): Promise<void>;
					send(content: string): Promise<unknown>;
				};
				await sendableChannel.send(content);
				// The send clears Discord's typing indicator. While the loop is
				// still working (an active lease), show it again so multi-step
				// turns keep typing until the loop's idle signal arrives.
				if (typing.isActive(channel_id)) {
					sendableChannel.sendTyping().catch((err: unknown) => {
						logger.debug("[discord-server] post-send typing pulse failed", {
							channelId: channel_id,
							error: String(err),
						});
					});
				}

				return {
					content: [{ type: "text", text: "sent" }],
				};
			} catch (err) {
				const errorMsg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Error: ${errorMsg}` }],
					isError: true,
				};
			}
		},
	);

	mcpServer.registerTool(
		"discord_respond_interaction",
		{
			description: "Respond to a Discord interaction by editing the ephemeral reply",
			inputSchema: z.object({
				callback_id: z.string().describe("The interaction callback ID from the event data"),
				content: z.string().describe("Response content (max 2000 chars, will be truncated)"),
			}),
		},
		async ({ callback_id, content }) => {
			const storedData = interactionStore.get(callback_id);
			if (!storedData) {
				return {
					content: [{ type: "text", text: "Error: interaction not found or expired" }],
					isError: true,
				};
			}

			const ttl = 14 * 60 * 1000; // 14 minutes
			if (Date.now() - storedData.createdAt > ttl) {
				interactionStore.delete(callback_id);
				return {
					content: [{ type: "text", text: "Error: interaction not found or expired" }],
					isError: true,
				};
			}

			const responseContent = content.length > 2000 ? content.slice(0, 2000) : content;

			try {
				const editableInteraction = storedData.interaction as DiscordInteraction & {
					editReply(options: { content: string }): Promise<unknown>;
				};
				await editableInteraction.editReply({ content: responseContent });
				interactionStore.delete(callback_id);
				return {
					content: [{ type: "text", text: "sent" }],
				};
			} catch (err) {
				const errorMsg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Error: ${errorMsg}` }],
					isError: true,
				};
			}
		},
	);

	mcpServer.registerTool(
		"discord_list_channels",
		{
			description:
				"List Discord channels available for binding. Returns a flat array mixing two entry shapes. " +
				"DM entries, derived from the bot's `allowed_users` allowlist, map an allowed user ID to its DM " +
				"channel ID (`{user_id, channel_id}`), opening the DM if not already open (idempotent on Discord's " +
				"side; does not notify the user); a per-user `createDM` failure is surfaced inline as " +
				"`{user_id, error}`. Guild entries, derived from the guild text channels the bot can currently see, " +
				"carry `{guild_id, guild_name, channel_id, channel_name}` (no `user_id`). Discriminate DM vs guild " +
				"entries by the presence of `user_id` vs `guild_id`. When `allowed_users` is empty the tool emits no " +
				"DM entries (Discord exposes no 'list my DM channels' API to bots); guild channels are still listed. " +
				"An empty array means the bot has neither an allowlist nor any visible guild text channels.",
			inputSchema: z.object({}),
			annotations: {
				readOnlyHint: true,
			},
		},
		async () => {
			type ChannelEntry =
				| { user_id: string; channel_id: string }
				| { user_id: string; error: string }
				| {
						guild_id: string;
						guild_name: string;
						channel_id: string;
						channel_name: string;
				  };
			const entries: ChannelEntry[] = [];

			// DM entries from the allowlist (unchanged behavior).
			if (live.allowed_users.length > 0) {
				const results = await Promise.allSettled(
					live.allowed_users.map(async (userId) => {
						const dm = await client.users.createDM(userId);
						return { user_id: userId, channel_id: dm.id };
					}),
				);

				for (let i = 0; i < results.length; i++) {
					const result = results[i];
					const userId = live.allowed_users[i];
					if (result.status === "fulfilled") {
						entries.push(result.value);
					} else {
						const errorMessage =
							result.reason instanceof Error ? result.reason.message : String(result.reason);
						// Keep the warn log for operators reading the daemon log; the
						// inline error-shape entry is the additive caller-facing channel.
						logger.warn("[discord-server] Failed to resolve DM for allowed user", {
							userId,
							error: errorMessage,
						});
						entries.push({ user_id: userId, error: errorMessage });
					}
				}
			}

			// Guild text channels the bot can currently see. Enumerated from the
			// discord.js guild/channel cache, which the Guilds intent populates —
			// no per-channel API call needed. Only text-bearing channels are
			// listed; categories/stage/voice-without-text are skipped.
			//
			// The Guilds intent seeds the cache with EVERY channel in a guild the
			// bot is a member of, regardless of per-channel View Channel overwrites
			// — so the raw cache includes rooms the bot cannot actually read.
			// Filter those out: enumerating a channel the bot can't see invites a
			// subscription that will never deliver (Discord never sends
			// messageCreate for it). Skip ONLY on a definitive negative (guild
			// member + channel permissions both resolve and ViewChannel is absent);
			// when permissions can't be resolved, fall back to listing rather than
			// hiding everything (no regression vs. the pre-filter behavior).
			const guilds = (
				client as {
					guilds?: {
						cache?: Map<
							string,
							{
								id: string;
								name: string;
								members?: { me?: unknown };
								channels?: { cache?: Map<string, unknown> };
							}
						>;
					};
				}
			).guilds?.cache;
			if (guilds) {
				for (const guild of guilds.values()) {
					const channelCache = guild.channels?.cache;
					if (!channelCache) continue;
					const me = guild.members?.me ?? null;
					for (const rawChannel of channelCache.values()) {
						const channel = rawChannel as {
							id: string;
							name?: string;
							isTextBased?: () => boolean;
							permissionsFor?: (member: unknown) => { has: (flag: bigint) => boolean } | null;
						};
						if (channel.isTextBased?.() !== true) continue;
						// Definitive View Channel denial → skip. Unresolvable → keep.
						if (me && typeof channel.permissionsFor === "function") {
							const perms = channel.permissionsFor(me);
							if (perms && !perms.has(PermissionFlagsBits.ViewChannel)) continue;
						}
						entries.push({
							guild_id: guild.id,
							guild_name: guild.name,
							channel_id: channel.id,
							channel_name: channel.name ?? "",
						});
					}
				}
			}

			return {
				content: [{ type: "text", text: JSON.stringify(entries) }],
			};
		},
	);

	// Register platform commands as Discord application commands. The command
	// SHAPE lives here; the handler is injected domain logic (see
	// platform-commands.ts for the dependency-direction rationale). Global
	// commands are fine: guild-scoped registration is a propagation-speed
	// optimization, not a correctness matter.
	if (commands && commands.length > 0) {
		const appCommands = commands.map((c) => ({
			name: c.name,
			description: c.description,
			options: c.options.map((o) => ({
				name: o.name,
				description: o.description,
				required: o.required,
				type: 3, // STRING — all option values arrive as strings; handlers parse
			})),
		}));
		const registerCommands = async () => {
			try {
				await upsertManagedCommands(client, appCommands);
				logger.info("[discord-server] Registered application commands", {
					names: commands.map((c) => c.name),
				});
			} catch (err) {
				logger.error("[discord-server] Failed to register application commands", {
					error: String(err),
				});
			}
		};
		if (client.isReady?.()) {
			void registerCommands();
		} else {
			client.once?.("ready", () => void registerCommands());
		}
	}

	// Setup Discord client listeners
	setupDiscordListeners(
		client,
		live,
		logger,
		emitEvent,
		typing,
		interactionStore,
		recentMessageIds,
		commands,
	);

	// Cleanup on server close
	const originalClose = mcpServer.close.bind(mcpServer);
	mcpServer.close = async (...args) => {
		clearInterval(interactionCleanupInterval);
		typing.stopAll();
		for (const sub of Array.from(subscriptions)) sub.release();
		return originalClose(...args);
	};

	const result = mcpServer as DiscordMcpServer;
	result.updateConfig = (settings) => {
		live.allowed_users = [...settings.allowed_users];
	};
	return result;
}

/**
 * Setup Discord client event listeners
 */
function setupDiscordListeners(
	client: DiscordClient,
	config: PlatformConnectorConfig,
	logger: Logger,
	emitEvent: (eventId: string, eventName: string, data: Record<string, unknown>) => number,
	typing: TypingTracker,
	interactionStore: Map<string, StoredInteraction>,
	recentMessageIds: Set<string>,
	commandSpecs?: PlatformCommandSpec[],
): void {
	client.on("messageCreate", async (msg: DiscordMessage) => {
		try {
			// Skip bot messages
			if (msg.author.bot) return;

			// Accept DMs and guild text channels. Guild threads/announcement/
			// voice-text channels all report isTextBased(); use that rather than
			// enumerating ChannelType so new text-bearing channel kinds work
			// without a code change. Non-text channels (categories, stage) are
			// dropped.
			const isDm = msg.channel.type === ChannelType.DM;
			const isGuildText = !isDm && msg.guildId != null && msg.channel.isTextBased?.() === true;
			if (!isDm && !isGuildText) return;

			// Author gate. DMs use the `allowed_users` allowlist. Guild channels
			// are gated by the channel subscription itself (the agent only hears
			// a channel it explicitly attached to), so any member of an attached
			// channel may trigger the agent — `allowed_users` does not apply
			// there.
			if (
				isDm &&
				config.allowed_users.length > 0 &&
				!config.allowed_users.includes(msg.author.id)
			) {
				return;
			}

			// Dedup
			if (recentMessageIds.has(msg.id)) return;
			recentMessageIds.add(msg.id);
			if (recentMessageIds.size > 100) {
				const first = recentMessageIds.values().next().value;
				if (first) recentMessageIds.delete(first);
			}

			const attachments: EventAttachment[] = [];
			const attachmentCount = msg.attachments?.size ?? 0;
			if (attachmentCount > 0) {
				for (const attachment of msg.attachments.values()) {
					try {
						const response = await fetch(attachment.url, {
							signal: AbortSignal.timeout(30_000),
						});
						if (!response.ok) {
							logger.warn("[discord-server] Failed to download attachment", {
								url: attachment.url,
								status: response.status,
							});
							continue;
						}

						const bytes = await response.bytes();
						attachments.push(toEventAttachment(attachment, bytes));
					} catch (err) {
						logger.warn("[discord-server] Error processing attachment", {
							attachmentId: attachment.id,
							error: String(err),
						});
					}
				}
			}

			// Resolve a human-readable channel name for guild channels (DMs have
			// no name). Guarded behind optional chaining because the DM channel
			// shape lacks `name`.
			const channelName = (msg.channel as { name?: string | null }).name ?? undefined;

			const delivered = emitEvent(msg.id, "message.received", {
				author: {
					id: msg.author.id,
					username: msg.author.username,
					display_name: msg.author.displayName ?? msg.author.username,
				},
				channel_id: msg.channelId,
				// guild_id is null for DMs, the guild snowflake for guild channels.
				// It lets the agent (and downstream context) distinguish a DM from
				// a server channel and address the right surface.
				guild_id: msg.guildId ?? null,
				channel_name: channelName,
				content: msg.content,
				attachments,
				message_id: msg.id,
			});
			// Typing only for channels a live stream actually hears; the agent
			// is about to work on this message. Interactions never get typing:
			// deferReply already shows "thinking".
			if (delivered > 0) typing.start(msg.channelId);
		} catch (err) {
			logger.error("[discord-server] messageCreate handler error", {
				error: String(err),
			});
		}
	});

	client.on("interactionCreate", async (interaction) => {
		try {
			// Only handle slash commands and context menus
			if (!interaction.isChatInputCommand() && !interaction.isContextMenuCommand()) {
				return;
			}

			// Platform-command fast path: a registered command spec routes to
			// its injected handler DETERMINISTICALLY — no event emission, no
			// agent loop, no inference. The canonical consumer is /model: a
			// user reaches for it precisely when the current model cannot
			// complete an agent turn, so a command that needs inference to
			// execute could never fix a broken model. Unmatched commands fall
			// through to the normal interaction.received event path.
			if (interaction.isChatInputCommand() && commandSpecs && commandSpecs.length > 0) {
				const cmdInteraction = interaction as DiscordInteraction & {
					commandName: string;
					options: { data?: Array<{ name: string; value: unknown }> };
					editReply(options: { content: string }): Promise<unknown>;
				};
				const spec = commandSpecs.find((c) => c.name === cmdInteraction.commandName);
				if (spec) {
					await interaction.deferReply({ ephemeral: true });

					// Restricted commands mutate agent state; gate on the same
					// allowlist that gates DM conversations. An empty allowlist
					// means no gate (mirrors DM semantics).
					if (
						spec.restricted &&
						config.allowed_users.length > 0 &&
						!config.allowed_users.includes(interaction.user.id)
					) {
						await cmdInteraction.editReply({
							content: "You are not authorized to use this command.",
						});
						return;
					}

					const options: Record<string, unknown> = {};
					if (cmdInteraction.options?.data) {
						for (const option of cmdInteraction.options.data) {
							options[option.name] = option.value;
						}
					}

					try {
						const reply = await spec.handler({
							command: spec.name,
							options,
							channel_id: interaction.channelId,
							user_id: interaction.user.id,
							server_name: config.platform ?? "discord",
						});
						await cmdInteraction.editReply({ content: reply.slice(0, 2000) });
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						await cmdInteraction.editReply({ content: `Error: ${message}`.slice(0, 2000) });
					}
					return;
				}
			}

			// Event-routed interactions use the DM author gate even in guilds.
			// Reject before deferring, storing a callback, or downloading a target.
			if (config.allowed_users.length > 0 && !config.allowed_users.includes(interaction.user.id)) {
				await interaction.reply({
					content: "You are not authorized to use this command.",
					ephemeral: true,
				});
				return;
			}

			// Defer with ephemeral flag
			await interaction.deferReply({ ephemeral: true });

			// Generate callback ID and store interaction
			const callbackId = randomUUID();
			const discordInteraction = interaction as DiscordInteraction;
			interactionStore.set(callbackId, {
				interaction: discordInteraction,
				createdAt: Date.now(),
			});

			const eventData: Record<string, unknown> = {
				callback_id: callbackId,
				interaction_type: interaction.isChatInputCommand() ? "slash_command" : "context_menu",
				user: {
					id: interaction.user.id,
					username: interaction.user.username,
					display_name: interaction.user.displayName ?? interaction.user.username,
				},
				channel_id: interaction.channelId,
			};

			// For context menu: include target message
			if (interaction.isContextMenuCommand()) {
				const contextInteraction = interaction as DiscordInteraction;
				const targetMsg = (contextInteraction as unknown as { targetMessage?: DiscordMessage })
					.targetMessage;
				const targetAttachments: EventAttachment[] = [];

				const targetAttachmentCount = targetMsg?.attachments?.size ?? 0;
				if (targetMsg && targetAttachmentCount > 0) {
					const attachments = targetMsg.attachments;
					if (attachments) {
						for (const attachment of attachments.values()) {
							try {
								const response = await fetch(attachment.url, {
									signal: AbortSignal.timeout(30_000),
								});
								if (!response.ok) continue;

								const bytes = await response.bytes();
								targetAttachments.push(toEventAttachment(attachment, bytes));
							} catch (err) {
								logger.warn("[discord-server] Error processing interaction attachment", {
									error: String(err),
								});
							}
						}
					}
				}

				if (targetMsg) {
					eventData.target_message = {
						content: targetMsg.content,
						author: {
							id: targetMsg.author.id,
							username: targetMsg.author.username,
							display_name: targetMsg.author.displayName ?? targetMsg.author.username,
						},
						attachments: targetAttachments,
					};
				}
			}

			// For slash commands: include command name and options
			if (interaction.isChatInputCommand()) {
				const slashInteraction = interaction as DiscordInteraction & {
					commandName: string;
					options: { data?: Array<{ name: string; value: unknown }> };
				};
				const options: Record<string, unknown> = {};
				if (slashInteraction.options?.data) {
					for (const option of slashInteraction.options.data) {
						options[option.name] = option.value;
					}
				}
				eventData.command = {
					name: slashInteraction.commandName,
					options,
				};
			}

			// Emit event. Use the Discord-issued interaction.id (snowflake) as
			// the eventId so deliverBatch's deduplicationSet can suppress
			// re-deliveries if Discord ever re-sends. Mirrors the message.received
			// path above (which uses msg.id). Generating a fresh randomUUID()
			// here would defeat dedup. Note: interaction.id is also unique per
			// interaction-instance (Discord doesn't reuse it), so this is safe
			// against legitimate-but-distinct interactions colliding.
			emitEvent(interaction.id, "interaction.received", eventData);
		} catch (err) {
			logger.error("[discord-server] interactionCreate handler error", {
				error: String(err),
			});
		}
	});
}
