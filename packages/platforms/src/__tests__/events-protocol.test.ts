import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema, insertRow } from "@bound/core";
import type { Logger, PlatformConnectorConfig, TypedEventEmitter } from "@bound/shared";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer, ProtocolError, Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ChannelType } from "discord.js";
import { z } from "zod";
import { createConnectorHandle } from "../connector-handle.js";
import { createConnectorTool } from "../connector-tool.js";
import { createDiscordServer } from "../connectors/discord-server.js";
import {
	DEFAULT_HEARTBEAT_MS,
	EVENTS_EXTENSION_ID,
	EventsErrorCode,
	MAX_HEARTBEAT_MS,
	MIN_HEARTBEAT_MS,
	SUBSCRIPTION_ID_META,
	assertDeliveryOffered,
	grantHeartbeatMs,
	normalizeCursor,
	readSubscriptionId,
} from "../events-protocol.js";
import { PlatformMcpRegistry } from "../mcp-registry.js";
import { isSubscriptionRejected } from "../subscription-errors.js";
import { openStream, waitUntil } from "./events-test-helpers.js";

const silentLogger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
} as unknown as Logger;

function recordingLogger() {
	const warnings: string[] = [];
	const errors: string[] = [];
	const logger = {
		debug: () => {},
		info: () => {},
		warn: (msg: string) => warnings.push(msg),
		error: (msg: string) => errors.push(msg),
	} as unknown as Logger;
	return { logger, warnings, errors };
}

function errorOf(err: unknown): { code?: number; data?: Record<string, unknown> } {
	return err as { code?: number; data?: Record<string, unknown> };
}

describe("events-protocol helpers", () => {
	it("grants the default heartbeat without a suggestion and clamps a suggestion", () => {
		expect(grantHeartbeatMs(undefined)).toBe(DEFAULT_HEARTBEAT_MS);
		expect(grantHeartbeatMs(15_000)).toBe(15_000);
		expect(grantHeartbeatMs(10)).toBe(MIN_HEARTBEAT_MS);
		expect(grantHeartbeatMs(10_000_000)).toBe(MAX_HEARTBEAT_MS);
		expect(grantHeartbeatMs(1500.7)).toBe(1500);
	});

	it("treats an absent cursor as null but keeps an empty string", () => {
		expect(normalizeCursor(undefined)).toBeNull();
		expect(normalizeCursor(null)).toBeNull();
		expect(normalizeCursor("")).toBe("");
		expect(normalizeCursor("42")).toBe("42");
	});

	it("rejects a delivery mode the descriptor does not offer with Unsupported", () => {
		const descriptor = { name: "e", delivery: ["poll" as const], inputSchema: {} };
		expect(() => assertDeliveryOffered(descriptor, "poll")).not.toThrow();
		try {
			assertDeliveryOffered(descriptor, "push");
			throw new Error("expected throw");
		} catch (err) {
			expect(errorOf(err).code).toBe(EventsErrorCode.Unsupported);
			expect(errorOf(err).data).toEqual({ feature: "deliveryMode", value: "push" });
		}
	});

	it("reads the stream id from _meta", () => {
		expect(readSubscriptionId({ _meta: { [SUBSCRIPTION_ID_META]: 7 } })).toBe(7);
		expect(readSubscriptionId({ _meta: { [SUBSCRIPTION_ID_META]: "s" } })).toBe("s");
		expect(readSubscriptionId({ _meta: { [SUBSCRIPTION_ID_META]: {} } })).toBeUndefined();
		expect(readSubscriptionId({})).toBeUndefined();
		expect(readSubscriptionId(undefined)).toBeUndefined();
	});

	it("classifies permanent rejection codes", () => {
		for (const code of [-32602, -32023, -32024, -32026]) {
			expect(isSubscriptionRejected({ code })).toBe(true);
		}
		for (const code of [-32025, -32027, -32603, -32050]) {
			expect(isSubscriptionRejected({ code })).toBe(false);
		}
		expect(isSubscriptionRejected(null)).toBe(false);
		expect(isSubscriptionRejected("x")).toBe(false);
		expect(isSubscriptionRejected({ code: "-32024" })).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Discord connector server: wire behaviour against SEP-3415
// ---------------------------------------------------------------------------

function makeDiscordMock() {
	const handlers = new Map<string, Set<(...args: unknown[]) => unknown>>();
	const hidden = new Set<string>();
	return {
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			if (!handlers.has(event)) handlers.set(event, new Set());
			handlers.get(event)?.add(handler);
		},
		channels: {
			fetch: async (id: string) =>
				hidden.has(id)
					? {
							isDMBased: () => false,
							isTextBased: () => true,
							guild: { members: { me: { id: "bot" } } },
							permissionsFor: () => ({ has: () => false }),
						}
					: { isDMBased: () => true, isTextBased: () => true },
		},
		users: { createDM: async (id: string) => ({ id: `dm-${id}` }) },
		isReady: () => true,
		hide: (id: string) => hidden.add(id),
		message: async (id: string, channelId = "ch-1") => {
			for (const h of handlers.get("messageCreate") ?? []) {
				await h({
					id,
					author: { id: "u1", username: "kara", displayName: null, bot: false },
					content: `m-${id}`,
					channelId,
					guildId: null,
					channel: { type: ChannelType.DM, isTextBased: () => true },
					attachments: new Map(),
				});
			}
		},
	};
}

async function connectDiscord(config: PlatformConnectorConfig = { allowed_users: [] }) {
	const discord = makeDiscordMock();
	const server = createDiscordServer(config, discord as unknown as never, silentLogger);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const handle = serveStdio(() => server, {
		transport: serverTransport,
		legacy: "reject",
		onerror: () => {},
	});
	const client = new Client(
		{ name: "t", version: "1" },
		{
			capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } },
			versionNegotiation: { mode: { pin: "2026-07-28" } },
		},
	);
	await client.connect(clientTransport);
	// Spend request id 0: the SDK's server-side cancel handler ignores a
	// falsy requestId, so a stream opened as id 0 could never be cancelled.
	await client.discover();
	return { server, client, discord, handle };
}

const pollResult = z
	.object({
		events: z.array(z.object({ eventId: z.string() }).passthrough()),
		cursor: z.string().nullable(),
		truncated: z.boolean(),
		hasMore: z.boolean(),
		nextPollMs: z.number(),
	})
	.passthrough();

describe("Discord connector speaks SEP-3415", () => {
	let conn: Awaited<ReturnType<typeof connectDiscord>>;

	beforeEach(async () => {
		conn = await connectDiscord();
	});

	afterEach(async () => {
		await conn.client.close();
		await conn.handle.close();
		await conn.server.close();
	});

	function poll(params: Record<string, unknown>) {
		return conn.client.request(
			{
				method: "events/poll",
				params: { name: "message.received", arguments: { channel_id: "ch-1" }, ...params },
			},
			pollResult,
		);
	}

	it("negotiates 2026-07-28 and advertises the extension in server/discover", () => {
		expect(conn.client.getProtocolEra()).toBe("modern");
		expect(conn.client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
		expect(conn.client.getDiscoverResult()?.capabilities.extensions?.[EVENTS_EXTENSION_ID]).toEqual(
			{},
		);
	});

	it("lists delivery modes and payload schemas", async () => {
		const list = await conn.client.request(
			{ method: "events/list", params: {} },
			z.object({}).passthrough(),
		);
		// The SDK lifts `resultType` off the decoded result, so it is not asserted here.
		const result = list as {
			nextCursor?: string;
			events: Array<{ name: string; delivery: string[]; payloadSchema: { type: string } }>;
		};
		expect(result.nextCursor).toBeUndefined();
		for (const e of result.events) {
			expect(e.delivery).toEqual(["push", "poll"]);
			expect(e.payloadSchema.type).toBe("object");
		}
	});

	it("starts a null or absent cursor from now: no events, a fresh cursor", async () => {
		const empty = await poll({ cursor: null });
		expect(empty.events).toEqual([]);
		expect(empty.cursor).toBe("0");

		await conn.discord.message("100");
		const absent = await poll({});
		expect(absent.events).toEqual([]);
		expect(absent.cursor).toBe("100");
		expect(absent.truncated).toBe(false);
		expect(absent.nextPollMs).toBe(2000);

		// An empty string is a cursor, not null: it replays the buffer.
		const replay = await poll({ cursor: "" });
		expect(replay.events.map((e) => e.eventId)).toEqual(["100"]);
	});

	it("honors maxEvents with hasMore and an intermediate cursor", async () => {
		await conn.discord.message("101");
		await conn.discord.message("102");
		await conn.discord.message("103");
		const first = await poll({ cursor: "0", maxEvents: 2 });
		expect(first.events.map((e) => e.eventId)).toEqual(["101", "102"]);
		expect(first.hasMore).toBe(true);
		expect(first.cursor).toBe("102");
		const second = await poll({ cursor: first.cursor, maxEvents: 2 });
		expect(second.events.map((e) => e.eventId)).toEqual(["103"]);
		expect(second.hasMore).toBe(false);
		expect(second.cursor).toBe("103");
	});

	it("advances the response cursor past non-matching events", async () => {
		await conn.discord.message("200", "other-channel");
		const result = await poll({ cursor: "0" });
		expect(result.events).toEqual([]);
		expect(result.cursor).toBe("200");
	});

	it("sets truncated when the maxAgeMs floor skips events", async () => {
		await conn.discord.message("300");
		await new Promise((r) => setTimeout(r, 10));
		const result = await poll({ cursor: "0", maxAgeMs: 1 });
		expect(result.events).toEqual([]);
		expect(result.truncated).toBe(true);
		// maxAgeMs is ignored for a null cursor.
		const fresh = await poll({ cursor: null, maxAgeMs: 1 });
		expect(fresh.truncated).toBe(false);
	});

	it("sets truncated once the ring buffer has evicted events past the cursor", async () => {
		for (let i = 1; i <= 1001; i++) await conn.discord.message(String(1000 + i));
		const result = await poll({ cursor: "0", maxEvents: 1 });
		expect(result.truncated).toBe(true);
		expect(result.events[0]?.eventId).toBe("1002");
		const inRange = await poll({ cursor: "1500", maxEvents: 1 });
		expect(inRange.truncated).toBe(false);
	});

	it("rejects with NotFound, InvalidParams, and Forbidden codes", async () => {
		const unknown = await conn.client
			.request(
				{ method: "events/poll", params: { name: "nope", cursor: null } },
				z.object({}).passthrough(),
			)
			.catch((e: unknown) => e);
		expect(errorOf(unknown).code).toBe(EventsErrorCode.NotFound);
		expect(errorOf(unknown).data).toEqual({ kind: "event" });

		const invalid = await conn.client
			.request(
				{
					method: "events/poll",
					params: { name: "message.received", arguments: { channel_id: 5 } },
				},
				z.object({}).passthrough(),
			)
			.catch((e: unknown) => e);
		expect(errorOf(invalid).code).toBe(EventsErrorCode.InvalidParams);

		conn.discord.hide("hidden");
		const forbidden = await openStream(conn.client, {
			name: "message.received",
			arguments: { channel_id: "hidden" },
		}).catch((e: unknown) => e);
		expect(errorOf(forbidden).code).toBe(EventsErrorCode.Forbidden);
	});

	it("confirms a stream, tags every message with the request id, and replays from a cursor", async () => {
		await conn.discord.message("400");
		await conn.discord.message("401");
		const stream = await openStream(conn.client, {
			name: "message.received",
			arguments: { channel_id: "ch-1" },
			cursor: "400",
			heartbeatMs: 10,
		});
		expect(stream.active.heartbeatMs).toBe(MIN_HEARTBEAT_MS);
		expect(stream.active.truncated).toBe(false);
		expect(stream.active.cursor).toBe("400");
		await waitUntil(() => stream.notifications.length >= 2);
		const replayed = stream.notifications[1];
		expect(replayed?.method).toBe("notifications/events/event");
		expect(replayed?.params.eventId).toBe("401");
		expect(replayed?.params.cursor).toBe("401");
		expect((replayed?.params._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META]).toBe(
			stream.streamId,
		);

		await conn.discord.message("402");
		await waitUntil(() => stream.notifications.length >= 3);
		expect(stream.notifications[2]?.params.eventId).toBe("402");
		stream.close();
	});

	it("starts a null-cursor stream at the latest position", async () => {
		await conn.discord.message("450");
		const stream = await openStream(conn.client, {
			name: "message.received",
			arguments: { channel_id: "ch-1" },
		});
		expect(stream.active.cursor).toBe("450");
		expect(stream.active.heartbeatMs).toBe(DEFAULT_HEARTBEAT_MS);
		stream.close();
	});

	it("sends heartbeats carrying the checked-up-to position, and stops after cancel", async () => {
		const stream = await openStream(conn.client, {
			name: "message.received",
			arguments: { channel_id: "ch-1" },
			heartbeatMs: MIN_HEARTBEAT_MS,
		});
		await conn.discord.message("500", "elsewhere");
		await waitUntil(
			() => stream.notifications.some((n) => n.method === "notifications/events/heartbeat"),
			3000,
		);
		const beat = stream.notifications.find((n) => n.method === "notifications/events/heartbeat");
		expect(beat?.params.cursor).toBe("500");
		stream.close();
		await new Promise((r) => setTimeout(r, 20));
		const count = stream.notifications.length;
		await conn.discord.message("501");
		await new Promise((r) => setTimeout(r, MIN_HEARTBEAT_MS + 100));
		expect(stream.notifications.length).toBe(count);
	});

	it("gives two subscriptions on one channel distinct stream ids", async () => {
		const a = await openStream(conn.client, {
			name: "message.received",
			arguments: { channel_id: "ch-1" },
		});
		const b = await openStream(conn.client, {
			name: "message.received",
			arguments: { channel_id: "ch-1" },
		});
		expect(a.streamId).not.toBe(b.streamId);
		await conn.discord.message("600");
		await waitUntil(() => a.notifications.length >= 2 && b.notifications.length >= 2);
		a.close();
		b.close();
	});
});

// ---------------------------------------------------------------------------
// Registry: stream lifecycle against a scriptable Events server
// ---------------------------------------------------------------------------

interface ScriptedStream {
	id: string | number;
	params: Record<string, unknown>;
	notify: (method: string, params: Record<string, unknown>) => Promise<void>;
	end: () => void;
	aborted: boolean;
}

describe("PlatformMcpRegistry stream lifecycle", () => {
	let db: Database;
	let siteId: string;
	let registry: PlatformMcpRegistry;
	let server: Server;
	let streams: ScriptedStream[];
	let streamBehaviour: "confirm" | "reject-transient" | "silent";
	let listEvents: Array<Record<string, unknown>>;
	let envelopes: Array<Record<string, unknown> | undefined>;
	let log: ReturnType<typeof recordingLogger>;

	beforeEach(async () => {
		db = new Database(":memory:");
		applySchema(db);
		siteId = `site-${randomBytes(4).toString("hex")}`;
		log = recordingLogger();
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: { on: () => {}, emit: () => {}, off: () => {} } as unknown as TypedEventEmitter,
			logger: log.logger,
		});
		streams = [];
		envelopes = [];
		streamBehaviour = "confirm";
		listEvents = [{ name: "test.event", delivery: ["push", "poll"] }];
		server = new Server(
			{ name: "scripted", version: "1" },
			{ capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } },
		);
		server.setRequestHandler("events/list", { params: z.object({}).passthrough() }, async () => ({
			resultType: "complete",
			events: listEvents,
		}));
		server.setRequestHandler(
			"events/stream",
			{ params: z.object({}).passthrough() },
			async (params, ctx) => {
				envelopes.push(ctx.mcpReq.envelope as Record<string, unknown> | undefined);
				if (streamBehaviour === "reject-transient") {
					throw new ProtocolError(-32603, "upstream down");
				}
				const id = ctx.mcpReq.id;
				let end: () => void = () => {};
				const done = new Promise<void>((resolve) => {
					end = resolve;
				});
				const stream: ScriptedStream = {
					id,
					params: params as Record<string, unknown>,
					notify: (method, p) =>
						ctx.mcpReq.notify({
							method,
							params: { ...p, _meta: { [SUBSCRIPTION_ID_META]: id } },
						}),
					end,
					aborted: false,
				};
				streams.push(stream);
				ctx.mcpReq.signal.addEventListener("abort", () => {
					stream.aborted = true;
					end();
				});
				if (streamBehaviour === "confirm") {
					await stream.notify("notifications/events/active", {
						cursor: (params as { cursor?: string | null }).cursor ?? "0",
						truncated: false,
						heartbeatMs: 1000,
					});
				}
				await done;
				return { resultType: "complete", _meta: { [SUBSCRIPTION_ID_META]: id } };
			},
		);
		await registry.registerServer("scripted", server);
	});

	afterEach(async () => {
		await registry.shutdown();
	});

	function makeHandle(deliveryMode: "push" | "poll" = "push", cursor: string | null = null) {
		const now = new Date().toISOString();
		const threadId = `th-${randomBytes(4).toString("hex")}`;
		const taskId = `tk-${randomBytes(4).toString("hex")}`;
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: "u",
				interface: "test",
				host_origin: siteId,
				summary: null,
				last_message_at: now,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
		insertRow(
			db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "pending",
				trigger_spec: `connector:event:${taskId}`,
				thread_id: threadId,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
		const id = createConnectorHandle(db, siteId, {
			serverName: "scripted",
			eventName: "test.event",
			eventArgs: {},
			deliveryMode,
			taskId,
			cursor,
		});
		return db.query("SELECT * FROM connector_handles WHERE id = ?").get(id) as {
			id: string;
			cursor: string | null;
		};
	}

	function storedCursor(id: string): string | null {
		return (
			db.query("SELECT cursor FROM connector_handles WHERE id = ?").get(id) as {
				cursor: string | null;
			}
		).cursor;
	}

	function cursorWrites(id: string): number {
		return (
			db
				.query(
					"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'connector_handles' AND row_id = ?",
				)
				.get(id) as { n: number }
		).n;
	}

	const sub = (id: string) => (registry as any).activeSubscriptions.get(id);

	it("opens the stream with name, arguments, and the stored cursor", async () => {
		const handle = makeHandle("push", "77");
		await registry.activateSubscription(handle as never);
		expect(streams[0]?.params).toMatchObject({ name: "test.event", arguments: {}, cursor: "77" });
	});

	it("negotiates 2026-07-28 and sends the Events client capability on every events/* request", async () => {
		const client = registry.getClient("scripted");
		expect(client?.getNegotiatedProtocolVersion()).toBe("2026-07-28");
		await registry.activateSubscription(makeHandle() as never);
		expect(envelopes).toHaveLength(1);
		expect(envelopes[0]).toMatchObject({
			"io.modelcontextprotocol/protocolVersion": "2026-07-28",
			"io.modelcontextprotocol/clientInfo": { name: "bound-platform-scripted" },
			"io.modelcontextprotocol/clientCapabilities": {
				extensions: { [EVENTS_EXTENSION_ID]: {} },
			},
		});
	});

	it("persists heartbeat cursors only when they change, and never past unflushed events", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		const stream = streams[0] as ScriptedStream;
		await waitUntil(() => storedCursor(handle.id) === "0");
		const afterActive = cursorWrites(handle.id);

		await stream.notify("notifications/events/heartbeat", { cursor: "0" });
		await stream.notify("notifications/events/heartbeat", { cursor: "10" });
		await waitUntil(() => storedCursor(handle.id) === "10");
		await stream.notify("notifications/events/heartbeat", { cursor: "10" });
		await stream.notify("notifications/events/heartbeat", { cursor: null });
		await new Promise((r) => setTimeout(r, 20));
		expect(cursorWrites(handle.id)).toBe(afterActive + 1);

		// An event is buffered (2 s flush); a heartbeat past it must not persist.
		await stream.notify("notifications/events/event", {
			eventId: "e11",
			name: "test.event",
			timestamp: new Date().toISOString(),
			data: {},
			cursor: "11",
		});
		await stream.notify("notifications/events/heartbeat", { cursor: "12" });
		await new Promise((r) => setTimeout(r, 20));
		expect(sub(handle.id).buffer.length).toBe(1);
		expect(storedCursor(handle.id)).toBe("10");
	});

	it("ignores notifications for unknown streams and logs stream errors", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		const stream = streams[0] as ScriptedStream;
		await server.notification({
			method: "notifications/events/event",
			params: {
				eventId: "x",
				name: "test.event",
				timestamp: "t",
				data: {},
				_meta: { [SUBSCRIPTION_ID_META]: "nope" },
			},
		});
		await stream.notify("notifications/events/error", {
			error: { code: -32603, message: "UpstreamError" },
		});
		await waitUntil(() => log.warnings.some((w) => w.includes("Stream error")));
		expect(sub(handle.id).buffer.length).toBe(0);
		expect(sub(handle.id).stream).not.toBeNull();
	});

	it("stops the subscription but keeps the handle on a Forbidden termination", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		await (streams[0] as ScriptedStream).notify("notifications/events/terminated", {
			error: { code: EventsErrorCode.Forbidden, message: "Forbidden" },
		});
		await waitUntil(() => sub(handle.id) === undefined);
		expect(db.query("SELECT deleted FROM connector_handles WHERE id = ?").get(handle.id)).toEqual({
			deleted: 0,
		});
		await waitUntil(() => (streams[0] as ScriptedStream).aborted);
	});

	it("rediscovers and resubscribes once after a NotFound termination", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		await (streams[0] as ScriptedStream).notify("notifications/events/terminated", {
			error: { code: EventsErrorCode.NotFound, message: "NotFound" },
		});
		await waitUntil(() => streams.length === 2);
		expect(sub(handle.id)?.rediscovered).toBe(true);

		// A second NotFound after the event type disappears stops it for good.
		listEvents = [];
		await (streams[1] as ScriptedStream).notify("notifications/events/terminated", {
			error: { code: EventsErrorCode.NotFound, message: "NotFound" },
		});
		await waitUntil(() => sub(handle.id) === undefined);
	});

	it("stops when rediscovery finds the event no longer offers push", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		listEvents = [{ name: "test.event", delivery: ["poll"] }];
		await (streams[0] as ScriptedStream).notify("notifications/events/terminated", {
			error: { code: EventsErrorCode.Unsupported, message: "Unsupported" },
		});
		await waitUntil(() => sub(handle.id) === undefined);
		expect(log.warnings.some((w) => w.includes("no longer offers push"))).toBe(true);
	});

	it("schedules a reconnect when the server closes a confirmed stream", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		(streams[0] as ScriptedStream).end();
		await waitUntil(() => sub(handle.id)?.reconnectTimer !== null);
		expect(sub(handle.id).stream).toBeNull();
		expect(log.warnings.some((w) => w.includes("ended"))).toBe(true);
	});

	it("logs and retries a transient rejection without throwing", async () => {
		streamBehaviour = "reject-transient";
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		expect(sub(handle.id)).toBeDefined();
		expect(sub(handle.id).reconnectTimer).not.toBeNull();
		expect(log.errors.some((e) => e.includes("Failed to subscribe"))).toBe(true);
	});

	it("cancels the stream request on stop", async () => {
		const handle = makeHandle();
		await registry.activateSubscription(handle as never);
		registry.stopSubscription(handle.id);
		await waitUntil(() => (streams[0] as ScriptedStream).aborted);
	});

	it("skips activation when the server does not advertise the extension", async () => {
		const bare = new Server({ name: "bare", version: "1" });
		await registry.registerServer("bare", bare);
		const handle = makeHandle();
		db.run("UPDATE connector_handles SET server_name = 'bare' WHERE id = ?", [handle.id]);
		const row = db.query("SELECT * FROM connector_handles WHERE id = ?").get(handle.id);
		await registry.activateSubscription(row as never);
		expect(sub(handle.id)).toBeUndefined();
		expect(log.warnings.some((w) => w.includes(EVENTS_EXTENSION_ID))).toBe(true);
	});

	it("polls: drains hasMore immediately, persists the response cursor, backs off on failure", async () => {
		const polls: Array<Record<string, unknown>> = [];
		let mode: "more" | "done" | "fail" = "more";
		server.setRequestHandler("events/poll", { params: z.object({}).passthrough() }, async (p) => {
			polls.push(p as Record<string, unknown>);
			if (mode === "fail") throw new ProtocolError(-32603, "boom");
			if (mode === "more") {
				mode = "done";
				return {
					resultType: "complete",
					events: [{ eventId: "p1", name: "test.event", timestamp: "t", data: {} }],
					cursor: "5",
					truncated: true,
					hasMore: true,
					nextPollMs: 60_000,
				};
			}
			mode = "fail";
			return {
				resultType: "complete",
				events: [],
				cursor: "6",
				truncated: false,
				hasMore: false,
				nextPollMs: 1,
			};
		});
		const handle = makeHandle("poll");
		(registry as any).pollIntervalSeconds = 0.001;
		await registry.activateSubscription(handle as never);
		await waitUntil(() => polls.length >= 2);
		expect(polls[0]?.cursor).toBeNull();
		expect(polls[1]?.cursor).toBe("5");
		await waitUntil(() => storedCursor(handle.id) === "6");
		expect(log.warnings.some((w) => w.includes("resumed past its cursor"))).toBe(true);
		await waitUntil(() => polls.length >= 3, 3000);
		await waitUntil(() => log.errors.some((e) => e.includes("Poll failed")));
		expect(registry.hasPollTimer(handle.id)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Registry: tool re-discovery over subscriptions/listen
// ---------------------------------------------------------------------------

describe("PlatformMcpRegistry tool list changes", () => {
	it("re-discovers tools when notifications/tools/list_changed arrives on subscriptions/listen", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		const registry = new PlatformMcpRegistry({
			db,
			siteId: "site-tools",
			eventBus: { on: () => {}, emit: () => {}, off: () => {} } as unknown as TypedEventEmitter,
			logger: silentLogger,
		});
		const server = new McpServer({ name: "dynamic", version: "1" });
		server.registerTool("first", { description: "first tool" }, async () => ({
			content: [{ type: "text", text: "one" }],
		}));
		try {
			const entry = await registry.registerServer("dynamic", server);
			expect(entry.client.getServerCapabilities()?.tools?.listChanged).toBe(true);
			expect(entry.toolsListSubscription?.honoredFilter).toMatchObject({ toolsListChanged: true });
			expect([...registry.getToolsForServer("dynamic").keys()]).toEqual(["first"]);

			server.registerTool("second", { description: "second tool" }, async () => ({
				content: [{ type: "text", text: "two" }],
			}));
			await waitUntil(() => registry.getToolsForServer("dynamic").has("second"));
			expect([...registry.getToolsForServer("dynamic").keys()].sort()).toEqual(["first", "second"]);
		} finally {
			await registry.shutdown();
		}
		expect(registry.getServerEntry("dynamic")).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// connector tool: delivery-mode selection and events/list pagination
// ---------------------------------------------------------------------------

describe("connector tool against the Events extension", () => {
	let db: Database;
	let siteId: string;
	let registry: PlatformMcpRegistry;

	beforeEach(async () => {
		db = new Database(":memory:");
		applySchema(db);
		siteId = `site-${randomBytes(4).toString("hex")}`;
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: { on: () => {}, emit: () => {}, off: () => {} } as unknown as TypedEventEmitter,
			logger: silentLogger,
			pollIntervalSeconds: 3600,
		});
		const server = new Server(
			{ name: "paged", version: "1" },
			{ capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } },
		);
		server.setRequestHandler(
			"events/list",
			{ params: z.object({ cursor: z.string().optional() }).passthrough() },
			async (params) =>
				params.cursor === "p2"
					? { events: [{ name: "poll.only", delivery: ["poll"] }] }
					: { events: [{ name: "push.only", delivery: ["push"] }], nextCursor: "p2" },
		);
		await registry.registerServer("paged", server);
		await registry.registerServer("bare", new Server({ name: "bare", version: "1" }));
	});

	afterEach(async () => {
		await registry.shutdown();
	});

	it("follows nextCursor across events/list pages", async () => {
		const tool = createConnectorTool({ registry, db, siteId });
		const out = (await tool.execute?.({ action: "channels", server_name: "paged" })) as string;
		const names = (JSON.parse(out) as Array<{ name: string }>).map((e) => e.name);
		expect(names).toEqual(["push.only", "poll.only"]);
	});

	it("refuses a server that does not advertise the extension", async () => {
		const tool = createConnectorTool({ registry, db, siteId });
		const out = (await tool.execute?.({ action: "channels", server_name: "bare" })) as string;
		expect(out).toContain(EVENTS_EXTENSION_ID);
	});

	it("picks the offered mode, rejects an unoffered one, and rejects unknown events", async () => {
		const tool = createConnectorTool({ registry, db, siteId });
		const picked = (await tool.execute?.({
			action: "attach",
			server_name: "paged",
			event_name: "poll.only",
			event_args: {},
		})) as string;
		expect(picked).toContain("Attached:");
		const row = db
			.query("SELECT delivery_mode FROM connector_handles WHERE event_name = 'poll.only'")
			.get() as { delivery_mode: string };
		expect(row.delivery_mode).toBe("poll");

		const refused = (await tool.execute?.({
			action: "attach",
			server_name: "paged",
			event_name: "push.only",
			event_args: {},
			delivery_mode: "poll",
		})) as string;
		expect(refused).toContain("allowed modes: push");

		const unknown = (await tool.execute?.({
			action: "attach",
			server_name: "paged",
			event_name: "missing",
			event_args: {},
		})) as string;
		expect(unknown).toContain("offers no event named 'missing'");
	});
});
