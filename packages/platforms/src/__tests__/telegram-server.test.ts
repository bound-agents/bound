import { afterEach, describe, expect, it } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { TelegramApiError } from "../connectors/telegram-api.js";
import {
	createTelegramServer,
	type TelegramMcpServer,
	type TelegramServerOptions,
} from "../connectors/telegram-server.js";
import { ACTIVITY_NOTIFICATION, EventsErrorCode } from "../events-protocol.js";
import type { PlatformCommandInvocation } from "../platform-commands.js";
import { openStream, waitUntil } from "./events-test-helpers.js";
import {
	createMockTelegramApi,
	messageUpdate,
	PNG_BYTES,
	silentLogger,
	telegramConfig,
} from "./telegram-test-helpers.js";

const passthrough = z.object({}).passthrough();

let server: TelegramMcpServer | null = null;
let client: Client | null = null;

afterEach(async () => {
	await client?.close();
	await server?.close();
	client = null;
	server = null;
});

async function connect(
	mock: ReturnType<typeof createMockTelegramApi>,
	configOverrides: Parameters<typeof telegramConfig>[0] = {},
	options: TelegramServerOptions = {},
) {
	server = createTelegramServer(telegramConfig(configOverrides), mock.api, silentLogger, {
		retryBaseMs: 5,
		typingIntervalMs: 60_000,
		...options,
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
	await client.connect(clientTransport);
	return client;
}

function eventsOf(stream: Awaited<ReturnType<typeof openStream>>) {
	return stream.notifications
		.filter((n) => n.method === "notifications/events/event")
		.map((n) => n.params as { eventId: string; cursor: string; data: Record<string, unknown> });
}

function textOf(result: unknown): string {
	return (result as { content: Array<{ text: string }> }).content[0].text;
}

describe("Telegram MCP server — events", () => {
	it("lists message.received with a required chat_id argument", async () => {
		const c = await connect(createMockTelegramApi());
		const result = (await c.request({ method: "events/list", params: {} }, passthrough)) as {
			events: Array<{ name: string; delivery: string[]; inputSchema: { required: string[] } }>;
		};
		expect(result.events.map((e) => e.name)).toEqual(["message.received"]);
		expect(result.events[0].delivery).toEqual(["push", "poll"]);
		expect(result.events[0].inputSchema.required).toEqual(["chat_id"]);
	});

	it("delivers an allowed private message with identity resolution and starts typing", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock, { allowed_users: [] }, { identities: { "111": "alice" } });
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});

		mock.pushUpdates([messageUpdate({ text: "hi bound" })]);
		await waitUntil(() => eventsOf(stream).length === 1);

		const [event] = eventsOf(stream);
		expect(event.data).toMatchObject({
			author: { id: "111", username: "alice", display_name: "Alice A", bound_user: "alice" },
			chat_id: "111",
			chat_type: "private",
			chat_title: null,
			content: "hi bound",
			attachments: [],
			reply_to_message_id: null,
		});
		expect(event.eventId).toBe(`111:${event.data.message_id}`);
		await waitUntil(() => mock.callsTo("sendChatAction").length === 1);
		expect(mock.callsTo("sendChatAction")[0].params).toEqual({ chat_id: "111", action: "typing" });
		stream.close();
	});

	it("drops messages from non-allowed users, bots, and channels — private and group alike", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const group = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "-100" },
		});

		mock.pushUpdates([
			messageUpdate({ from_id: 222, chat_id: -100, text: "stranger in group" }),
			messageUpdate({ from_id: 222, text: "stranger in DM" }),
			{
				update_id: 9_000,
				message: {
					message_id: 1,
					date: 0,
					chat: { id: -100, type: "supergroup" },
					from: { id: 111, is_bot: true, first_name: "Bot" },
					text: "bot",
				},
			},
			{
				update_id: 9_001,
				message: {
					message_id: 2,
					date: 0,
					chat: { id: -200, type: "channel" },
					from: { id: 111, is_bot: false, first_name: "Alice" },
					text: "channel post",
				},
			},
			messageUpdate({ from_id: 111, chat_id: -100, text: "allowed in group" }),
		]);

		await waitUntil(() => eventsOf(group).length === 1);
		// Let the loop finish the batch before asserting nothing else arrived.
		await waitUntil(() => mock.callsTo("getUpdates").length >= 2);
		const events = eventsOf(group);
		expect(events).toHaveLength(1);
		expect(events[0].data).toMatchObject({
			content: "allowed in group",
			chat_type: "supergroup",
			chat_title: "Ops Room",
		});
		group.close();
	});

	it("denies everyone when no users are allowed", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock, { allowed_users: [] });
		mock.pushUpdates([messageUpdate({ text: "anyone?" })]);
		await waitUntil(() => mock.callsTo("getUpdates").length >= 2);
		const result = (await c.request(
			{
				method: "events/poll",
				params: { name: "message.received", arguments: { chat_id: "-1" }, cursor: "0" },
			},
			passthrough,
		)) as { events: unknown[] };
		expect(result.events).toEqual([]);
	});

	it("#900: updateConfig applies allowed_users changes without restarting the poll loop", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock, { allowed_users: ["111"] });
		const group = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "-100" },
		});
		mock.pushUpdates([messageUpdate({ from_id: 111, chat_id: -100, text: "before" })]);
		await waitUntil(() => eventsOf(group).length === 1);

		server?.updateConfig(telegramConfig({ allowed_users: ["222"] }));
		const removedDm = messageUpdate({ from_id: 111, text: "removed in DM" });
		mock.pushUpdates([
			messageUpdate({ from_id: 111, chat_id: -100, text: "removed in group" }),
			removedDm,
			messageUpdate({ from_id: 222, chat_id: -100, text: "added" }),
		]);
		await waitUntil(() => eventsOf(group).length === 2);
		await waitUntil(() => mock.callsTo("getUpdates").length >= 3);
		expect(eventsOf(group).map((e) => e.data.content)).toEqual(["before", "added"]);
		// One poll loop throughout: the offset kept advancing, so nothing is refetched.
		const offsets = mock
			.callsTo("getUpdates")
			.map((call) => call.params.offset as number | undefined)
			.filter((offset): offset is number => offset !== undefined);
		expect(offsets.length).toBeGreaterThan(1);
		expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
		expect(new Set(offsets).size).toBe(offsets.length);
		group.close();

		// A private chat with the removed user can no longer be subscribed.
		await expect(
			openStream(c, { name: "message.received", arguments: { chat_id: "111" } }),
		).rejects.toThrow(/not in allowed_users/);
		const listed = await c.callTool({ name: "telegram_list_chats", arguments: {} });
		expect(textOf(listed)).toContain('"222"');
		expect(textOf(listed)).not.toContain('"111"');
	});

	it("dedups a redelivered chat:message and tracks the getUpdates offset", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});

		const update = messageUpdate({ update_id: 41 });
		mock.pushUpdates([update]);
		mock.pushUpdates([{ ...update, update_id: 42 }]);
		await waitUntil(() => mock.callsTo("getUpdates").length >= 3);

		expect(eventsOf(stream)).toHaveLength(1);
		const polls = mock.callsTo("getUpdates");
		expect(polls[0].params.offset).toBeUndefined();
		expect(polls[1].params.offset).toBe(42);
		expect(polls[2].params.offset).toBe(43);
		expect(polls[0].params.allowed_updates).toEqual(["message"]);
		stream.close();
	});

	it("keeps cursors increasing when Telegram restarts update ids at a lower value", async () => {
		const mock = createMockTelegramApi();
		let clock = 1_000;
		const c = await connect(mock, {}, { now: () => clock });
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});

		mock.pushUpdates([messageUpdate({ update_id: 500_000 })]);
		await waitUntil(() => eventsOf(stream).length === 1);
		mock.pushUpdates([messageUpdate({ update_id: 7 }), messageUpdate({ update_id: 8 })]);
		await waitUntil(() => eventsOf(stream).length === 3);
		clock = 2_000;
		mock.pushUpdates([messageUpdate({ update_id: 9 })]);
		await waitUntil(() => eventsOf(stream).length === 4);

		const cursors = eventsOf(stream).map((e) => BigInt(e.cursor));
		expect(cursors).toEqual([1_000_000n, 1_000_001n, 1_000_002n, 2_000_000n]);
		stream.close();
	});

	it("poll with a null cursor starts from now; a cursor replays buffered events", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const first = (await c.request(
			{
				method: "events/poll",
				params: { name: "message.received", arguments: { chat_id: "111" } },
			},
			passthrough,
		)) as { cursor: string; events: unknown[] };
		expect(first.events).toEqual([]);

		mock.pushUpdates([messageUpdate({ text: "one" }), messageUpdate({ text: "two" })]);
		await waitUntil(() => mock.callsTo("getUpdates").length >= 2);

		const replay = (await c.request(
			{
				method: "events/poll",
				params: {
					name: "message.received",
					arguments: { chat_id: "111" },
					cursor: first.cursor,
					maxEvents: 1,
				},
			},
			passthrough,
		)) as { cursor: string; events: Array<{ data: { content: string } }>; hasMore: boolean };
		expect(replay.events.map((e) => e.data.content)).toEqual(["one"]);
		expect(replay.hasMore).toBe(true);

		const rest = (await c.request(
			{
				method: "events/poll",
				params: { name: "message.received", arguments: { chat_id: "111" }, cursor: replay.cursor },
			},
			passthrough,
		)) as { events: Array<{ data: { content: string } }>; hasMore: boolean };
		expect(rest.events.map((e) => e.data.content)).toEqual(["two"]);
		expect(rest.hasMore).toBe(false);
	});

	it("rejects malformed, non-allowed, and inaccessible subscriptions", async () => {
		const mock = createMockTelegramApi();
		mock.on("getChat", (params) => {
			if (params.chat_id === "-404")
				throw new TelegramApiError("getChat", 400, "Bad Request: chat not found");
			if (params.chat_id === "-500") throw new TelegramApiError("getChat", 502, "Bad Gateway");
			return { id: Number(params.chat_id), type: "supergroup" };
		});
		const c = await connect(mock);
		const poll = (chat_id: unknown) =>
			c.request(
				{
					method: "events/poll",
					params: { name: "message.received", arguments: chat_id === undefined ? {} : { chat_id } },
				},
				passthrough,
			);

		await expect(poll(undefined)).rejects.toMatchObject({ code: EventsErrorCode.InvalidParams });
		await expect(poll("@name")).rejects.toMatchObject({ code: EventsErrorCode.InvalidParams });
		await expect(poll("222")).rejects.toMatchObject({ code: EventsErrorCode.Forbidden });
		await expect(poll("-404")).rejects.toMatchObject({ code: EventsErrorCode.Forbidden });
		// Transient failure must not reject the subscription.
		await expect(poll("-500")).resolves.toMatchObject({ events: [] });
		await expect(
			c.request({ method: "events/poll", params: { name: "nope", arguments: {} } }, passthrough),
		).rejects.toMatchObject({ code: EventsErrorCode.NotFound });
	});

	it("inlines small images and file_refs other media", async () => {
		const mock = createMockTelegramApi();
		mock.setFile("path/photo-big", PNG_BYTES);
		const c = await connect(mock);
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});

		mock.pushUpdates([
			messageUpdate({
				text: undefined,
				caption: "look",
				photo: [
					{ file_id: "photo-small", file_unique_id: "a", width: 90, height: 90, file_size: 100 },
					{ file_id: "photo-big", file_unique_id: "b", width: 800, height: 800, file_size: 5_000 },
				],
				document: {
					file_id: "doc-1",
					file_unique_id: "c",
					file_name: "report.pdf",
					mime_type: "application/pdf",
					file_size: 3_000_000,
				},
				voice: { file_id: "voice-1", file_unique_id: "d", file_size: 2_000 },
			}),
		]);
		await waitUntil(() => eventsOf(stream).length === 1);

		const [event] = eventsOf(stream);
		expect(event.data.content).toBe("look");
		expect(event.data.attachments).toEqual([
			{
				type: "image",
				source: {
					type: "base64",
					media_type: "image/png",
					data: Buffer.from(PNG_BYTES).toString("base64"),
				},
			},
			{ type: "file_ref", file_id: "doc-1", filename: "report.pdf", size: 3_000_000 },
			{
				type: "file_ref",
				file_id: "voice-1",
				filename: expect.stringMatching(/^voice-/),
				size: 2_000,
			},
		]);
		// Only the largest photo size is fetched; non-image media is never downloaded.
		expect(mock.callsTo("getFile").map((call) => call.params.file_id)).toEqual(["photo-big"]);
		stream.close();
	});

	it("falls back to file_ref when an image download fails", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});
		mock.pushUpdates([
			messageUpdate({
				photo: [{ file_id: "missing", file_unique_id: "m", width: 10, height: 10, file_size: 10 }],
			}),
		]);
		await waitUntil(() => eventsOf(stream).length === 1);
		expect(eventsOf(stream)[0].data.attachments).toEqual([
			{
				type: "file_ref",
				file_id: "missing",
				filename: expect.stringMatching(/^photo-/),
				size: 10,
			},
		]);
		stream.close();
	});

	it("routes platform commands deterministically without emitting an event", async () => {
		const mock = createMockTelegramApi();
		const invocations: PlatformCommandInvocation[] = [];
		const c = await connect(
			mock,
			{},
			{
				botUser: { id: 999, is_bot: true, first_name: "Bound", username: "bound_bot" },
				commands: [
					{
						name: "model",
						description: "Switch model",
						options: [{ name: "model", description: "Model id", required: false }],
						restricted: true,
						handler: async (invocation) => {
							invocations.push(invocation);
							return `switched to ${invocation.options.model}`;
						},
					},
				],
			},
		);
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});

		mock.pushUpdates([
			messageUpdate({ text: "/model@other_bot gpt" }),
			messageUpdate({ text: "/model@Bound_Bot claude opus" }),
		]);
		await waitUntil(() => mock.callsTo("sendMessage").length === 1);

		expect(invocations).toHaveLength(1);
		expect(invocations[0]).toMatchObject({
			command: "model",
			options: { model: "claude opus" },
			channel_id: "111",
			user_id: "111",
			server_name: "telegram",
		});
		expect(mock.callsTo("sendMessage")[0].params).toMatchObject({
			chat_id: "111",
			text: "switched to claude opus",
		});
		// The command addressed to another bot is an ordinary message.
		expect(eventsOf(stream).map((e) => e.data.content)).toEqual(["/model@other_bot gpt"]);
		stream.close();
	});

	it("backs off and recovers after getUpdates failures", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const stream = await openStream(c, {
			name: "message.received",
			arguments: { chat_id: "111" },
		});
		mock.failNextPoll(new TelegramApiError("getUpdates", 409, "Conflict"));
		mock.failNextPoll(new Error("network down"));
		mock.pushUpdates([messageUpdate({ text: "after recovery" })]);
		await waitUntil(() => eventsOf(stream).length === 1);
		expect(mock.callsTo("getUpdates").length).toBeGreaterThanOrEqual(3);
		stream.close();
	});

	it("toggles typing from the registry activity signal", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock, {}, { typingIntervalMs: 10 });
		await c.notification({
			method: ACTIVITY_NOTIFICATION,
			params: { params: { chat_id: "111" }, state: "working" },
		});
		await waitUntil(() => mock.callsTo("sendChatAction").length >= 2);
		await c.notification({
			method: ACTIVITY_NOTIFICATION,
			params: { params: { chat_id: "111" }, state: "idle" },
		});
		await new Promise((r) => setTimeout(r, 20));
		const settled = mock.callsTo("sendChatAction").length;
		await new Promise((r) => setTimeout(r, 40));
		expect(mock.callsTo("sendChatAction").length).toBe(settled);
	});

	it("close() stops polling and confirms the processed offset", async () => {
		const mock = createMockTelegramApi();
		await connect(mock);
		mock.pushUpdates([messageUpdate({ update_id: 77 })]);
		await waitUntil(() => mock.callsTo("getUpdates").length >= 2);

		await server?.close();
		server = null;
		const polls = mock.callsTo("getUpdates");
		const last = polls[polls.length - 1];
		// The in-flight long poll carrying offset 78 was aborted before Telegram
		// answered, so close() re-sends the offset in a zero-timeout confirm.
		expect(last.params).toMatchObject({ offset: 78, timeout: 0 });
	});

	it("close() issues a confirming getUpdates when the offset was never sent", async () => {
		const mock = createMockTelegramApi();
		let releasePoll: (() => void) | null = null;
		let pollCount = 0;
		mock.on("getUpdates", async (params) => {
			if (params.timeout === 0) return [];
			pollCount++;
			if (pollCount === 1) return [messageUpdate({ update_id: 90 })];
			// Hold the second poll open until close() aborts the loop.
			await new Promise<void>((resolve) => {
				releasePoll = resolve;
			});
			throw new Error("aborted");
		});
		const s = createTelegramServer(telegramConfig(), mock.api, silentLogger, {
			autoStart: false,
		});
		s.startPolling();
		await waitUntil(() => pollCount === 2);
		// Simulate the second request never reaching Telegram: drop the offset it carried.
		const closing = s.close();
		(releasePoll as (() => void) | null)?.();
		await closing;
		const polls = mock.callsTo("getUpdates");
		expect(polls[polls.length - 1].params).toMatchObject({ offset: 91 });
	});
});

describe("Telegram MCP server — tools", () => {
	it("annotates discovery tools read-only and write tools not read-only", async () => {
		const c = await connect(createMockTelegramApi());
		const { tools } = await c.listTools();
		const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
		expect(hints).toEqual({
			telegram_list_chats: true,
			telegram_get_chat: true,
			telegram_send_message: false,
			telegram_send_photo: false,
			telegram_send_document: false,
			telegram_send_chat_action: false,
			telegram_set_reaction: false,
		});
	});

	it("telegram_list_chats lists allowlisted private chats and groups seen this session", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock, { allowed_users: ["111"] }, { identities: { "333": "carol" } });
		mock.pushUpdates([messageUpdate({ chat_id: -100 })]);
		await waitUntil(() => mock.callsTo("getUpdates").length >= 2);

		const result = await c.callTool({ name: "telegram_list_chats", arguments: {} });
		expect(JSON.parse(textOf(result))).toEqual([
			{ chat_id: "111", chat_type: "private", user_id: "111", bound_user: null },
			{ chat_id: "333", chat_type: "private", user_id: "333", bound_user: "carol" },
			{ chat_id: "-100", chat_type: "supergroup", title: "Ops Room" },
		]);
	});

	it("telegram_get_chat returns normalized chat details", async () => {
		const mock = createMockTelegramApi();
		mock.on("getChat", () => ({
			id: -100,
			type: "supergroup",
			title: "Ops Room",
			description: "on-call",
		}));
		const c = await connect(mock);
		const result = await c.callTool({ name: "telegram_get_chat", arguments: { chat_id: "-100" } });
		expect(JSON.parse(textOf(result))).toEqual({
			chat_id: "-100",
			chat_type: "supergroup",
			title: "Ops Room",
			username: null,
			description: "on-call",
		});
	});

	it("telegram_send_message sends with reply parameters and enforces the 4096 limit", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const sent = await c.callTool({
			name: "telegram_send_message",
			arguments: {
				chat_id: "111",
				text: "<b>hi</b>",
				parse_mode: "HTML",
				reply_to_message_id: "5",
			},
		});
		expect(JSON.parse(textOf(sent))).toEqual({ message_id: "1000" });
		expect(mock.callsTo("sendMessage")[0].params).toEqual({
			chat_id: "111",
			text: "<b>hi</b>",
			parse_mode: "HTML",
			reply_parameters: { message_id: 5, allow_sending_without_reply: true },
		});

		const tooLong = await c.callTool({
			name: "telegram_send_message",
			arguments: { chat_id: "111", text: "x".repeat(4097) },
		});
		expect(tooLong.isError).toBe(true);
		expect(textOf(tooLong)).toContain("4096");
		expect(mock.callsTo("sendMessage")).toHaveLength(1);
	});

	it("surfaces Bot API errors with retry_after", async () => {
		const mock = createMockTelegramApi();
		mock.on("sendMessage", () => {
			throw new TelegramApiError("sendMessage", 429, "Too Many Requests", 7);
		});
		const c = await connect(mock);
		const result = await c.callTool({
			name: "telegram_send_message",
			arguments: { chat_id: "111", text: "hi" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("retry after 7s");
	});

	it("telegram_send_photo / send_document accept https URLs or file_ids and cap captions", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		await c.callTool({
			name: "telegram_send_photo",
			arguments: { chat_id: "111", photo: "https://example.com/a.png", caption: "pic" },
		});
		await c.callTool({
			name: "telegram_send_document",
			arguments: { chat_id: "-100", document: "doc-1" },
		});
		expect(mock.callsTo("sendPhoto")[0].params).toEqual({
			chat_id: "111",
			photo: "https://example.com/a.png",
			caption: "pic",
		});
		expect(mock.callsTo("sendDocument")[0].params).toEqual({ chat_id: "-100", document: "doc-1" });

		const insecure = await c.callTool({
			name: "telegram_send_photo",
			arguments: { chat_id: "111", photo: "http://example.com/a.png" },
		});
		expect(insecure.isError).toBe(true);
		const longCaption = await c.callTool({
			name: "telegram_send_document",
			arguments: { chat_id: "111", document: "doc-1", caption: "c".repeat(1025) },
		});
		expect(longCaption.isError).toBe(true);
		expect(mock.callsTo("sendPhoto")).toHaveLength(1);
		expect(mock.callsTo("sendDocument")).toHaveLength(1);
	});

	it("telegram_set_reaction and telegram_send_chat_action map to the Bot API", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		await c.callTool({
			name: "telegram_set_reaction",
			arguments: { chat_id: "111", message_id: "12", emoji: "👍" },
		});
		await c.callTool({
			name: "telegram_set_reaction",
			arguments: { chat_id: "111", message_id: "12", emoji: "" },
		});
		await c.callTool({
			name: "telegram_send_chat_action",
			arguments: { chat_id: "111", action: "upload_photo" },
		});
		expect(mock.callsTo("setMessageReaction").map((call) => call.params)).toEqual([
			{ chat_id: "111", message_id: 12, reaction: [{ type: "emoji", emoji: "👍" }] },
			{ chat_id: "111", message_id: 12, reaction: [] },
		]);
		expect(mock.callsTo("sendChatAction")[0].params).toEqual({
			chat_id: "111",
			action: "upload_photo",
		});
	});

	it("rejects a malformed chat_id at the schema", async () => {
		const mock = createMockTelegramApi();
		const c = await connect(mock);
		const result = await c.callTool({
			name: "telegram_send_message",
			arguments: { chat_id: "not a chat", text: "hi" },
		});
		expect(result.isError).toBe(true);
		expect(mock.callsTo("sendMessage")).toHaveLength(0);
	});
});
