import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema, insertRow, startThreadRun } from "@bound/core";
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

	function bindHandle(
		threadId: string,
		channelId: string,
		eventName = "message.received",
	): ConnectorHandleRecord {
		const taskId = `task-${randomBytes(4).toString("hex")}`;
		const now = new Date().toISOString();
		// Several handles may bind the same thread; insert it once.
		if (!db.query("SELECT id FROM threads WHERE id = ?").get(threadId)) {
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
		}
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
			eventName,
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

	it("sends activity only to message.received subscriptions", async () => {
		await registry.registerServer("test-server", makeServer(received));
		await registry.activateSubscription(bindHandle("thread-a", "ch-msg"));
		await registry.activateSubscription(
			bindHandle("thread-a", "ch-interaction", "interaction.received"),
		);

		bus.emit("status:forward", {
			thread_id: "thread-a",
			status: "thinking",
			detail: null,
			tokens: 0,
		});
		bus.emit("status:forward", { thread_id: "thread-a", status: "idle", detail: null, tokens: 0 });
		await sleep(20);

		expect(received).toEqual([
			{ params: { channel_id: "ch-msg" }, state: "working" },
			{ params: { channel_id: "ch-msg" }, state: "idle" },
		]);
	});

	it("sends idle when a synced row says a bound task left running", async () => {
		await registry.registerServer("test-server", makeServer(received));
		const a = bindHandle("thread-a", "ch-a");
		const b = bindHandle("thread-b", "ch-b");
		const interaction = bindHandle("thread-c", "ch-c", "interaction.received");
		await registry.activateSubscription(a);
		await registry.activateSubscription(b);
		await registry.activateSubscription(interaction);

		bus.emit("task:status", { task_id: a.task_id, status: "pending", thread_id: "thread-a" });
		bus.emit("task:status", {
			task_id: interaction.task_id,
			status: "failed",
			thread_id: "thread-c",
		});
		bus.emit("task:status", { task_id: b.task_id, status: "completed", thread_id: "thread-b" });
		await sleep(20);

		expect(received).toEqual([
			{ params: { channel_id: "ch-a" }, state: "idle" },
			{ params: { channel_id: "ch-b" }, state: "idle" },
		]);
	});

	it("does not send idle while a bound task is running or claimed", async () => {
		await registry.registerServer("test-server", makeServer(received));
		const a = bindHandle("thread-a", "ch-a");
		await registry.activateSubscription(a);

		bus.emit("task:status", { task_id: a.task_id, status: "claimed", thread_id: "thread-a" });
		bus.emit("task:status", { task_id: a.task_id, status: "running", thread_id: "thread-a" });
		bus.emit("task:status", { task_id: "task-other", status: "pending", thread_id: null });
		await sleep(20);

		expect(received).toEqual([]);
	});

	describe("a synced task row while a run is live here (#985)", () => {
		const working = { params: { channel_id: "ch-a" }, state: "working" as const };
		const idle = { params: { channel_id: "ch-a" }, state: "idle" as const };
		const startRun = (threadId = "thread-a") => {
			const run = startThreadRun(db, bus as unknown as TypedEventEmitter, threadId);
			run.thinking();
			return run;
		};
		let rowSaysPending: () => void;

		beforeEach(async () => {
			await registry.registerServer("test-server", makeServer(received));
			const handle = bindHandle("thread-a", "ch-a");
			await registry.activateSubscription(handle);
			rowSaysPending = () =>
				bus.emit("task:status", {
					task_id: handle.task_id,
					status: "pending",
					thread_id: "thread-a",
				});
		});

		it("leaves the idle to the run when the row arrives first", async () => {
			const run = startRun();
			rowSaysPending();
			await sleep(20);
			expect(received).toEqual([working]);
			run.end();
			await sleep(20);
			expect(received).toEqual([working, idle]);
		});

		it("sends idle for the row once the run has ended", async () => {
			startRun().end();
			rowSaysPending();
			await sleep(20);
			expect(received).toEqual([working, idle, idle]);
		});

		it("waits for the last of two overlapping runs", async () => {
			const [first, second] = [startRun(), startRun()];
			first.end();
			rowSaysPending();
			await sleep(20);
			expect(received).toEqual([working, working]);
			second.end();
			await sleep(20);
			expect(received).toEqual([working, working, idle]);
		});

		it("is not held up by a run on another thread", async () => {
			startRun("thread-other");
			rowSaysPending();
			await sleep(20);
			expect(received).toEqual([idle]);
		});
	});

	// An intake turn on another host leaves the bound task row alone, and its reply
	// row does not mark the end of the turn, so the connector's cap ends typing (#988).
	it("does not treat a reply synced from another host as the end of the turn", async () => {
		await registry.registerServer("test-server", makeServer(received));
		await registry.activateSubscription(bindHandle("thread-a", "ch-a"));

		bus.emit("message:broadcast", {
			thread_id: "thread-a",
			message: { thread_id: "thread-a", role: "assistant", content: "hi", host_origin: "site-b" },
		});
		await sleep(20);

		expect(received).toEqual([]);
	});

	it("removes the task listener on shutdown", async () => {
		await registry.registerServer("test-server", makeServer(received));
		expect(bus.count("task:status")).toBe(1);
		await registry.shutdown();
		expect(bus.count("task:status")).toBe(0);
	});
});
