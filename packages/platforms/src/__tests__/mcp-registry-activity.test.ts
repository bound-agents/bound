import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema, insertRow } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ConnectorHandleRecord, createConnectorHandle } from "../connector-handle.js";
import {
	ACTIVITY_NOTIFICATION,
	activityNotificationParamsSchema,
	EVENTS_EXTENSION_ID,
} from "../events-protocol.js";
import { PlatformMcpRegistry } from "../mcp-registry.js";

const debugLines: string[] = [];
const logger = {
	debug: (msg: string) => {
		debugLines.push(msg);
	},
	info: () => {},
	warn: () => {},
	error: () => {},
};

class SimpleEventBus {
	private listeners = new Map<string, Set<(payload: unknown) => void>>();
	on(event: string, handler: (payload: unknown) => void): void {
		if (!this.listeners.has(event)) this.listeners.set(event, new Set());
		this.listeners.get(event)?.add(handler);
	}
	off(event: string, handler: (payload: unknown) => void): void {
		this.listeners.get(event)?.delete(handler);
	}
	emit(event: string, payload: unknown): void {
		for (const handler of this.listeners.get(event) ?? []) handler(payload);
	}
	count(event: string): number {
		return this.listeners.get(event)?.size ?? 0;
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Activity = z.infer<typeof activityNotificationParamsSchema>;

function makeServer(received: Activity[]): Server {
	const server = new Server(
		{ name: "test-server", version: "1.0.0" },
		{ capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } },
	);
	server.setRequestHandler("events/poll", { params: z.object({}).passthrough() }, async () => ({
		resultType: "complete",
		events: [],
		cursor: "0",
		truncated: false,
		hasMore: false,
		nextPollMs: 99_999_000,
	}));
	server.setNotificationHandler(
		ACTIVITY_NOTIFICATION,
		{ params: activityNotificationParamsSchema },
		(params) => {
			received.push(params);
		},
	);
	return server;
}

describe("PlatformMcpRegistry — loop activity forwarding", () => {
	let db: Database;
	let siteId: string;
	let bus: SimpleEventBus;
	let registry: PlatformMcpRegistry;
	let received: Activity[];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		siteId = `site-${randomBytes(4).toString("hex")}`;
		bus = new SimpleEventBus();
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: bus as unknown as TypedEventEmitter,
			logger,
			pollIntervalSeconds: 1_000,
		});
		received = [];
		debugLines.length = 0;
	});

	afterEach(async () => {
		await registry.shutdown();
		db.close();
	});

	function bindHandle(threadId: string, channelId: string): ConnectorHandleRecord {
		const taskId = `task-${randomBytes(4).toString("hex")}`;
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: "u",
				interface: "discord",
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
		const handleId = createConnectorHandle(db, siteId, {
			serverName: "test-server",
			eventName: "message.received",
			eventArgs: { channel_id: channelId },
			deliveryMode: "poll",
			taskId,
		});
		return db
			.query("SELECT * FROM connector_handles WHERE id = ?")
			.get(handleId) as ConnectorHandleRecord;
	}

	it("maps status:forward to working/idle notifications for the bound thread only", async () => {
		await registry.registerServer("test-server", makeServer(received));
		await registry.activateSubscription(bindHandle("thread-a", "ch-a"));
		await registry.activateSubscription(bindHandle("thread-b", "ch-b"));

		bus.emit("status:forward", {
			thread_id: "thread-a",
			status: "thinking",
			detail: null,
			tokens: 0,
		});
		bus.emit("status:forward", {
			thread_id: "thread-a",
			status: "tool_call",
			detail: "bash",
			tokens: 10,
		});
		bus.emit("status:forward", { thread_id: "thread-a", status: "idle", detail: null, tokens: 0 });
		await sleep(20);

		expect(received).toEqual([
			{ params: { channel_id: "ch-a" }, state: "working" },
			{ params: { channel_id: "ch-a" }, state: "working" },
			{ params: { channel_id: "ch-a" }, state: "idle" },
		]);
	});

	it("ignores threads with no subscription", async () => {
		await registry.registerServer("test-server", makeServer(received));
		await registry.activateSubscription(bindHandle("thread-a", "ch-a"));

		bus.emit("status:forward", {
			thread_id: "thread-web",
			status: "thinking",
			detail: null,
			tokens: 0,
		});
		await sleep(20);
		expect(received).toEqual([]);
	});

	it("skips a subscription whose server is gone and logs a failed send at debug", async () => {
		await registry.registerServer("test-server", makeServer(received));
		await registry.activateSubscription(bindHandle("thread-a", "ch-a"));
		const entry = registry.getClient("test-server");
		expect(entry).toBeDefined();
		// Closing the client transport makes notification() reject.
		await entry?.close();

		bus.emit("status:forward", {
			thread_id: "thread-a",
			status: "thinking",
			detail: null,
			tokens: 0,
		});
		await sleep(20);
		expect(received).toEqual([]);
		expect(debugLines.some((l) => l.includes("Activity notification"))).toBe(true);

		await registry.unregisterServer("test-server");
		bus.emit("status:forward", { thread_id: "thread-a", status: "idle", detail: null, tokens: 0 });
		await sleep(5);
		expect(received).toEqual([]);
	});

	it("installs one listener across servers and removes it on shutdown", async () => {
		expect(bus.count("status:forward")).toBe(0);
		await registry.registerServer("test-server", makeServer(received));
		await registry.registerServer("other-server", makeServer([]));
		expect(bus.count("status:forward")).toBe(1);

		await registry.shutdown();
		expect(bus.count("status:forward")).toBe(0);

		// A registry reused after leader loss listens again.
		await registry.registerServer("test-server", makeServer(received));
		expect(bus.count("status:forward")).toBe(1);
	});
});
