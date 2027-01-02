import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PROVIDER_IMAGE_BASE64_MAX_BYTES } from "@bound/llm";
import type { Logger, PlatformConnectorConfig } from "@bound/shared";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { createDiscordServer } from "../connectors/discord-server";
import type { PlatformCommandInvocation, PlatformCommandSpec } from "../platform-commands";
import { openStream } from "./events-test-helpers";

// Mock Logger
const mockLogger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
};

// Import ChannelType from discord.js
import { ChannelType } from "discord.js";

// Mock Discord types
interface MockDiscordChannel {
	type?: number;
	name?: string;
	isDMBased: () => boolean;
	isTextBased?: () => boolean;
	sendTyping: () => Promise<void>;
	send: (content: string) => Promise<unknown>;
}

interface MockDiscordMessage {
	id: string;
	author: { id: string; username: string; displayName: string | null; bot: boolean };
	content: string;
	channelId: string;
	guildId?: string | null;
	channel: MockDiscordChannel;
	attachments: Map<
		string,
		{ id: string; name: string; size: number; url: string; contentType?: string | null }
	>;
}

interface MockDiscordInteraction {
	id: string;
	user: { id: string; username: string; displayName: string | null };
	channelId: string;
	isChatInputCommand: () => boolean;
	isContextMenuCommand: () => boolean;
	deferReply: (options: { ephemeral: boolean }) => Promise<void>;
	editReply: (options: { content: string }) => Promise<unknown>;
	commandName?: string;
	options?: { data?: Array<{ name: string; value: unknown }> };
	targetMessage?: MockDiscordMessage;
}

/**
 * Create a mock Discord client that tracks event handlers and calls
 */
function createMockDiscordClient() {
	const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
	const sendTypingCalls: string[] = [];
	const sendCalls: Array<{ channelId: string; content: string }> = [];
	const editReplyCalls: string[] = [];
	const commandSetCalls: unknown[][] = [];
	// Global application commands already registered with Discord. A test can
	// seed this before createDiscordServer runs to model out-of-band commands.
	const existingCommands: Array<{ id: string; name: string; type: number }> = [];
	const commandCreateCalls: Array<{ name: string }> = [];
	const commandEditCalls: Array<{ id: string; data: { name: string } }> = [];
	const interactionStore = new Map<string, MockDiscordInteraction>();
	const createDMCalls: string[] = [];
	const dmOverrides = new Map<string, { id?: string; error?: Error }>();
	// Per-channel fetch overrides so a test can make client.channels.fetch
	// return a guild (non-DM) text channel or a non-text channel. `canView`
	// (default true) and `guild` (default false) let a test model a guild
	// channel the bot lacks View Channel permission on, for subscription-time
	// permission validation.
	const channelOverrides = new Map<
		string,
		{ isDMBased: boolean; isTextBased: boolean; canView?: boolean; guild?: boolean }
	>();
	// Guild cache for discord_list_channels enumeration.
	const guildCache = new Map<
		string,
		{
			id: string;
			name: string;
			members: { me: { id: string } };
			channels: { cache: Map<string, unknown> };
		}
	>();

	return {
		on: (event: string, handler: (...args: unknown[]) => void) => {
			if (!handlers.has(event)) {
				handlers.set(event, new Set());
			}
			handlers.get(event)?.add(handler);
		},
		guilds: { cache: guildCache },
		channels: {
			fetch: async (channelId: string) => {
				const override = channelOverrides.get(channelId);
				const isDMBased = override ? override.isDMBased : true;
				const isTextBased = override ? override.isTextBased : true;
				const canView = override?.canView ?? true;
				const isGuild = override?.guild ?? false;
				return {
					isDMBased: () => isDMBased,
					// Real discord.js DM channels report isTextBased() === true.
					isTextBased: () => isTextBased,
					// Guild channels carry a guild ref (with the bot member) and a
					// permissionsFor() resolver; DM channels have neither. The
					// subscription-time permission gate keys off these.
					guild: isGuild ? { id: "guild-1", members: { me: { id: "bot" } } } : undefined,
					permissionsFor: isGuild ? () => ({ has: () => canView }) : undefined,
					sendTyping: async () => {
						sendTypingCalls.push(channelId);
					},
					send: async (content: string) => {
						sendCalls.push({ channelId, content });
						return { id: `msg-${Date.now()}` };
					},
				};
			},
		},
		users: {
			createDM: async (userId: string) => {
				createDMCalls.push(userId);
				const override = dmOverrides.get(userId);
				if (override?.error) {
					throw override.error;
				}
				return { id: override?.id ?? `dm-${userId}` };
			},
		},
		_getHandlers: (event: string) => handlers.get(event) || new Set(),
		_getSendTypingCalls: () => sendTypingCalls,
		_getSendCalls: () => sendCalls,
		_getEditReplyCalls: () => editReplyCalls,
		_getInteractionStore: () => interactionStore,
		_getCreateDMCalls: () => createDMCalls,
		_setDMOverride: (userId: string, override: { id?: string; error?: Error }) => {
			dmOverrides.set(userId, override);
		},
		_setChannelOverride: (
			channelId: string,
			override: { isDMBased: boolean; isTextBased: boolean },
		) => {
			channelOverrides.set(channelId, override);
		},
		_addGuild: (guild: {
			id: string;
			name: string;
			channels: Array<{ id: string; name: string; isTextBased: boolean; canView?: boolean }>;
		}) => {
			const channelCache = new Map<string, unknown>();
			for (const ch of guild.channels) {
				const canView = ch.canView ?? true;
				channelCache.set(ch.id, {
					id: ch.id,
					name: ch.name,
					isTextBased: () => ch.isTextBased,
					// permissionsFor(member) ignores the member arg in the mock and
					// answers from the channel's `canView` flag; ViewChannel is the
					// only permission the list filter checks.
					permissionsFor: () => ({ has: () => canView }),
				});
			}
			guildCache.set(guild.id, {
				id: guild.id,
				name: guild.name,
				// The Guilds intent always caches the bot's own member.
				members: { me: { id: "bot" } },
				channels: { cache: channelCache },
			});
		},
		_storeInteraction: (callbackId: string, interaction: MockDiscordInteraction) => {
			interactionStore.set(callbackId, interaction);
		},
		_triggerMessageCreate: async (msg: MockDiscordMessage) => {
			const msgHandlers = handlers.get("messageCreate") || new Set();
			for (const handler of msgHandlers) {
				await handler(msg);
			}
		},
		_triggerInteractionCreate: async (interaction: MockDiscordInteraction) => {
			const intHandlers = handlers.get("interactionCreate") || new Set();
			for (const handler of intHandlers) {
				await handler(interaction);
			}
		},
		// Application-command registration surface. isReady() => true makes
		// createDiscordServer register immediately instead of waiting on the
		// (never-fired) ready event.
		isReady: () => true,
		application: {
			commands: {
				// Bulk overwrite — must never be called (#505); tracked so tests can
				// assert it stays untouched.
				set: async (cmds: unknown[]) => {
					commandSetCalls.push(cmds);
					return cmds;
				},
				fetch: async () => new Map(existingCommands.map((c) => [c.id, c])),
				create: async (data: { name: string }) => {
					commandCreateCalls.push(data);
					const created = { id: `cmd-${existingCommands.length + 1}`, type: 1, ...data };
					existingCommands.push(created);
					return created;
				},
				edit: async (id: string, data: { name: string }) => {
					commandEditCalls.push({ id, data });
					return { id, ...data };
				},
			},
		},
		_getCommandSetCalls: () => commandSetCalls,
		_getCommandCreateCalls: () => commandCreateCalls,
		_getCommandEditCalls: () => commandEditCalls,
		_getExistingCommands: () => existingCommands,
	};
}

describe("Discord MCP Server", () => {
	let mockDiscordClient: ReturnType<typeof createMockDiscordClient>;
	let server: Awaited<ReturnType<typeof createDiscordServer>>;
	let client: Client;

	beforeEach(async () => {
		mockDiscordClient = createMockDiscordClient() as unknown as ReturnType<
			typeof createMockDiscordClient
		>;
	});

	afterEach(async () => {
		if (client) {
			await client.close();
		}
		if (server) {
			await server.close();
		}
	});

	/**
	 * Helper to create and connect MCP client/server pair
	 */
	async function setupMCPConnection(
		config: PlatformConnectorConfig,
		commands?: PlatformCommandSpec[],
	): Promise<{ server: Awaited<ReturnType<typeof createDiscordServer>>; client: Client }> {
		const discordServer = createDiscordServer(
			config,
			mockDiscordClient as unknown as any,
			mockLogger,
			commands,
		);
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

		await discordServer.connect(serverTransport);

		const mcpClient = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
		await mcpClient.connect(clientTransport);

		return { server: discordServer, client: mcpClient };
	}

	it("should create a Discord MCP server instance", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		expect(server).toBeDefined();
		expect(server.close).toBeDefined();
	});

	it("events/list returns both message.received and interaction.received", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const eventListSchema = z.object({
			events: z.array(
				z.object({
					name: z.string(),
					description: z.string().optional(),
				}),
			),
		});

		const result = await mcpClient.request({ method: "events/list", params: {} }, eventListSchema);

		expect(result.events).toBeDefined();
		expect(result.events.length).toBeGreaterThanOrEqual(2);

		const eventNames = result.events.map((e: { name: string }) => e.name);
		expect(eventNames).toContain("message.received");
		expect(eventNames).toContain("interaction.received");
	});

	it("AC1.4: Bot messages are never emitted as events", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

		const botMessage: MockDiscordMessage = {
			id: "bot-msg-1",
			author: { id: "bot-id", username: "bot", displayName: null, bot: true },
			content: "Bot message",
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		};

		await mockDiscordClient._triggerMessageCreate(botMessage);

		// Give a small delay for any async processing
		await new Promise((resolve) => setTimeout(resolve, 100));

		// Poll for events - should be empty because bot messages are filtered
		const pollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			pollSchema,
		);

		expect(pollResult.events).toBeDefined();
		expect(Array.isArray(pollResult.events)).toBe(true);
		expect(pollResult.events.length).toBe(0);
	});

	it("AC1.5: Non-allowlisted users don't trigger events", async () => {
		const config: PlatformConnectorConfig = { allowed_users: ["user-1"] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

		const disallowedMessage: MockDiscordMessage = {
			id: "msg-disallowed",
			author: { id: "user-2", username: "other", displayName: null, bot: false },
			content: "Disallowed",
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		};

		await mockDiscordClient._triggerMessageCreate(disallowedMessage);

		// Give a small delay for any async processing
		await new Promise((resolve) => setTimeout(resolve, 100));

		// Poll and verify no events were emitted for the non-allowlisted user
		const pollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			pollSchema,
		);

		expect(pollResult.events.length).toBe(0);
	});

	it("AC1.5: Allowlisted users DO trigger events via events/poll", async () => {
		const config: PlatformConnectorConfig = { allowed_users: ["user-1"] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		// First, subscribe to the event to set up the listener
		await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

		// Trigger a message from an allowed user
		const allowedMessage: MockDiscordMessage = {
			id: "msg-allowed",
			author: { id: "user-1", username: "alloweduser", displayName: null, bot: false },
			content: "Allowed message",
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		};

		await mockDiscordClient._triggerMessageCreate(allowedMessage);

		// Give a small delay for any async processing
		await new Promise((resolve) => setTimeout(resolve, 100));

		// Poll for events - should contain the message from allowed user
		const pollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			pollSchema,
		);

		expect(pollResult.events).toBeDefined();
		expect(Array.isArray(pollResult.events)).toBe(true);
		expect(pollResult.events.length).toBeGreaterThan(0);

		// Verify the event contains correct message data
		const messageEvent = pollResult.events[0] as Record<string, unknown>;
		expect(messageEvent.name).toBe("message.received");
		expect(messageEvent.data).toBeDefined();
		const data = messageEvent.data as Record<string, unknown>;
		expect(data.author).toBeDefined();
		const author = data.author as Record<string, unknown>;
		expect(author.id).toBe("user-1");
		expect(data.content).toBe("Allowed message");
		expect(data.channel_id).toBe("ch-1");
	});

	it("#900: updateConfig applies allowed_users removals and additions to the live connector", async () => {
		const config: PlatformConnectorConfig = { allowed_users: ["user-1"] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;
		await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

		const dm = (id: string, authorId: string): MockDiscordMessage => ({
			id,
			author: { id: authorId, username: authorId, displayName: null, bot: false },
			content: `from ${authorId} (${id})`,
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		});

		await mockDiscordClient._triggerMessageCreate(dm("100", "user-1"));
		discordServer.updateConfig({ allowed_users: ["user-2"] });
		await mockDiscordClient._triggerMessageCreate(dm("101", "user-1"));
		await mockDiscordClient._triggerMessageCreate(dm("102", "user-2"));
		// A Discord redelivery of an already-heard message stays deduplicated.
		await mockDiscordClient._triggerMessageCreate(dm("100", "user-1"));

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			z
				.object({ events: z.array(z.object({ data: z.record(z.string(), z.unknown()) })) })
				.passthrough(),
		);
		// The event from before the update is kept, the removed user is ignored,
		// the added user is heard, and nothing is delivered twice.
		expect(pollResult.events.map((e) => e.data.message_id)).toEqual(["100", "102"]);
	});

	it("#900: updateConfig gates event-routed interactions on the new allowed_users", async () => {
		const { server: discordServer, client: mcpClient } = await setupMCPConnection({
			allowed_users: ["user-1"],
		});
		server = discordServer;
		client = mcpClient;
		discordServer.updateConfig({ allowed_users: ["user-2"] });

		const replies: string[] = [];
		let deferred = false;
		const interaction = {
			id: "int-1",
			user: { id: "user-1", username: "removed", displayName: null },
			channelId: "ch-1",
			isChatInputCommand: () => true,
			isContextMenuCommand: () => false,
			commandName: "ask",
			deferReply: async () => {
				deferred = true;
			},
			editReply: async () => ({}),
			reply: async (options: { content: string }) => {
				replies.push(options.content);
			},
		};
		await mockDiscordClient._triggerInteractionCreate(
			interaction as unknown as MockDiscordInteraction,
		);
		expect(deferred).toBe(false);
		expect(replies).toEqual(["You are not authorized to use this command."]);
	});

	it("AC1.6: Small attachments can be processed as base64", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		// Save original fetch
		const originalFetch = global.fetch;

		try {
			// Mock fetch to return a small PNG image (< 1MB)
			// PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
			const pngBuffer = Buffer.from([
				0x89,
				0x50,
				0x4e,
				0x47,
				0x0d,
				0x0a,
				0x1a,
				0x0a, // PNG signature
				...new Array(100).fill(0), // Small image data
			]);

			global.fetch = async () =>
				({
					ok: true,
					bytes: async () => pngBuffer,
				}) as any;

			await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

			// Create a message with a small attachment
			const messageWithAttachment: MockDiscordMessage = {
				id: "msg-with-small-attachment",
				author: { id: "user-1", username: "testuser", displayName: null, bot: false },
				content: "Message with image",
				channelId: "ch-1",
				channel: {
					type: ChannelType.DM,
					isDMBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map([
					[
						"att-1",
						{
							id: "att-1",
							name: "image.png",
							size: 108, // < 1MB
							url: "https://example.com/image.png",
						},
					],
				]),
			};

			await mockDiscordClient._triggerMessageCreate(messageWithAttachment);

			// Give a small delay for async processing
			await new Promise((resolve) => setTimeout(resolve, 100));

			// Poll for the event and verify attachment is base64
			const pollSchema = z.object({
				events: z.array(z.unknown()),
				cursor: z.string(),
				nextPollMs: z.number(),
			});

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
				},
				pollSchema,
			);

			expect(pollResult.events.length).toBeGreaterThan(0);
			const messageEvent = pollResult.events[0] as Record<string, unknown>;
			const eventData = messageEvent.data as Record<string, unknown>;
			const attachments = eventData.attachments as Array<Record<string, unknown>>;

			expect(attachments.length).toBeGreaterThan(0);
			const attachment = attachments[0];
			expect(attachment.type).toBe("image");
			expect((attachment.source as Record<string, unknown>).type).toBe("base64");
			expect((attachment.source as Record<string, unknown>).data).toBeDefined();
			expect(typeof (attachment.source as Record<string, unknown>).data).toBe("string");
		} finally {
			// Restore original fetch
			global.fetch = originalFetch;
		}
	});

	it("AC1.7: Large attachments can be stored as file_ref", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		// Save original fetch
		const originalFetch = global.fetch;

		try {
			// Mock fetch to return a large file buffer
			const largeBuffer = Buffer.alloc(2 * 1024 * 1024); // 2MB

			global.fetch = async () =>
				({
					ok: true,
					bytes: async () => largeBuffer,
				}) as any;

			await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

			// Create a message with a large attachment (>= 1MB)
			const messageWithAttachment: MockDiscordMessage = {
				id: "msg-with-large-attachment",
				author: { id: "user-1", username: "testuser", displayName: null, bot: false },
				content: "Message with large file",
				channelId: "ch-1",
				channel: {
					type: ChannelType.DM,
					isDMBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map([
					[
						"att-2",
						{
							id: "att-2",
							name: "largefile.bin",
							size: 2 * 1024 * 1024, // >= 1MB
							url: "https://example.com/largefile.bin",
						},
					],
				]),
			};

			await mockDiscordClient._triggerMessageCreate(messageWithAttachment);

			// Give a small delay for async processing
			await new Promise((resolve) => setTimeout(resolve, 100));

			// Poll for the event and verify attachment is file_ref
			const pollSchema = z.object({
				events: z.array(z.unknown()),
				cursor: z.string(),
				nextPollMs: z.number(),
			});

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
				},
				pollSchema,
			);

			expect(pollResult.events.length).toBeGreaterThan(0);
			const messageEvent = pollResult.events[0] as Record<string, unknown>;
			const eventData = messageEvent.data as Record<string, unknown>;
			const attachments = eventData.attachments as Array<Record<string, unknown>>;

			expect(attachments.length).toBeGreaterThan(0);
			const attachment = attachments[0];
			expect(attachment.type).toBe("file_ref");
			expect(attachment.file_id).toBeDefined();
			expect(attachment.filename).toBe("largefile.bin");
			expect(attachment.size).toBe(2 * 1024 * 1024);
		} finally {
			// Restore original fetch
			global.fetch = originalFetch;
		}
	});

	it("AC1.8: Images whose base64 exceeds the provider cap surface as metadata-only file_ref", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const originalFetch = global.fetch;

		try {
			// PNG signature + payload sized so base64 exceeds PROVIDER_IMAGE_BASE64_MAX_BYTES (5 MB).
			const rawSize = Math.ceil((PROVIDER_IMAGE_BASE64_MAX_BYTES / 4) * 3) + 3;
			const largePng = Buffer.alloc(rawSize);
			largePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

			global.fetch = async () =>
				({
					ok: true,
					bytes: async () => largePng,
				}) as any;

			await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

			const messageWithAttachment: MockDiscordMessage = {
				id: "msg-with-huge-image",
				author: { id: "user-1", username: "testuser", displayName: null, bot: false },
				content: "Message with huge image",
				channelId: "ch-1",
				channel: {
					type: ChannelType.DM,
					isDMBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map([
					[
						"att-huge",
						{
							id: "att-huge",
							name: "huge.png",
							size: rawSize,
							url: "https://example.com/huge.png",
						},
					],
				]),
			};

			await mockDiscordClient._triggerMessageCreate(messageWithAttachment);
			await new Promise((resolve) => setTimeout(resolve, 100));

			const pollSchema = z.object({
				events: z.array(z.unknown()),
				cursor: z.string(),
				nextPollMs: z.number(),
			});
			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
				},
				pollSchema,
			);

			expect(pollResult.events.length).toBeGreaterThan(0);
			const eventData = (pollResult.events[0] as Record<string, unknown>).data as Record<
				string,
				unknown
			>;
			const attachments = eventData.attachments as Array<Record<string, unknown>>;
			expect(attachments).toHaveLength(1);
			const attachment = attachments[0];
			expect(attachment.type).toBe("file_ref");
			expect(attachment.file_id).toBe("att-huge");
			expect(attachment.filename).toBe("huge.png");
			expect(attachment.size).toBe(rawSize);
			expect(attachment.source).toBeUndefined();
			expect(JSON.stringify(eventData).length).toBeLessThan(10_000);
		} finally {
			global.fetch = originalFetch;
		}
	});

	it("#1121: small non-image attachments surface as inline file blocks, never dropped", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const originalFetch = global.fetch;
		const bodies: Record<string, Uint8Array> = {
			"https://example.com/report.pdf": new TextEncoder().encode("%PDF-1.7\n%fake pdf body\n"),
			"https://example.com/data.csv": new TextEncoder().encode("a,b\n1,2\n"),
			"https://example.com/run.log": new TextEncoder().encode("line one\nline two\n"),
		};
		try {
			global.fetch = (async (url: string) =>
				({ ok: true, bytes: async () => bodies[url] }) as unknown as Response) as typeof fetch;

			await openStream(mcpClient, { name: "message.received", arguments: { channel_id: "ch-1" } });

			const att = (id: string, name: string, contentType: string | null) => {
				const url = `https://example.com/${name}`;
				return [id, { id, name, size: bodies[url].byteLength, url, contentType }] as const;
			};
			await mockDiscordClient._triggerMessageCreate({
				id: "msg-with-small-files",
				author: { id: "user-1", username: "testuser", displayName: null, bot: false },
				content: "see attached",
				channelId: "ch-1",
				channel: {
					type: ChannelType.DM,
					isDMBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map([
					att("att-pdf", "report.pdf", "application/pdf"),
					att("att-csv", "data.csv", "text/csv; charset=utf-8"),
					att("att-log", "run.log", null),
				]),
			});
			await new Promise((resolve) => setTimeout(resolve, 100));

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
				},
				z.object({ events: z.array(z.unknown()), cursor: z.string(), nextPollMs: z.number() }),
			);
			expect(pollResult.events).toHaveLength(1);
			const eventData = (pollResult.events[0] as { data: Record<string, unknown> }).data;
			expect(eventData.content).toBe("see attached");
			const b64 = (url: string) => Buffer.from(bodies[url]).toString("base64");
			expect(eventData.attachments).toEqual([
				{
					type: "file",
					filename: "report.pdf",
					size: bodies["https://example.com/report.pdf"].byteLength,
					media_type: "application/pdf",
					source: { type: "base64", data: b64("https://example.com/report.pdf") },
				},
				{
					type: "file",
					filename: "data.csv",
					size: bodies["https://example.com/data.csv"].byteLength,
					media_type: "text/csv; charset=utf-8",
					source: { type: "base64", data: b64("https://example.com/data.csv") },
				},
				{
					type: "file",
					filename: "run.log",
					size: bodies["https://example.com/run.log"].byteLength,
					source: { type: "base64", data: b64("https://example.com/run.log") },
				},
			]);
		} finally {
			global.fetch = originalFetch;
		}
	});

	it("AC2.1: discord_send_message tool is listed and executable", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const result = await mcpClient.request({ method: "tools/list", params: {} });

		expect(result.tools).toBeDefined();
		const toolNames = result.tools.map((t: { name: string }) => t.name);
		expect(toolNames).toContain("discord_send_message");

		// AC2.1: Execute the tool and verify it sends to the correct channel

		const callResult = await mcpClient.request({
			method: "tools/call",
			params: {
				name: "discord_send_message",
				arguments: {
					channel_id: "ch-1",
					content: "Hello from agent",
				},
			},
		});

		expect(callResult.content).toBeDefined();
		expect(callResult.content.length).toBeGreaterThan(0);
		const contentBlock = callResult.content[0] as Record<string, unknown>;
		expect(contentBlock.text).toBe("sent");

		// Verify the mock Discord client recorded the send call
		const sendCalls = mockDiscordClient._getSendCalls();
		expect(sendCalls.length).toBeGreaterThan(0);
		const lastSendCall = sendCalls[sendCalls.length - 1];
		expect(lastSendCall.channelId).toBe("ch-1");
		expect(lastSendCall.content).toBe("Hello from agent");

		// AC2.3: no typing lease is active, so the send does not pulse typing
		// (a pre-send pulse is cleared by the send itself and never seen).
		expect(mockDiscordClient._getSendTypingCalls()).toEqual([]);
	});

	describe("AC2.3: typing indicator lifecycle", () => {
		function dm(id: string, channelId = "ch-1", authorId = "user-1"): MockDiscordMessage {
			return {
				id,
				author: { id: authorId, username: "user", displayName: null, bot: false },
				content: "hi",
				channelId,
				channel: {
					type: ChannelType.DM,
					isDMBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map(),
			};
		}

		const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

		async function activity(mcpClient: Client, channelId: string, state: "working" | "idle") {
			await mcpClient.notification({
				method: "notifications/bound/activity",
				params: { params: { channel_id: channelId }, state },
			});
			await settle();
		}

		async function send(mcpClient: Client, channelId: string) {
			const result = await mcpClient.request({
				method: "tools/call",
				params: {
					name: "discord_send_message",
					arguments: { channel_id: channelId, content: "x" },
				},
			});
			await settle();
			return result;
		}

		it("a subscribed message starts typing in its channel", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: [] });
			server = s;
			client = c;
			await openStream(c, { name: "message.received", arguments: { channel_id: "ch-1" } });

			await mockDiscordClient._triggerMessageCreate(dm("100"));
			await settle();
			expect(mockDiscordClient._getSendTypingCalls()).toEqual(["ch-1"]);
		});

		it("unsubscribed, bot, non-allowlisted, and duplicate messages never type", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: ["user-1"] });
			server = s;
			client = c;
			await openStream(c, { name: "message.received", arguments: { channel_id: "ch-1" } });

			// No stream on ch-other.
			await mockDiscordClient._triggerMessageCreate(dm("200", "ch-other"));
			// Not on the DM allowlist.
			await mockDiscordClient._triggerMessageCreate(dm("201", "ch-1", "stranger"));
			// Bot author.
			const bot = dm("202");
			bot.author.bot = true;
			await mockDiscordClient._triggerMessageCreate(bot);
			await settle();
			expect(mockDiscordClient._getSendTypingCalls()).toEqual([]);

			// Allowed + subscribed types once; a redelivered duplicate does not re-pulse.
			await mockDiscordClient._triggerMessageCreate(dm("203"));
			await mockDiscordClient._triggerMessageCreate(dm("203"));
			await settle();
			expect(mockDiscordClient._getSendTypingCalls()).toEqual(["ch-1"]);
		});

		it("interactions never start typing", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: [] });
			server = s;
			client = c;
			await openStream(c, { name: "interaction.received", arguments: { channel_id: "ch-1" } });
			await mockDiscordClient._triggerInteractionCreate({
				id: "300",
				user: { id: "user-1", username: "user", displayName: null },
				channelId: "ch-1",
				isChatInputCommand: () => true,
				isContextMenuCommand: () => false,
				deferReply: async () => {},
				editReply: async () => ({}),
				commandName: "ask",
				options: { data: [] },
			});
			await settle();
			expect(mockDiscordClient._getSendTypingCalls()).toEqual([]);
		});

		it("activity working/idle start and stop the lease; send re-pulses only while active", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: [] });
			server = s;
			client = c;

			await activity(c, "ch-1", "working");
			expect(mockDiscordClient._getSendTypingCalls()).toEqual(["ch-1"]);

			// Active lease: the send clears the indicator, so it is re-pulsed.
			await send(c, "ch-1");
			expect(mockDiscordClient._getSendTypingCalls()).toEqual(["ch-1", "ch-1"]);

			await activity(c, "ch-1", "idle");
			await send(c, "ch-1");
			expect(mockDiscordClient._getSendTypingCalls()).toEqual(["ch-1", "ch-1"]);
		});

		it("activity without a string channel_id is ignored", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: [] });
			server = s;
			client = c;
			await c.notification({
				method: "notifications/bound/activity",
				params: { params: { user_id: "u" }, state: "working" },
			});
			await settle();
			expect(mockDiscordClient._getSendTypingCalls()).toEqual([]);
		});

		it("a failed post-send pulse still reports the send as sent", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: [] });
			server = s;
			client = c;
			await activity(c, "ch-1", "working");

			const realFetch = mockDiscordClient.channels.fetch;
			mockDiscordClient.channels.fetch = async (channelId: string) => ({
				...(await realFetch(channelId)),
				sendTyping: async () => {
					throw new Error("Missing Permissions");
				},
			});
			const result = await send(c, "ch-1");
			const block = result.content[0] as Record<string, unknown>;
			expect(block.text).toBe("sent");
		});

		it("close() ends every lease", async () => {
			const { server: s, client: c } = await setupMCPConnection({ allowed_users: [] });
			await activity(c, "ch-1", "working");
			await c.close();
			await s.close();
			const count = mockDiscordClient._getSendTypingCalls().length;
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(mockDiscordClient._getSendTypingCalls().length).toBe(count);
		});
	});

	it("AC2.4: discord_respond_interaction tool is listed and can respond to valid interaction", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const result = await mcpClient.request({ method: "tools/list", params: {} });

		expect(result.tools).toBeDefined();
		const toolNames = result.tools.map((t: { name: string }) => t.name);
		expect(toolNames).toContain("discord_respond_interaction");

		// Create a mock interaction and trigger it
		const mockInteraction: MockDiscordInteraction = {
			id: "interaction-1",
			user: { id: "user-1", username: "testuser", displayName: null },
			channelId: "ch-1",
			isChatInputCommand: () => true,
			isContextMenuCommand: () => false,
			deferReply: async () => {},
			editReply: async (options: { content: string }) => {
				mockDiscordClient._getEditReplyCalls().push(options.content);
				return {};
			},
			commandName: "test",
			options: { data: [] },
		};

		// Trigger the interaction event to populate the server's store
		await mockDiscordClient._triggerInteractionCreate(mockInteraction);

		// Give a small delay for async processing
		await new Promise((resolve) => setTimeout(resolve, 100));

		// Poll interaction events to get the callback_id from the emitted event
		const eventsPollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "interaction.received", arguments: { channel_id: "ch-1" } },
			},
			eventsPollSchema,
		);

		expect(pollResult.events.length).toBeGreaterThan(0);
		const interactionEvent = pollResult.events[0] as Record<string, unknown>;
		const eventData = interactionEvent.data as Record<string, unknown>;
		const actualCallbackId = eventData.callback_id as string;
		expect(actualCallbackId).toBeDefined();

		// Now call the tool with the correct callback_id
		const callResult = await mcpClient.request({
			method: "tools/call",
			params: {
				name: "discord_respond_interaction",
				arguments: {
					callback_id: actualCallbackId,
					content: "Response to interaction",
				},
			},
		});

		expect(callResult.content).toBeDefined();
		expect(callResult.content.length).toBeGreaterThan(0);
		const contentBlock = callResult.content[0] as Record<string, unknown>;
		expect(contentBlock.text).toBe("sent");

		// Verify that editReply was called by the tool handler
		expect(mockDiscordClient._getEditReplyCalls().length).toBeGreaterThan(0);
	});

	// Regression: interaction.received eventId must be the Discord-issued
	// interaction.id (snowflake), not a randomUUID generated at emit time.
	// Using randomUUID() defeats deliverBatch's deduplicationSet — if Discord
	// ever redelivers an interaction (Gateway reconnect, dispatcher retry),
	// the duplicate would slip through and re-fan to handlers. Fixed alongside
	// advisory 0b9441e5-c47a (event-task self-wake spin); separate from but
	// noticed during that investigation. Mirrors message.received which has
	// always used msg.id correctly (see emitEvent(msg.id, "message.received").
	it("interaction.received eventId equals the Discord interaction.id (dedup-stable)", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const stableInteractionId = "discord-snowflake-1234567890";
		const mockInteraction: MockDiscordInteraction = {
			id: stableInteractionId,
			user: { id: "user-1", username: "testuser", displayName: null },
			channelId: "ch-1",
			isChatInputCommand: () => true,
			isContextMenuCommand: () => false,
			deferReply: async () => {},
			editReply: async () => ({}),
			commandName: "test",
			options: { data: [] },
		};

		await mockDiscordClient._triggerInteractionCreate(mockInteraction);
		await new Promise((resolve) => setTimeout(resolve, 100));

		const eventsPollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "interaction.received", arguments: { channel_id: "ch-1" } },
			},
			eventsPollSchema,
		);

		expect(pollResult.events.length).toBeGreaterThan(0);
		// The critical assertion: eventId must equal the Discord interaction.id,
		// NOT a randomUUID. Falsifies the prior `emitEvent(randomUUID(), ...)` call.
		const firstEvent = pollResult.events[0] as { eventId: string };
		expect(firstEvent.eventId).toBe(stableInteractionId);
	});

	it("discord_send_message returns an error for content > 2000 chars (no chunking)", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const callResult = await mcpClient.request({
			method: "tools/call",
			params: {
				name: "discord_send_message",
				arguments: {
					channel_id: "ch-1",
					content: "a".repeat(2001),
				},
			},
		});

		expect(callResult.isError).toBe(true);
		const contentBlock = callResult.content[0] as Record<string, unknown>;
		expect(String(contentBlock.text)).toContain("2000");

		// Verify nothing was sent to Discord
		const sendCalls = mockDiscordClient._getSendCalls();
		expect(sendCalls.length).toBe(0);
	});

	it("AC2.5: Expired callback_id returns error", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		// Try to call with an expired callback_id that doesn't exist
		const callResult = await mcpClient.request({
			method: "tools/call",
			params: {
				name: "discord_respond_interaction",
				arguments: {
					callback_id: "expired-or-nonexistent-id",
					content: "Response to expired interaction",
				},
			},
		});

		expect(callResult.content).toBeDefined();
		expect(callResult.content.length).toBeGreaterThan(0);
		const contentBlock = callResult.content[0] as Record<string, unknown>;
		expect(String(contentBlock.text)).toContain("expired");
		expect(callResult.isError).toBe(true);
	});

	it("events/poll returns events in cursor format", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const pollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const result = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			pollSchema,
		);

		expect(result.events).toBeDefined();
		expect(Array.isArray(result.events)).toBe(true);
		expect(result.cursor).toBeDefined();
		expect(typeof result.cursor).toBe("string");
		expect(result.nextPollMs).toBeDefined();
		expect(result.nextPollMs).toBeGreaterThan(0);
	});

	// Regression: cursors must be derived from the Discord-issued snowflake
	// (msg.id), not an in-process counter. Previously the server initialized
	// `let nextCursor = 1` on every createDiscordServer() call, so after a
	// daemon restart the first new event re-emitted cursor "1" — colliding
	// with the persisted handle.cursor in the DB and getting filtered as a
	// stale replay by deliverBatch's `compareCursors > 0`. Tasks bound to the
	// handle stopped waking after their first successful delivery.
	//
	// Fix: cursor === eventId === msg.id (snowflake). Snowflakes are globally
	// monotonic per channel and survive restarts trivially.
	it("emitted cursor equals the message snowflake (no in-process counter)", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };
		const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
		server = discordServer;
		client = mcpClient;

		const snowflake = "1486500000000000001";

		const msg: MockDiscordMessage = {
			id: snowflake,
			author: { id: "user-1", username: "kara", displayName: null, bot: false },
			content: "hello",
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		};

		await mockDiscordClient._triggerMessageCreate(msg);
		await new Promise((resolve) => setTimeout(resolve, 50));

		const pollSchema = z.object({
			events: z.array(
				z.object({
					eventId: z.string(),
					data: z.unknown(),
				}),
			),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const pollResult = await mcpClient.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			pollSchema,
		);

		expect(pollResult.events.length).toBe(1);
		expect(pollResult.events[0].eventId).toBe(snowflake);
		// Poll carries the cursor at the response level, never per event.
		expect("cursor" in pollResult.events[0]).toBe(false);
		expect(pollResult.cursor).toBe(snowflake);
	});

	// Regression: simulates the production failure mode. Two distinct
	// createDiscordServer() lifecycles (i.e. a daemon restart). The second
	// server's first emit must produce a cursor STRICTLY GREATER than the
	// first server's last emit, so that downstream `compareCursors > 0`
	// passes the new event through instead of filtering it as a stale
	// replay against the persisted watermark.
	it("cursors are monotonic across server recreations (restart-collision regression)", async () => {
		const config: PlatformConnectorConfig = { allowed_users: [] };

		// First lifecycle: emit a message, capture its cursor.
		const first = await setupMCPConnection(config);

		const firstSnowflake = "1486500000000000001";
		const firstMsg: MockDiscordMessage = {
			id: firstSnowflake,
			author: { id: "user-1", username: "kara", displayName: null, bot: false },
			content: "first",
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		};
		await mockDiscordClient._triggerMessageCreate(firstMsg);
		await new Promise((resolve) => setTimeout(resolve, 50));

		const pollSchema = z.object({
			events: z.array(z.object({ eventId: z.string() })),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		const firstPoll = await first.client.request(
			{
				method: "events/poll",
				params: { cursor: "0", name: "message.received", arguments: { channel_id: "ch-1" } },
			},
			pollSchema,
		);
		expect(firstPoll.cursor).toBe(firstSnowflake);

		// Tear down first lifecycle (mirrors a daemon restart: discord MCP
		// server is re-created, in-memory state including any cursor counter
		// is gone).
		await first.client.close();
		await first.server.close();

		// Reset mock client handlers so the new server is the only one
		// receiving messageCreate. Without this, the prior server's listener
		// would still be registered and double-emit.
		mockDiscordClient = createMockDiscordClient() as unknown as ReturnType<
			typeof createMockDiscordClient
		>;

		// Second lifecycle: simulate a later message (later snowflake).
		const second = await setupMCPConnection(config);
		server = second.server;
		client = second.client;

		const secondSnowflake = "1486500000000000999";
		const secondMsg: MockDiscordMessage = {
			id: secondSnowflake,
			author: { id: "user-1", username: "kara", displayName: null, bot: false },
			content: "second",
			channelId: "ch-1",
			channel: {
				type: ChannelType.DM,
				isDMBased: () => true,
				sendTyping: async () => {},
				send: async () => ({}),
			},
			attachments: new Map(),
		};
		await mockDiscordClient._triggerMessageCreate(secondMsg);
		await new Promise((resolve) => setTimeout(resolve, 50));

		// Poll WITH the prior cursor (mirrors registry resuming from
		// handle.cursor after restart). Pre-fix this would have returned []
		// because the new server's nextCursor would have reset to 1 and
		// emitted cursor "1", which is not > "1486500000000000001".
		const secondPoll = await second.client.request(
			{
				method: "events/poll",
				params: {
					name: "message.received",
					arguments: { channel_id: "ch-1" },
					cursor: firstSnowflake,
				},
			},
			pollSchema,
		);

		expect(secondPoll.events.length).toBe(1);
		expect(secondPoll.events[0].eventId).toBe(secondSnowflake);
		expect(secondPoll.cursor).toBe(secondSnowflake);

		// And the new cursor compares strictly greater than the first when
		// treated as BigInt (i.e. matches what mcp-registry's compareCursors
		// will do downstream).
		expect(BigInt(secondPoll.cursor) > BigInt(firstPoll.cursor)).toBe(true);
	});

	it("createDiscordServer exported from @bound/platforms", async () => {
		const { createDiscordServer: exported } = await import("../index.js");
		expect(exported).toBeDefined();
		expect(typeof exported).toBe("function");
	});

	describe("guild channel support", () => {
		const pollSchema = z.object({
			events: z.array(z.unknown()),
			cursor: z.string(),
			nextPollMs: z.number(),
		});

		async function subscribe(mcpClient: Client, channelId: string): Promise<void> {
			await openStream(mcpClient, {
				name: "message.received",
				arguments: { channel_id: channelId },
			});
		}

		function guildMessage(overrides: Partial<MockDiscordMessage> = {}): MockDiscordMessage {
			return {
				id: `snowflake-${Math.floor(Number(overrides.id ?? "1"))}`,
				author: { id: "member-1", username: "member", displayName: null, bot: false },
				content: "hello guild",
				channelId: "guild-ch-1",
				guildId: "guild-1",
				channel: {
					type: ChannelType.GuildText,
					name: "general",
					isDMBased: () => false,
					isTextBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map(),
				...overrides,
			};
		}

		it("emits message.received for a guild text channel with guild_id and channel_name", async () => {
			// allowed_users is non-empty to prove the DM allowlist does NOT gate
			// guild-channel authors: this author is not in allowed_users.
			const config: PlatformConnectorConfig = { allowed_users: ["someone-else"] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			await subscribe(mcpClient, "guild-ch-1");
			await mockDiscordClient._triggerMessageCreate(guildMessage({ id: "1" }));
			await new Promise((resolve) => setTimeout(resolve, 100));

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: {
						cursor: "0",
						name: "message.received",
						arguments: { channel_id: "guild-ch-1" },
					},
				},
				pollSchema,
			);

			expect(pollResult.events.length).toBe(1);
			const data = (pollResult.events[0] as Record<string, unknown>).data as Record<
				string,
				unknown
			>;
			expect(data.channel_id).toBe("guild-ch-1");
			expect(data.guild_id).toBe("guild-1");
			expect(data.channel_name).toBe("general");
			expect(data.content).toBe("hello guild");
		});

		it("DM allowlist still gates DMs (regression: guild change must not open DMs)", async () => {
			const config: PlatformConnectorConfig = { allowed_users: ["user-1"] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			await subscribe(mcpClient, "dm-ch");
			const dmFromDisallowed: MockDiscordMessage = {
				id: "dm-1",
				author: { id: "user-2", username: "other", displayName: null, bot: false },
				content: "sneaky DM",
				channelId: "dm-ch",
				guildId: null,
				channel: {
					type: ChannelType.DM,
					isDMBased: () => true,
					isTextBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map(),
			};
			await mockDiscordClient._triggerMessageCreate(dmFromDisallowed);
			await new Promise((resolve) => setTimeout(resolve, 100));

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "dm-ch" } },
				},
				pollSchema,
			);
			expect(pollResult.events.length).toBe(0);
		});

		it("discord_send_message sends to a guild text channel", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			mockDiscordClient._setChannelOverride("guild-ch-1", {
				isDMBased: false,
				isTextBased: true,
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: {
					name: "discord_send_message",
					arguments: { channel_id: "guild-ch-1", content: "to the guild" },
				},
			});

			expect(callResult.isError).toBeFalsy();
			expect((callResult.content[0] as { text: string }).text).toBe("sent");
			const sendCalls = mockDiscordClient._getSendCalls();
			expect(sendCalls[sendCalls.length - 1]).toEqual({
				channelId: "guild-ch-1",
				content: "to the guild",
			});
		});

		it("discord_send_message rejects a non-text channel", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			mockDiscordClient._setChannelOverride("voice-ch", {
				isDMBased: false,
				isTextBased: false,
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: {
					name: "discord_send_message",
					arguments: { channel_id: "voice-ch", content: "nope" },
				},
			});

			expect(callResult.isError).toBe(true);
			expect(String((callResult.content[0] as { text: string }).text)).toContain(
				"not a text channel",
			);
		});

		it("discord_list_channels enumerates visible guild text channels", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			mockDiscordClient._addGuild({
				id: "guild-1",
				name: "My Server",
				channels: [
					{ id: "text-1", name: "general", isTextBased: true },
					{ id: "text-2", name: "random", isTextBased: true },
					{ id: "voice-1", name: "Voice", isTextBased: false },
				],
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const parsed = JSON.parse((callResult.content[0] as { text: string }).text) as Array<
				Record<string, unknown>
			>;
			// Only the two text channels — voice is excluded.
			expect(parsed).toEqual([
				{
					guild_id: "guild-1",
					guild_name: "My Server",
					channel_id: "text-1",
					channel_name: "general",
				},
				{
					guild_id: "guild-1",
					guild_name: "My Server",
					channel_id: "text-2",
					channel_name: "random",
				},
			]);
		});

		it("discord_list_channels omits guild text channels the bot cannot view", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			mockDiscordClient._addGuild({
				id: "guild-1",
				name: "My Server",
				channels: [
					{ id: "text-1", name: "general", isTextBased: true, canView: true },
					// The bot is a member of the guild (so it's in the channel cache)
					// but lacks View Channel on this one — must be filtered out.
					{ id: "text-2", name: "secret", isTextBased: true, canView: false },
				],
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const parsed = JSON.parse((callResult.content[0] as { text: string }).text) as Array<
				Record<string, unknown>
			>;
			const ids = parsed.map((e) => e.channel_id);
			expect(ids).toContain("text-1");
			expect(ids).not.toContain("text-2");
		});

		it("events/stream rejects a subscription to a guild channel the bot cannot view", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			mockDiscordClient._setChannelOverride("hidden-ch", {
				isDMBased: false,
				isTextBased: true,
				guild: true,
				canView: false,
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			await expect(
				mcpClient.request(
					{
						method: "events/stream",
						params: { name: "message.received", arguments: { channel_id: "hidden-ch" } },
					},
					z.object({ subscriptionId: z.string() }),
				),
			).rejects.toThrow(/view channel|cannot subscribe|permission/i);
		});

		it("events/stream allows a subscription to a guild channel the bot can view", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			mockDiscordClient._setChannelOverride("visible-ch", {
				isDMBased: false,
				isTextBased: true,
				guild: true,
				canView: true,
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const result = await openStream(mcpClient, {
				name: "message.received",
				arguments: { channel_id: "visible-ch" },
			});
			expect(result.active.heartbeatMs).toBe(30_000);
			result.close();
		});

		it("events/stream allows a DM subscription without a channel-permission check", async () => {
			// DM channels have no permissionsFor/guild; the gate must exempt them
			// (DMs are gated by the allowed_users allowlist, not channel perms).
			const config: PlatformConnectorConfig = { allowed_users: ["user-1"] };
			mockDiscordClient._setChannelOverride("dm-ch", {
				isDMBased: true,
				isTextBased: true,
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const result = await openStream(mcpClient, {
				name: "message.received",
				arguments: { channel_id: "dm-ch" },
			});
			expect(result.active.heartbeatMs).toBe(30_000);
			result.close();
		});

		it("drops a guild message from a non-text channel (receive-side gate)", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			await subscribe(mcpClient, "stage-ch");
			// A guild channel that is not text-based (e.g. a stage/voice channel):
			// isTextBased() === false must drop it before it becomes an event,
			// mirroring the send-side non-text rejection.
			const nonTextGuildMsg = guildMessage({
				id: "2",
				channelId: "stage-ch",
				channel: {
					type: ChannelType.GuildStageVoice,
					name: "Stage",
					isDMBased: () => false,
					isTextBased: () => false,
					sendTyping: async () => {},
					send: async () => ({}),
				},
			});
			await mockDiscordClient._triggerMessageCreate(nonTextGuildMsg);
			await new Promise((resolve) => setTimeout(resolve, 100));

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "stage-ch" } },
				},
				pollSchema,
			);
			expect(pollResult.events.length).toBe(0);
		});

		it("DM message emits guild_id null and undefined channel_name", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			await subscribe(mcpClient, "dm-ch");
			const dm: MockDiscordMessage = {
				id: "dm-shape-1",
				author: { id: "user-9", username: "friend", displayName: null, bot: false },
				content: "hi in a DM",
				channelId: "dm-ch",
				guildId: null,
				channel: {
					type: ChannelType.DM,
					// DM channels have no `name` — proves the optional read does not throw.
					isDMBased: () => true,
					isTextBased: () => true,
					sendTyping: async () => {},
					send: async () => ({}),
				},
				attachments: new Map(),
			};
			await mockDiscordClient._triggerMessageCreate(dm);
			await new Promise((resolve) => setTimeout(resolve, 100));

			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: { cursor: "0", name: "message.received", arguments: { channel_id: "dm-ch" } },
				},
				pollSchema,
			);
			expect(pollResult.events.length).toBe(1);
			const data = (pollResult.events[0] as Record<string, unknown>).data as Record<
				string,
				unknown
			>;
			expect(data.guild_id).toBeNull();
			expect(data.channel_name).toBeUndefined();
		});

		it("discord_list_channels returns DM and guild entries in one flat array", async () => {
			// Both enumeration sources active at once: the flat array must carry
			// DM {user_id, channel_id} entries AND guild entries, discriminable by
			// user_id vs guild_id.
			const config: PlatformConnectorConfig = { allowed_users: ["user-a"] };
			mockDiscordClient._setDMOverride("user-a", { id: "dm-a" });
			mockDiscordClient._addGuild({
				id: "guild-1",
				name: "My Server",
				channels: [{ id: "text-1", name: "general", isTextBased: true }],
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const parsed = JSON.parse((callResult.content[0] as { text: string }).text) as Array<
				Record<string, unknown>
			>;
			// DM entries come first (enumerated before guilds), guild entries after.
			expect(parsed).toEqual([
				{ user_id: "user-a", channel_id: "dm-a" },
				{
					guild_id: "guild-1",
					guild_name: "My Server",
					channel_id: "text-1",
					channel_name: "general",
				},
			]);
		});
	});

	describe("discord_list_channels", () => {
		it("returns [] when allowed_users is empty (no enumeration source)", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const text = (callResult.content[0] as { text: string }).text;
			expect(JSON.parse(text)).toEqual([]);
			// No createDM calls when allowlist empty
			expect(mockDiscordClient._getCreateDMCalls()).toEqual([]);
		});

		it("maps allowed_users → {user_id, channel_id} via client.users.createDM", async () => {
			const config: PlatformConnectorConfig = {
				allowed_users: ["user-a", "user-b"],
			};
			mockDiscordClient._setDMOverride("user-a", { id: "dm-a-real" });
			mockDiscordClient._setDMOverride("user-b", { id: "dm-b-real" });

			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const text = (callResult.content[0] as { text: string }).text;
			expect(JSON.parse(text)).toEqual([
				{ user_id: "user-a", channel_id: "dm-a-real" },
				{ user_id: "user-b", channel_id: "dm-b-real" },
			]);
			expect(mockDiscordClient._getCreateDMCalls()).toEqual(["user-a", "user-b"]);
		});

		it("surfaces per-user errors alongside successful entries", async () => {
			const config: PlatformConnectorConfig = {
				allowed_users: ["user-ok", "user-bad", "user-also-ok"],
			};
			mockDiscordClient._setDMOverride("user-ok", { id: "dm-ok" });
			mockDiscordClient._setDMOverride("user-bad", {
				error: new Error("Discord API: cannot send messages to this user"),
			});
			mockDiscordClient._setDMOverride("user-also-ok", { id: "dm-also-ok" });

			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const text = (callResult.content[0] as { text: string }).text;
			// Mixed shape: failed entry appears inline as {user_id, error}, in
			// the same position as the input allowed_users order. Without this
			// surfacing, a config with all-failing DMs returns [] indistinguishable
			// from an empty allowlist (the bug that motivated this fix).
			expect(JSON.parse(text)).toEqual([
				{ user_id: "user-ok", channel_id: "dm-ok" },
				{
					user_id: "user-bad",
					error: "Discord API: cannot send messages to this user",
				},
				{ user_id: "user-also-ok", channel_id: "dm-also-ok" },
			]);
		});

		it("returns all-error entries (distinct from empty-allowlist []) when every createDM rejects", async () => {
			// This is the actual case-distinction the fix addresses: prior
			// behavior returned [] here, indistinguishable from allowed_users:[].
			// Now the caller can see *why* the list is empty-of-channels.
			const config: PlatformConnectorConfig = {
				allowed_users: ["user-1", "user-2", "user-3"],
			};
			mockDiscordClient._setDMOverride("user-1", {
				error: new Error("Cannot send messages to this user"),
			});
			mockDiscordClient._setDMOverride("user-2", {
				error: new Error("Unknown User"),
			});
			mockDiscordClient._setDMOverride("user-3", {
				error: new Error("Missing Access"),
			});

			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config);
			server = discordServer;
			client = mcpClient;

			const callResult = await mcpClient.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});

			expect(callResult.isError).toBeFalsy();
			const text = (callResult.content[0] as { text: string }).text;
			const parsed = JSON.parse(text) as Array<Record<string, unknown>>;

			// Result is non-empty (case distinction from empty-allowlist []).
			expect(parsed).toHaveLength(3);

			// Every entry has {user_id, error}, no channel_id.
			for (const entry of parsed) {
				expect(typeof entry.user_id).toBe("string");
				expect(typeof entry.error).toBe("string");
				expect(entry).not.toHaveProperty("channel_id");
			}

			expect(parsed).toEqual([
				{ user_id: "user-1", error: "Cannot send messages to this user" },
				{ user_id: "user-2", error: "Unknown User" },
				{ user_id: "user-3", error: "Missing Access" },
			]);
		});

		it("survives a process restart — derives channels from config, not in-memory state", async () => {
			// First "process": one createDM call, server then closed.
			const config: PlatformConnectorConfig = { allowed_users: ["user-x"] };
			mockDiscordClient._setDMOverride("user-x", { id: "dm-x" });

			const setup1 = await setupMCPConnection(config);
			const res1 = await setup1.client.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});
			expect(JSON.parse((res1.content[0] as { text: string }).text)).toEqual([
				{ user_id: "user-x", channel_id: "dm-x" },
			]);
			await setup1.client.close();
			await setup1.server.close();

			// Simulate restart: brand-new server instance, brand-new mock client (empty seen state).
			mockDiscordClient = createMockDiscordClient() as unknown as ReturnType<
				typeof createMockDiscordClient
			>;
			mockDiscordClient._setDMOverride("user-x", { id: "dm-x" });

			const setup2 = await setupMCPConnection(config);
			server = setup2.server;
			client = setup2.client;

			const res2 = await setup2.client.request({
				method: "tools/call",
				params: { name: "discord_list_channels", arguments: {} },
			});
			expect(JSON.parse((res2.content[0] as { text: string }).text)).toEqual([
				{ user_id: "user-x", channel_id: "dm-x" },
			]);
		});
	});

	describe("platform command registration and routing", () => {
		function makeSpec(overrides: Partial<PlatformCommandSpec> = {}): PlatformCommandSpec & {
			calls: PlatformCommandInvocation[];
		} {
			const calls: PlatformCommandInvocation[] = [];
			return {
				name: "model",
				description: "Show or set the model for this channel's thread",
				options: [
					{
						name: "model",
						description: "Model ID or tier (omit to show current)",
						required: false,
					},
				],
				restricted: true,
				handler: async (inv: PlatformCommandInvocation) => {
					calls.push(inv);
					return `Model hint set to: ${inv.options.model}`;
				},
				calls,
				...overrides,
			};
		}

		it("registers provided command specs as Discord application commands", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const spec = makeSpec();
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [spec]);
			server = discordServer;
			client = mcpClient;
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(mockDiscordClient._getCommandSetCalls().length).toBe(0);
			const created = mockDiscordClient._getCommandCreateCalls() as Array<{
				name: string;
				description: string;
			}>;
			expect(created.length).toBe(1);
			expect(created[0].name).toBe("model");
			expect(created[0].description).toContain("model");
		});

		it("#505: preserves out-of-band global commands (including context-menu) when registering", async () => {
			const existing = mockDiscordClient._getExistingCommands();
			existing.push(
				{ id: "oob-ctx", name: "File for Later", type: 3 },
				{ id: "oob-slash", name: "ping", type: 1 },
			);
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [
				makeSpec(),
			]);
			server = discordServer;
			client = mcpClient;
			await new Promise((resolve) => setTimeout(resolve, 10));

			// No bulk overwrite, no edits of unmanaged commands — only /model created.
			expect(mockDiscordClient._getCommandSetCalls().length).toBe(0);
			expect(mockDiscordClient._getCommandEditCalls().length).toBe(0);
			expect(mockDiscordClient._getCommandCreateCalls().map((c) => c.name)).toEqual(["model"]);
			const names = mockDiscordClient._getExistingCommands().map((c) => c.name);
			expect(names).toContain("File for Later");
			expect(names).toContain("ping");
			expect(names).toContain("model");
		});

		it("#505: edits an existing managed slash command in place instead of duplicating it", async () => {
			const existing = mockDiscordClient._getExistingCommands();
			existing.push(
				{ id: "old-model", name: "model", type: 1 },
				// A message context-menu command sharing the managed name is NOT a
				// slash command and must not be edited.
				{ id: "ctx-model", name: "model", type: 3 },
				{ id: "oob-ctx", name: "File for Later", type: 3 },
			);
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [
				makeSpec(),
			]);
			server = discordServer;
			client = mcpClient;
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(mockDiscordClient._getCommandSetCalls().length).toBe(0);
			expect(mockDiscordClient._getCommandCreateCalls().length).toBe(0);
			const edits = mockDiscordClient._getCommandEditCalls();
			expect(edits.length).toBe(1);
			expect(edits[0].id).toBe("old-model");
			expect(edits[0].data.name).toBe("model");
		});

		it("routes a matching slash command to the handler deterministically (no event emitted)", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const spec = makeSpec();
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [spec]);
			server = discordServer;
			client = mcpClient;

			const editReplies: string[] = [];
			const mockInteraction: MockDiscordInteraction = {
				id: "cmd-int-1",
				user: { id: "user-1", username: "kara", displayName: null },
				channelId: "ch-cmd-1",
				isChatInputCommand: () => true,
				isContextMenuCommand: () => false,
				deferReply: async () => {},
				editReply: async (options: { content: string }) => {
					editReplies.push(options.content);
					return {};
				},
				commandName: "model",
				options: { data: [{ name: "model", value: "opus" }] },
			};

			await mockDiscordClient._triggerInteractionCreate(mockInteraction);
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Handler saw the invocation with parsed options
			expect(spec.calls.length).toBe(1);
			expect(spec.calls[0].options.model).toBe("opus");
			expect(spec.calls[0].channel_id).toBe("ch-cmd-1");
			// Reply carries the handler's return
			expect(editReplies).toEqual(["Model hint set to: opus"]);

			// Deterministic path: NO interaction.received event was emitted —
			// the command must work even when no model can run an agent loop.
			const eventsPollSchema = z.object({
				events: z.array(z.unknown()),
				cursor: z.string(),
				nextPollMs: z.number(),
			});
			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: {
						cursor: "0",
						name: "interaction.received",
						arguments: { channel_id: "ch-cmd-1" },
					},
				},
				eventsPollSchema,
			);
			expect(pollResult.events.length).toBe(0);
		});

		it("still emits interaction.received for commands with no registered spec", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const spec = makeSpec();
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [spec]);
			server = discordServer;
			client = mcpClient;

			const mockInteraction: MockDiscordInteraction = {
				id: "cmd-int-2",
				user: { id: "user-1", username: "kara", displayName: null },
				channelId: "ch-cmd-2",
				isChatInputCommand: () => true,
				isContextMenuCommand: () => false,
				deferReply: async () => {},
				editReply: async () => ({}),
				commandName: "unrelated",
				options: { data: [] },
			};

			await mockDiscordClient._triggerInteractionCreate(mockInteraction);
			await new Promise((resolve) => setTimeout(resolve, 50));

			expect(spec.calls.length).toBe(0);
			const eventsPollSchema = z.object({
				events: z.array(z.unknown()),
				cursor: z.string(),
				nextPollMs: z.number(),
			});
			const pollResult = await mcpClient.request(
				{
					method: "events/poll",
					params: {
						cursor: "0",
						name: "interaction.received",
						arguments: { channel_id: "ch-cmd-2" },
					},
				},
				eventsPollSchema,
			);
			expect(pollResult.events.length).toBe(1);
		});

		it("replies with the error when the handler throws", async () => {
			const config: PlatformConnectorConfig = { allowed_users: [] };
			const spec = makeSpec({
				handler: async () => {
					throw new Error("no such model: bogus");
				},
			});
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [spec]);
			server = discordServer;
			client = mcpClient;

			const editReplies: string[] = [];
			const mockInteraction: MockDiscordInteraction = {
				id: "cmd-int-3",
				user: { id: "user-1", username: "kara", displayName: null },
				channelId: "ch-cmd-3",
				isChatInputCommand: () => true,
				isContextMenuCommand: () => false,
				deferReply: async () => {},
				editReply: async (options: { content: string }) => {
					editReplies.push(options.content);
					return {};
				},
				commandName: "model",
				options: { data: [{ name: "model", value: "bogus" }] },
			};

			await mockDiscordClient._triggerInteractionCreate(mockInteraction);
			await new Promise((resolve) => setTimeout(resolve, 50));

			expect(editReplies.length).toBe(1);
			expect(editReplies[0]).toContain("Error");
			expect(editReplies[0]).toContain("no such model: bogus");
		});

		it("rejects a restricted command from a user outside allowed_users", async () => {
			const config: PlatformConnectorConfig = { allowed_users: ["kara-id"] };
			const spec = makeSpec();
			const { server: discordServer, client: mcpClient } = await setupMCPConnection(config, [spec]);
			server = discordServer;
			client = mcpClient;

			const editReplies: string[] = [];
			const mockInteraction: MockDiscordInteraction = {
				id: "cmd-int-4",
				user: { id: "stranger", username: "stranger", displayName: null },
				channelId: "ch-cmd-4",
				isChatInputCommand: () => true,
				isContextMenuCommand: () => false,
				deferReply: async () => {},
				editReply: async (options: { content: string }) => {
					editReplies.push(options.content);
					return {};
				},
				commandName: "model",
				options: { data: [{ name: "model", value: "opus" }] },
			};

			await mockDiscordClient._triggerInteractionCreate(mockInteraction);
			await new Promise((resolve) => setTimeout(resolve, 50));

			expect(spec.calls.length).toBe(0);
			expect(editReplies.length).toBe(1);
			expect(editReplies[0]).toContain("not authorized");
		});
	});
});
