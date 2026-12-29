import { sniffImageMediaType } from "@bound/llm";
import { type Logger, mcpSdkOptions, type PlatformConnectorConfig } from "@bound/shared";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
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
import {
	type TelegramApi,
	TelegramApiError,
	type TelegramChat,
	type TelegramFile,
	type TelegramMessage,
	type TelegramUpdate,
	type TelegramUser,
} from "./telegram-api.js";

/** Event-data attachment shape, matching the Discord connector's payload. */
type EventAttachment =
	| { type: "image"; source: { type: "base64"; media_type: string; data: string } }
	| { type: "file_ref"; file_id: string; filename: string; size: number };

/** Images below this size are downloaded and inlined as base64; everything else is a file_ref. */
const ATTACHMENT_FILE_REF_THRESHOLD = 1024 * 1024;
/** Telegram's limit on `sendMessage` text, in characters. */
const MESSAGE_TEXT_LIMIT = 4096;
/** Telegram's limit on media captions, in characters. */
const CAPTION_LIMIT = 1024;
/** Ring-buffer capacity for emit-only replay. */
const EVENT_BUFFER_CAPACITY = 1000;
/** Recent `chat:message` ids remembered for redelivery dedup. */
const RECENT_MESSAGE_CAPACITY = 500;

const CHAT_ACTIONS = [
	"typing",
	"upload_photo",
	"record_video",
	"upload_video",
	"record_voice",
	"upload_voice",
	"upload_document",
	"choose_sticker",
	"find_location",
] as const;

const EVENT_DESCRIPTORS: EventDescriptor[] = [
	{
		name: "message.received",
		description:
			"Telegram message received from an allowed user, in a private chat or a group the bot is in",
		delivery: ["push", "poll"],
		inputSchema: {
			type: "object",
			properties: {
				chat_id: {
					type: "string",
					description:
						"Telegram chat ID to subscribe to (a private chat's ID equals the user's ID; group IDs are negative)",
				},
			},
			required: ["chat_id"],
		},
		payloadSchema: {
			type: "object",
			properties: {
				author: {
					type: "object",
					properties: {
						id: { type: "string" },
						username: { type: ["string", "null"] },
						display_name: { type: "string" },
						bound_user: {
							type: ["string", "null"],
							description: "allowlist.json user whose platforms.telegram maps to this author",
						},
					},
				},
				chat_id: { type: "string" },
				chat_type: { type: "string", enum: ["private", "group", "supergroup"] },
				chat_title: { type: ["string", "null"] },
				content: { type: "string", description: "Message text, or the media caption" },
				attachments: {
					type: "array",
					description:
						"Images < 1 MB inline as base64; other media as file_ref (file_id is reusable with the send tools)",
					items: { type: "object" },
				},
				message_id: { type: "string" },
				reply_to_message_id: { type: ["string", "null"] },
			},
			required: ["author", "chat_id", "chat_type", "content", "attachments", "message_id"],
		},
	},
];

/** One live `events/stream` request (push subscription). */
interface StreamSubscription {
	streamId: string | number;
	eventName: string;
	params: Record<string, unknown>;
	position: string;
	heartbeatMs: number;
	heartbeatTimer: ReturnType<typeof setTimeout> | null;
	notify: (method: string, params: Record<string, unknown>) => void;
	release: () => void;
}

interface BufferedEvent {
	/** `<chat_id>:<message_id>` — unique per chat forever, so redelivery after a crash dedups. */
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	/**
	 * Microsecond receive-time cursor, strictly increasing within a process.
	 * Telegram's `update_id` is NOT used: after a week without updates the Bot
	 * API restarts update ids at a random value, which would make every new
	 * event compare below the persisted handle cursor and be dropped as a
	 * stale replay. Receive time survives restarts and leader failover.
	 */
	cursor: string;
}

interface KnownChat {
	chat_id: string;
	chat_type: TelegramChat["type"];
	title: string | null;
}

export interface TelegramServerOptions {
	/** Telegram user ID → allowlist.json username (users with `platforms.telegram`). */
	identities?: Record<string, string>;
	/** Platform-native commands routed deterministically (no inference). */
	commands?: PlatformCommandSpec[];
	/** The bot's own user (from `getMe`); used to match `/command@botname` addressing. */
	botUser?: TelegramUser;
	/** Long-poll timeout passed to `getUpdates`, in seconds. Default 30. */
	pollTimeoutSeconds?: number;
	/** First retry delay after a failed poll; doubles per consecutive failure. Default 1 s. */
	retryBaseMs?: number;
	/** Cap on the poll retry delay. Default 60 s. */
	retryMaxMs?: number;
	/** Interval between `typing` chat actions while a bound loop works. Default 4.5 s. */
	typingIntervalMs?: number;
	/** Hard stop on a typing indicator whose idle signal never arrives. Default 10 min. */
	typingMaxMs?: number;
	/** Start the `getUpdates` loop immediately. Default true. */
	autoStart?: boolean;
	/** Clock seam for tests. */
	now?: () => number;
}

/** McpServer plus the polling lifecycle; `close()` stops polling and confirms the offset. */
export interface TelegramMcpServer extends McpServer {
	startPolling(): void;
	/**
	 * Apply a new `allowed_users` list from the next update on (#900). The poll
	 * loop, its offset, and the dedup set are untouched, so no update is lost or
	 * delivered twice.
	 */
	updateConfig(settings: Pick<PlatformConnectorConfig, "allowed_users">): void;
}

function displayName(user: TelegramUser): string {
	return (
		[user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || String(user.id)
	);
}

function chatTitle(chat: TelegramChat): string | null {
	if (chat.title) return chat.title;
	const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
	return name || chat.username || null;
}

function matchesParams(params: Record<string, unknown>, data: Record<string, unknown>): boolean {
	return Object.entries(params).every(([key, value]) => data[key] === value);
}

function maxCursor(a: string, b: string): string {
	return compareCursors(a, b) >= 0 ? a : b;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

function errorText(err: unknown): string {
	if (err instanceof TelegramApiError && err.retryAfter !== undefined) {
		return `${err.message} (retry after ${err.retryAfter}s)`;
	}
	return err instanceof Error ? err.message : String(err);
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function ok(value: unknown): ToolResult {
	return {
		content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
	};
}

function fail(message: string): ToolResult {
	return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/**
 * Creates the Telegram MCP server.
 *
 * - Long-polls `getUpdates`, tracking the offset so every processed update is
 *   confirmed on the next request (and on `close()`).
 * - Gates every message on the sender: only users in `allowed_users` or mapped
 *   via `allowlist.json` `platforms.telegram` are heard, in private chats and
 *   groups alike. An empty set denies everyone — a Telegram bot is publicly
 *   reachable by username, so there is no open-access mode.
 * - Offers `message.received` over the MCP Events extension (push + poll).
 * - Exposes read-only discovery tools and send/reaction/chat-action tools.
 */
export function createTelegramServer(
	config: PlatformConnectorConfig,
	api: TelegramApi,
	logger: Logger,
	options: TelegramServerOptions = {},
): TelegramMcpServer {
	const now = options.now ?? Date.now;
	const identities = options.identities ?? {};
	const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 30;
	const retryBaseMs = options.retryBaseMs ?? 1_000;
	const retryMaxMs = options.retryMaxMs ?? 60_000;
	const typingIntervalMs = options.typingIntervalMs ?? 4_500;
	const typingMaxMs = options.typingMaxMs ?? 10 * 60_000;
	const commands = options.commands ?? [];
	const botUsername = options.botUser?.username?.toLowerCase();
	const serverName = config.platform || "telegram";

	let allowedUsers = new Set<string>([...config.allowed_users, ...Object.keys(identities)]);
	if (allowedUsers.size === 0) {
		logger.warn(
			"[telegram-server] No allowed users configured — every incoming message will be ignored",
		);
	}

	const mcpServer = new McpServer(
		{ name: "telegram-mcp", version: "1.0.0" },
		{
			...mcpSdkOptions(logger, { server: "telegram-mcp" }),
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
			instructions:
				"Telegram formatting: messages are plain text unless parse_mode is set. " +
				'parse_mode "HTML" supports <b>, <i>, <u>, <s>, <code>, <pre>, <a href="...">, ' +
				"<blockquote>, and <tg-spoiler>; escape <, >, & in plain text. " +
				'parse_mode "MarkdownV2" requires escaping _ * [ ] ( ) ~ ` > # + - = | { } . ! outside entities. ' +
				"Messages over 4096 characters and captions over 1024 characters are rejected; split long content.",
		},
	) as TelegramMcpServer;
	const server = mcpServer.server;

	// ── Event buffer + Events extension ──────────────────────────────────
	const eventBuffer: BufferedEvent[] = [];
	let evictedThrough: string | null = null;
	const subscriptions = new Set<StreamSubscription>();
	const recentMessageIds = new Set<string>();
	const knownChats = new Map<string, KnownChat>();
	let lastCursor = 0n;

	function nextCursor(): string {
		const ts = BigInt(Math.trunc(now())) * 1000n;
		lastCursor = ts > lastCursor ? ts : lastCursor + 1n;
		return lastCursor.toString();
	}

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

	function validateSubscription(
		name: string,
		args: Record<string, unknown> | undefined,
		mode: "push" | "poll",
	): Record<string, unknown> {
		const descriptor = EVENT_DESCRIPTORS.find((d) => d.name === name);
		if (!descriptor) {
			throw eventsError(EventsErrorCode.NotFound, `Unknown event type: ${name}`, { kind: "event" });
		}
		assertDeliveryOffered(descriptor, mode);
		const eventArgs = args ?? {};
		const chatId = eventArgs.chat_id;
		if (typeof chatId !== "string" || !/^-?\d+$/.test(chatId)) {
			throw eventsError(
				EventsErrorCode.InvalidParams,
				"message.received requires a numeric string chat_id argument",
			);
		}
		return eventArgs;
	}

	/**
	 * Rejects subscriptions that can never deliver: a private chat with a user
	 * outside the allowlist, or a chat Telegram says the bot cannot access
	 * (HTTP 400 "chat not found" / 403 "bot was kicked"). Transient failures
	 * (network, 429, 5xx) do not block — a subscription-time gate must not
	 * destroy a legitimate handle during a failover reconnect.
	 */
	async function assertAccess(args: Record<string, unknown>): Promise<void> {
		const chatId = args.chat_id as string;
		if (!chatId.startsWith("-") && !allowedUsers.has(chatId)) {
			throw eventsError(
				EventsErrorCode.Forbidden,
				`Cannot subscribe to private chat ${chatId}: user is not in allowed_users`,
				{ reason: "user_not_allowed" },
			);
		}
		try {
			await api.call("getChat", { chat_id: chatId });
		} catch (err) {
			if (err instanceof TelegramApiError && (err.errorCode === 400 || err.errorCode === 403)) {
				throw eventsError(
					EventsErrorCode.Forbidden,
					`Cannot subscribe to chat ${chatId}: ${err.message}`,
					{ reason: "chat_inaccessible" },
				);
			}
		}
	}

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
			const floor = now() - maxAgeMs;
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

	function sendOnStream(
		sub: StreamSubscription,
		method: string,
		params: Record<string, unknown>,
	): void {
		sub.notify(method, { ...params, _meta: { [SUBSCRIPTION_ID_META]: sub.streamId } });
		armHeartbeat(sub);
	}

	function emitEvent(
		eventId: string,
		eventName: string,
		eventData: Record<string, unknown>,
	): number {
		const bufferedEvent: BufferedEvent = {
			eventId,
			name: eventName,
			timestamp: new Date(now()).toISOString(),
			data: eventData,
			cursor: nextCursor(),
		};
		eventBuffer.push(bufferedEvent);
		if (eventBuffer.length > EVENT_BUFFER_CAPACITY) {
			const evicted = eventBuffer.shift();
			if (evicted) evictedThrough = evicted.cursor;
		}
		let delivered = 0;
		for (const sub of subscriptions) {
			sub.position = maxCursor(sub.position, bufferedEvent.cursor);
			if (sub.eventName === eventName && matchesParams(sub.params, eventData)) {
				sendOnStream(sub, "notifications/events/event", { ...toOccurrence(bufferedEvent, true) });
				delivered++;
			}
		}
		return delivered;
	}

	// ── Typing indicator ─────────────────────────────────────────────────
	// Telegram's `typing` action lasts ~5 s and is cleared by any bot message,
	// so a working loop re-sends it on an interval and after each send.
	const typingTimers = new Map<
		string,
		{ interval: ReturnType<typeof setInterval>; deadline: ReturnType<typeof setTimeout> }
	>();

	function pulseTyping(chatId: string): void {
		api.call("sendChatAction", { chat_id: chatId, action: "typing" }).catch((err: unknown) => {
			logger.debug("[telegram-server] typing pulse failed", { chatId, error: errorText(err) });
		});
	}

	function startTyping(chatId: string): void {
		if (typingTimers.has(chatId)) return;
		pulseTyping(chatId);
		const interval = setInterval(() => pulseTyping(chatId), typingIntervalMs);
		interval.unref?.();
		const deadline = setTimeout(() => stopTyping(chatId), typingMaxMs);
		deadline.unref?.();
		typingTimers.set(chatId, { interval, deadline });
	}

	function stopTyping(chatId: string): void {
		const timers = typingTimers.get(chatId);
		if (!timers) return;
		clearInterval(timers.interval);
		clearTimeout(timers.deadline);
		typingTimers.delete(chatId);
	}

	function afterSend(chatId: string): void {
		if (typingTimers.has(chatId)) pulseTyping(chatId);
	}

	server.setNotificationHandler(
		ACTIVITY_NOTIFICATION,
		{ params: activityNotificationParamsSchema },
		(params) => {
			const chatId = params.params.chat_id;
			if (typeof chatId !== "string" || chatId.length === 0) return;
			if (params.state === "working") startTyping(chatId);
			else stopTyping(chatId);
		},
	);

	// ── Events extension handlers (registered by eventsServerExtension) ──

	async function handleEventsStream(
		params: EventsStreamParams,
		ctx: ServerContext,
	): Promise<EventsHandlerResult> {
		const eventArgs = validateSubscription(params.name, params.arguments, "push");
		await assertAccess(eventArgs);

		const streamId = ctx.mcpReq.id;
		const cursor = normalizeCursor(params.cursor);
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
					logger.debug("[telegram-server] stream notification failed", {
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

	async function handleEventsPoll(params: EventsPollParams): Promise<EventsHandlerResult> {
		const eventArgs = validateSubscription(params.name, params.arguments, "poll");
		await assertAccess(eventArgs);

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

	// ── Tools ────────────────────────────────────────────────────────────
	const chatIdSchema = z
		.string()
		.regex(/^-?\d+$|^@\w+$/, "chat_id must be a numeric chat ID or an @channelusername")
		.describe("Telegram chat ID (private chat ID = user ID; groups are negative)");
	const parseModeSchema = z
		.enum(["HTML", "MarkdownV2"])
		.optional()
		.describe("Formatting mode; omit for plain text");
	const replyToSchema = z
		.string()
		.regex(/^\d+$/)
		.optional()
		.describe("message_id to reply to, from the event data");

	function replyParameters(replyTo: string | undefined): Record<string, unknown> {
		return replyTo
			? { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } }
			: {};
	}

	mcpServer.registerTool(
		"telegram_list_chats",
		{
			description:
				"List Telegram chats available for binding. Private-chat entries come from the allowlist " +
				"(`{chat_id, chat_type: \"private\", user_id, bound_user}`; a private chat's ID equals the user's ID, " +
				"and the user must have started the bot before it can message them). Group entries " +
				"(`{chat_id, chat_type, title}`) are chats the bot has received an allowed message from since " +
				"it started polling — the Bot API offers no way to enumerate a bot's chats.",
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true },
		},
		async () => {
			const entries: Array<Record<string, unknown>> = [];
			for (const userId of allowedUsers) {
				entries.push({
					chat_id: userId,
					chat_type: "private",
					user_id: userId,
					bound_user: identities[userId] ?? null,
				});
			}
			for (const chat of knownChats.values()) {
				if (chat.chat_type === "private") continue;
				entries.push({ chat_id: chat.chat_id, chat_type: chat.chat_type, title: chat.title });
			}
			return ok(entries);
		},
	);

	mcpServer.registerTool(
		"telegram_get_chat",
		{
			description: "Fetch Telegram chat details (type, title, username, description) by chat ID.",
			inputSchema: z.object({ chat_id: chatIdSchema }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async ({ chat_id }) => {
			try {
				const chat = await api.call<TelegramChat & { description?: string }>("getChat", {
					chat_id,
				});
				return ok({
					chat_id: String(chat.id),
					chat_type: chat.type,
					title: chatTitle(chat),
					username: chat.username ?? null,
					description: chat.description ?? null,
				});
			} catch (err) {
				return fail(errorText(err));
			}
		},
	);

	mcpServer.registerTool(
		"telegram_send_message",
		{
			description:
				"Send a text message to a Telegram chat. Returns the sent message_id. " +
				"Rejects text over 4096 characters.",
			inputSchema: z.object({
				chat_id: chatIdSchema,
				text: z.string().min(1).describe("Message text (<= 4096 chars)"),
				parse_mode: parseModeSchema,
				reply_to_message_id: replyToSchema,
			}),
			annotations: { readOnlyHint: false, openWorldHint: true },
		},
		async ({ chat_id, text, parse_mode, reply_to_message_id }) => {
			if (text.length > MESSAGE_TEXT_LIMIT) {
				return fail(
					`text exceeds Telegram's ${MESSAGE_TEXT_LIMIT}-character limit (got ${text.length})`,
				);
			}
			try {
				const sent = await api.call<TelegramMessage>("sendMessage", {
					chat_id,
					text,
					...(parse_mode ? { parse_mode } : {}),
					...replyParameters(reply_to_message_id),
				});
				afterSend(chat_id);
				return ok({ message_id: String(sent.message_id) });
			} catch (err) {
				return fail(errorText(err));
			}
		},
	);

	function registerMediaTool(
		toolName: string,
		method: "sendPhoto" | "sendDocument",
		field: "photo" | "document",
		label: string,
	): void {
		mcpServer.registerTool(
			toolName,
			{
				description:
					`Send ${label} to a Telegram chat by HTTPS URL or by a Telegram file_id (e.g. from a ` +
					"received attachment's file_ref). Captions over 1024 characters are rejected.",
				inputSchema: z.object({
					chat_id: chatIdSchema,
					[field]: z.string().min(1).describe("HTTPS URL or Telegram file_id"),
					caption: z.string().optional().describe("Caption (<= 1024 chars)"),
					parse_mode: parseModeSchema,
					reply_to_message_id: replyToSchema,
				}),
				annotations: { readOnlyHint: false, openWorldHint: true },
			},
			async (input: Record<string, unknown>) => {
				const chatId = input.chat_id as string;
				const media = input[field] as string;
				const caption = input.caption as string | undefined;
				if (media.startsWith("http://")) {
					return fail(`${field} URL must use https`);
				}
				if (caption !== undefined && caption.length > CAPTION_LIMIT) {
					return fail(
						`caption exceeds Telegram's ${CAPTION_LIMIT}-character limit (got ${caption.length})`,
					);
				}
				try {
					const sent = await api.call<TelegramMessage>(method, {
						chat_id: chatId,
						[field]: media,
						...(caption !== undefined ? { caption } : {}),
						...(input.parse_mode ? { parse_mode: input.parse_mode } : {}),
						...replyParameters(input.reply_to_message_id as string | undefined),
					});
					afterSend(chatId);
					return ok({ message_id: String(sent.message_id) });
				} catch (err) {
					return fail(errorText(err));
				}
			},
		);
	}

	registerMediaTool("telegram_send_photo", "sendPhoto", "photo", "a photo");
	registerMediaTool("telegram_send_document", "sendDocument", "document", "a file");

	mcpServer.registerTool(
		"telegram_send_chat_action",
		{
			description:
				"Show a chat action (typing, upload_photo, ...) in a Telegram chat for about 5 seconds.",
			inputSchema: z.object({
				chat_id: chatIdSchema,
				action: z.enum(CHAT_ACTIONS).default("typing"),
			}),
			annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
		},
		async ({ chat_id, action }) => {
			try {
				await api.call("sendChatAction", { chat_id, action });
				return ok("sent");
			} catch (err) {
				return fail(errorText(err));
			}
		},
	);

	mcpServer.registerTool(
		"telegram_set_reaction",
		{
			description:
				"Set the bot's emoji reaction on a Telegram message (replaces any previous bot reaction). " +
				"Pass an empty emoji to clear it. Telegram accepts only its standard reaction emoji set.",
			inputSchema: z.object({
				chat_id: chatIdSchema,
				message_id: z.string().regex(/^\d+$/).describe("Target message_id from the event data"),
				emoji: z.string().describe('Reaction emoji, e.g. "👍"; empty string clears'),
			}),
			annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
		},
		async ({ chat_id, message_id, emoji }) => {
			try {
				await api.call("setMessageReaction", {
					chat_id,
					message_id: Number(message_id),
					reaction: emoji ? [{ type: "emoji", emoji }] : [],
				});
				return ok("sent");
			} catch (err) {
				return fail(errorText(err));
			}
		},
	);

	// ── Update handling ──────────────────────────────────────────────────
	async function collectAttachments(msg: TelegramMessage): Promise<EventAttachment[]> {
		const out: EventAttachment[] = [];

		async function add(
			fileId: string,
			filename: string,
			size: number | undefined,
			maybeImage: boolean,
		): Promise<void> {
			if (maybeImage && (size ?? 0) < ATTACHMENT_FILE_REF_THRESHOLD) {
				try {
					const file = await api.call<TelegramFile>("getFile", { file_id: fileId });
					const fileSize = file.file_size ?? size ?? 0;
					if (file.file_path && fileSize < ATTACHMENT_FILE_REF_THRESHOLD) {
						const bytes = await api.downloadFile(file.file_path);
						const mediaType =
							bytes.length < ATTACHMENT_FILE_REF_THRESHOLD ? sniffImageMediaType(bytes) : null;
						if (mediaType) {
							out.push({
								type: "image",
								source: {
									type: "base64",
									media_type: mediaType,
									data: Buffer.from(bytes).toString("base64"),
								},
							});
							return;
						}
					}
				} catch (err) {
					logger.warn("[telegram-server] Failed to download attachment; sending file_ref", {
						fileId,
						error: errorText(err),
					});
				}
			}
			out.push({ type: "file_ref", file_id: fileId, filename, size: size ?? 0 });
		}

		if (msg.photo && msg.photo.length > 0) {
			const largest = msg.photo.reduce((a, b) =>
				(b.file_size ?? b.width * b.height) > (a.file_size ?? a.width * a.height) ? b : a,
			);
			await add(largest.file_id, `photo-${msg.message_id}.jpg`, largest.file_size, true);
		}
		if (msg.document) {
			await add(
				msg.document.file_id,
				msg.document.file_name ?? `document-${msg.message_id}`,
				msg.document.file_size,
				msg.document.mime_type?.startsWith("image/") === true,
			);
		}
		for (const kind of ["audio", "video", "voice", "sticker"] as const) {
			const media = msg[kind];
			if (!media) continue;
			await add(
				media.file_id,
				media.file_name ?? `${kind}-${msg.message_id}`,
				media.file_size,
				false,
			);
		}
		return out;
	}

	/** Parses `/name@bot arg...` into a matching command spec, or null. */
	function matchCommand(
		text: string,
	): { spec: PlatformCommandSpec; options: Record<string, unknown> } | null {
		if (commands.length === 0 || !text.startsWith("/")) return null;
		const [head, ...rest] = text.trim().split(/\s+/);
		const [rawName, addressee] = head.slice(1).split("@");
		if (addressee && botUsername && addressee.toLowerCase() !== botUsername) return null;
		const spec = commands.find((c) => c.name === rawName.toLowerCase());
		if (!spec) return null;
		const options: Record<string, unknown> = {};
		spec.options.forEach((opt, i) => {
			const isLast = i === spec.options.length - 1;
			const value = isLast ? rest.slice(i).join(" ") : rest[i];
			if (value) options[opt.name] = value;
		});
		return { spec, options };
	}

	async function runCommand(
		msg: TelegramMessage,
		match: { spec: PlatformCommandSpec; options: Record<string, unknown> },
	): Promise<void> {
		const chatId = String(msg.chat.id);
		let reply: string;
		try {
			reply = await match.spec.handler({
				command: match.spec.name,
				options: match.options,
				channel_id: chatId,
				user_id: String(msg.from?.id),
				server_name: serverName,
			});
		} catch (err) {
			reply = `Error: ${err instanceof Error ? err.message : String(err)}`;
		}
		try {
			await api.call("sendMessage", {
				chat_id: chatId,
				text: reply.slice(0, MESSAGE_TEXT_LIMIT) || "(no output)",
				...replyParameters(String(msg.message_id)),
			});
		} catch (err) {
			logger.warn("[telegram-server] Failed to send command reply", {
				command: match.spec.name,
				error: errorText(err),
			});
		}
	}

	async function handleUpdate(update: TelegramUpdate): Promise<void> {
		const msg = update.message;
		if (!msg) return;
		const from = msg.from;
		if (!from || from.is_bot) return;
		if (msg.chat.type === "channel") return;

		// Sender gate, applied to private chats AND groups: adding the bot to a
		// group must not let non-allowlisted members drive the agent.
		if (!allowedUsers.has(String(from.id))) {
			logger.debug("[telegram-server] Ignoring message from non-allowed user", {
				userId: from.id,
				chatType: msg.chat.type,
			});
			return;
		}

		const chatId = String(msg.chat.id);
		const eventId = `${chatId}:${msg.message_id}`;
		if (recentMessageIds.has(eventId)) return;
		recentMessageIds.add(eventId);
		if (recentMessageIds.size > RECENT_MESSAGE_CAPACITY) {
			const first = recentMessageIds.values().next().value;
			if (first) recentMessageIds.delete(first);
		}

		knownChats.set(chatId, {
			chat_id: chatId,
			chat_type: msg.chat.type,
			title: chatTitle(msg.chat),
		});

		const text = msg.text ?? msg.caption ?? "";
		const command = msg.text ? matchCommand(msg.text) : null;
		if (command) {
			await runCommand(msg, command);
			return;
		}

		const attachments = await collectAttachments(msg);
		const userId = String(from.id);
		const delivered = emitEvent(eventId, "message.received", {
			author: {
				id: userId,
				username: from.username ?? null,
				display_name: displayName(from),
				bound_user: identities[userId] ?? null,
			},
			chat_id: chatId,
			chat_type: msg.chat.type,
			chat_title: msg.chat.type === "private" ? null : chatTitle(msg.chat),
			content: text,
			attachments,
			message_id: String(msg.message_id),
			reply_to_message_id: msg.reply_to_message ? String(msg.reply_to_message.message_id) : null,
		});
		if (delivered > 0) startTyping(chatId);
	}

	// ── getUpdates long-poll loop ────────────────────────────────────────
	let offset = 0;
	/** Highest offset Telegram has seen in a request, i.e. confirmed. */
	let confirmedOffset = 0;
	let stopped = false;
	const pollAbort = new AbortController();
	let loopPromise: Promise<void> | null = null;

	async function pollLoop(): Promise<void> {
		let failures = 0;
		while (!stopped) {
			try {
				const requestOffset = offset;
				const updates = await api.call<TelegramUpdate[]>(
					"getUpdates",
					{
						...(requestOffset > 0 ? { offset: requestOffset } : {}),
						timeout: pollTimeoutSeconds,
						allowed_updates: ["message"],
					},
					{ signal: pollAbort.signal, timeoutMs: (pollTimeoutSeconds + 15) * 1000 },
				);
				confirmedOffset = Math.max(confirmedOffset, requestOffset);
				failures = 0;
				for (const update of updates) {
					if (stopped) break;
					// Advance before handling: a handler failure must not wedge the
					// loop re-fetching the same poisoned update forever.
					offset = Math.max(offset, update.update_id + 1);
					try {
						await handleUpdate(update);
					} catch (err) {
						logger.error("[telegram-server] Update handler error", {
							updateId: update.update_id,
							error: errorText(err),
						});
					}
				}
			} catch (err) {
				if (stopped) break;
				failures++;
				const delayMs =
					err instanceof TelegramApiError && err.retryAfter !== undefined
						? err.retryAfter * 1000
						: Math.min(retryMaxMs, retryBaseMs * 2 ** (failures - 1));
				const conflict = err instanceof TelegramApiError && err.errorCode === 409;
				logger.warn(
					conflict
						? "[telegram-server] getUpdates conflict — another poller or a webhook owns this bot token"
						: "[telegram-server] getUpdates failed",
					{ error: errorText(err), failures, delayMs },
				);
				await abortableSleep(delayMs, pollAbort.signal);
			}
		}
	}

	mcpServer.startPolling = () => {
		if (loopPromise || stopped) return;
		loopPromise = pollLoop();
	};

	mcpServer.updateConfig = (settings) => {
		allowedUsers = new Set<string>([...settings.allowed_users, ...Object.keys(identities)]);
		if (allowedUsers.size === 0) {
			logger.warn(
				"[telegram-server] No allowed users configured — every incoming message will be ignored",
			);
		}
	};

	const originalClose = mcpServer.close.bind(mcpServer);
	mcpServer.close = async (...args) => {
		if (!stopped) {
			stopped = true;
			pollAbort.abort();
			for (const chatId of Array.from(typingTimers.keys())) stopTyping(chatId);
			for (const sub of Array.from(subscriptions)) sub.release();
			await loopPromise?.catch(() => {});
			// Confirm processed updates so the next leader does not receive them
			// again. Best-effort: on failure Telegram redelivers, and the
			// `<chat_id>:<message_id>` event id dedups the intake row.
			if (offset > confirmedOffset) {
				try {
					await api.call(
						"getUpdates",
						{ offset, timeout: 0, limit: 1, allowed_updates: ["message"] },
						{ timeoutMs: 5_000 },
					);
					confirmedOffset = offset;
				} catch (err) {
					logger.warn("[telegram-server] Failed to confirm update offset on shutdown", {
						error: errorText(err),
					});
				}
			}
		}
		return originalClose(...args);
	};

	if (options.autoStart !== false) mcpServer.startPolling();

	return mcpServer;
}
