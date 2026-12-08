import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, ProtocolError, Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getConnectorHandle } from "../connector-handle.js";
import { connectorHandleId } from "../connector-handle-id.js";
import { createConnectorTool } from "../connector-tool.js";
import {
	EVENTS_EXTENSION_ID,
	EVENTS_NOTIFICATION_METHODS,
	EventsErrorCode,
	SUBSCRIPTION_ID_META,
} from "../events-protocol.js";
import { type ExternalEventSource, PlatformMcpRegistry } from "../mcp-registry.js";
import { waitUntil } from "./events-test-helpers.js";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

class Bus {
	private listeners = new Map<string, Set<(payload: unknown) => void>>();
	emitted: Array<{ event: string; payload: unknown }> = [];
	on(event: string, handler: (payload: unknown) => void): void {
		const set = this.listeners.get(event) ?? new Set();
		set.add(handler);
		this.listeners.set(event, set);
	}
	off(event: string, handler: (payload: unknown) => void): void {
		this.listeners.get(event)?.delete(handler);
	}
	emit(event: string, payload: unknown): void {
		this.emitted.push({ event, payload });
		for (const h of this.listeners.get(event) ?? []) h(payload);
	}
	count(event: string): number {
		return this.listeners.get(event)?.size ?? 0;
	}
}

interface FakeServer {
	server: Server;
	/** Live push streams: emit an event onto every one. */
	emit: (name: string, data: Record<string, unknown>, cursor: string) => Promise<void>;
	openStreams: () => number;
	pollCursors: Array<string | null>;
	pollEvents: Array<Record<string, unknown>>;
}

/** An external (mcp.json-style) MCP server offering the Events extension over the 2025 handshake. */
function createFakeEventServer(
	opts: { advertise?: boolean; rejectArgs?: boolean } = {},
): FakeServer {
	const server = new Server(
		{ name: "ext-events", version: "1.0.0" },
		{
			capabilities: opts.advertise === false ? {} : { extensions: { [EVENTS_EXTENSION_ID]: {} } },
		},
	);
	const streams = new Set<{
		notify: (method: string, params: Record<string, unknown>) => Promise<void>;
		id: string | number;
	}>();
	const fake: FakeServer = {
		server,
		emit: async (name, data, cursor) => {
			for (const s of streams) {
				await s.notify("notifications/events/event", {
					eventId: `evt-${cursor}`,
					name,
					timestamp: new Date().toISOString(),
					data,
					cursor,
					_meta: { [SUBSCRIPTION_ID_META]: s.id },
				});
			}
		},
		openStreams: () => streams.size,
		pollCursors: [],
		pollEvents: [],
	};
	server.setRequestHandler("events/list", { params: z.object({}).passthrough() }, async () => ({
		resultType: "complete",
		events: [
			{ name: "issue.opened", delivery: ["push", "poll"], inputSchema: { type: "object" } },
			{ name: "build.done", delivery: ["poll"], inputSchema: { type: "object" } },
		],
	}));
	server.setRequestHandler(
		"events/stream",
		{ params: z.object({}).passthrough() },
		async (params, ctx) => {
			if (opts.rejectArgs) {
				throw new ProtocolError(EventsErrorCode.Forbidden, "no access to repo");
			}
			const meta = { [SUBSCRIPTION_ID_META]: ctx.mcpReq.id };
			const entry = {
				id: ctx.mcpReq.id,
				notify: (method: string, p: Record<string, unknown>) =>
					ctx.mcpReq.notify({ method, params: p }),
			};
			streams.add(entry);
			await ctx.mcpReq.notify({
				method: "notifications/events/active",
				params: {
					cursor: (params as { cursor?: string | null }).cursor ?? "c0",
					truncated: false,
					heartbeatMs: 30_000,
					_meta: meta,
				},
			});
			await new Promise<void>((resolve) => {
				if (ctx.mcpReq.signal.aborted) resolve();
				else ctx.mcpReq.signal.addEventListener("abort", () => resolve(), { once: true });
			});
			streams.delete(entry);
			return { resultType: "complete", _meta: meta };
		},
	);
	server.setRequestHandler(
		"events/poll",
		{ params: z.object({}).passthrough() },
		async (params) => {
			fake.pollCursors.push((params as { cursor?: string | null }).cursor ?? null);
			const events = fake.pollEvents.splice(0);
			return {
				resultType: "complete",
				events,
				cursor: events.length > 0 ? `p${fake.pollCursors.length}` : "p0",
				truncated: false,
				hasMore: false,
				nextPollMs: 60_000,
			};
		},
	);
	return fake;
}

/** Mirrors MCPClient's events surface: a listener set that outlives the SDK client. */
async function connectSource(
	fake: FakeServer,
): Promise<{ source: ExternalEventSource; client: Client }> {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await fake.server.connect(serverTransport);
	const client = new Client(
		{ name: "bound", version: "0.0.1" },
		{ capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } },
	);
	const listeners = new Set<(method: string, params: unknown) => void>();
	for (const method of EVENTS_NOTIFICATION_METHODS) {
		client.setNotificationHandler(method, { params: z.object({}).passthrough() }, (params) => {
			for (const l of listeners) l(method, params);
		});
	}
	await client.connect(clientTransport);
	return {
		client,
		source: {
			getClient: () => client,
			onEventsNotification: (l) => {
				listeners.add(l);
				return () => listeners.delete(l);
			},
		},
	};
}

describe("external MCP Events servers in the platform registry (#517)", () => {
	let db: Database;
	let bus: Bus;
	let registry: PlatformMcpRegistry;
	const siteId = "site-local";
	const clients: Client[] = [];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		bus = new Bus();
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: bus as unknown as TypedEventEmitter,
			logger,
			pollIntervalSeconds: 0.01,
		});
	});

	afterEach(async () => {
		for (const name of registry.getExternalEventServerNames()) {
			registry.unregisterExternalEventServer(name);
		}
		await registry.shutdown();
		for (const c of clients.splice(0)) await c.close().catch(() => {});
		db.close();
	});

	async function register(fake: FakeServer, name = "github"): Promise<void> {
		const { source, client } = await connectSource(fake);
		clients.push(client);
		expect(registry.registerExternalEventServer(name, source)).toBe(true);
	}

	const tool = () => createConnectorTool({ registry, db, siteId });

	it("detects the server's Events extension from its InitializeResult and lists it", async () => {
		await register(createFakeEventServer());
		expect(registry.isExternalEventServer("github")).toBe(true);
		expect(registry.getClient("github")).toBeDefined();
		const list = (await tool().execute?.({ action: "list" })) as string;
		expect(list).toContain("MCP servers with events: github");
	});

	it("discovers event types through events/list for the channels action", async () => {
		await register(createFakeEventServer());
		const out = (await tool().execute?.({ action: "channels", server_name: "github" })) as string;
		const parsed = JSON.parse(out) as Array<{ name: string; bindings: unknown[] }>;
		expect(parsed.map((e) => e.name)).toEqual(["issue.opened", "build.done"]);
		expect(parsed[0]?.bindings).toEqual([]);
	});

	it("refuses channels when the server does not advertise the extension", async () => {
		await register(createFakeEventServer({ advertise: false }));
		const out = (await tool().execute?.({ action: "channels", server_name: "github" })) as string;
		expect(out).toContain(`does not advertise the ${EVENTS_EXTENSION_ID} extension`);
	});

	it("attach on a non-leader host creates the handle but opens no stream", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		const out = (await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: { repo: "a/b" },
		})) as string;
		expect(out).toContain("Attached");
		const handleId = connectorHandleId("github", "issue.opened", { repo: "a/b" });
		expect(getConnectorHandle(db, handleId)).not.toBeNull();
		await new Promise((r) => setTimeout(r, 20));
		expect(fake.openStreams()).toBe(0);
	});

	it("push: leadership opens events/stream, delivers to connector_intake, persists the cursor", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: { repo: "a/b" },
		});
		await waitUntil(() => fake.openStreams() === 1);
		const handleId = connectorHandleId("github", "issue.opened", { repo: "a/b" });

		await fake.emit("issue.opened", { repo: "a/b", title: "bug" }, "c5");
		// Non-matching args never wake the thread.
		await fake.emit("issue.opened", { repo: "x/y", title: "other" }, "c6");
		await waitUntil(() => bus.emitted.some((e) => e.event === "connector:event"), 4000);

		const intake = db
			.query("SELECT payload FROM durable_work WHERE kind = 'connector_intake'")
			.all() as Array<{ payload: string }>;
		expect(intake).toHaveLength(1);
		expect(intake[0]?.payload).toContain("bug");
		expect(getConnectorHandle(db, handleId)?.cursor).toBe("c5");
	});

	it("losing leadership closes the stream; regaining resumes from the stored cursor", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: {},
		});
		await waitUntil(() => fake.openStreams() === 1);
		await registry.setExternalEventLeadership("github", false);
		expect(registry.isExternalEventLeader("github")).toBe(false);
		await waitUntil(() => fake.openStreams() === 0);
		expect(bus.count("connector:handle_synced")).toBe(0);
		await registry.setExternalEventLeadership("github", true);
		await waitUntil(() => fake.openStreams() === 1);
		expect(bus.count("connector:handle_synced")).toBe(1);
	});

	it("platform shutdown and reconnectAll leave external subscriptions to their own election", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: {},
		});
		await waitUntil(() => fake.openStreams() === 1);
		await registry.reconnectAll();
		await registry.shutdown();
		await new Promise((r) => setTimeout(r, 20));
		expect(fake.openStreams()).toBe(1);
	});

	it("poll: events/poll runs with the persisted cursor and delivers results", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		fake.pollEvents.push({
			eventId: "b1",
			name: "build.done",
			timestamp: new Date().toISOString(),
			data: { status: "green" },
		});
		const out = (await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "build.done",
			event_args: {},
		})) as string;
		expect(out).toContain("Attached");
		const handleId = connectorHandleId("github", "build.done", {});
		await waitUntil(() => getConnectorHandle(db, handleId)?.cursor === "p1", 4000);
		expect(fake.pollCursors[0]).toBeNull();
		const intake = db
			.query("SELECT payload FROM durable_work WHERE kind = 'connector_intake'")
			.all() as Array<{ payload: string }>;
		expect(intake[0]?.payload).toContain("green");
	});

	it("a synced handle activates on the leader; a rejection rolls the handle and task back", async () => {
		const fake = createFakeEventServer({ rejectArgs: true });
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		// Attach as if from a peer without the server: rows only, then a sync event.
		const peerRegistry = new PlatformMcpRegistry({
			db,
			siteId: "site-peer",
			eventBus: new Bus() as unknown as TypedEventEmitter,
			logger,
		});
		const out = (await createConnectorTool({
			registry: peerRegistry,
			db,
			siteId: "site-peer",
			remotePlatformRequest: async () => ({
				events: [{ name: "issue.opened", delivery: ["push"] }],
			}),
		}).execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: { repo: "secret/repo" },
		})) as string;
		expect(out).toContain("Attached");
		const handleId = connectorHandleId("github", "issue.opened", { repo: "secret/repo" });
		const taskId = getConnectorHandle(db, handleId)?.task_id;
		bus.emit("connector:handle_synced", { handle_id: handleId, server_name: "github" });
		await waitUntil(() => getConnectorHandle(db, handleId) === null, 4000);
		const task = db.query("SELECT deleted FROM tasks WHERE id = ?").get(taskId ?? "") as {
			deleted: number;
		};
		expect(task.deleted).toBe(1);
	});

	it("detach stops the local subscription immediately", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: {},
		});
		await waitUntil(() => fake.openStreams() === 1);
		const handleId = connectorHandleId("github", "issue.opened", {});
		const out = (await tool().execute?.({ action: "detach", handle_id: handleId })) as string;
		expect(out).toContain("Detached");
		await waitUntil(() => fake.openStreams() === 0);
	});

	it("unregistering stops subscriptions and drops discovery", async () => {
		const fake = createFakeEventServer();
		await register(fake);
		await registry.setExternalEventLeadership("github", true);
		await tool().execute?.({
			action: "attach",
			server_name: "github",
			event_name: "issue.opened",
			event_args: {},
		});
		await waitUntil(() => fake.openStreams() === 1);
		registry.unregisterExternalEventServer("github");
		await waitUntil(() => fake.openStreams() === 0);
		expect(registry.getClient("github")).toBeUndefined();
		expect(registry.isExternalEventLeader("github")).toBe(false);
		expect(bus.count("connector:handle_synced")).toBe(0);
	});

	it("refuses an external server whose name collides with a platform connector", async () => {
		const platform = createFakeEventServer();
		await registry.registerServer("github", platform.server);
		const { source, client } = await connectSource(createFakeEventServer());
		clients.push(client);
		expect(registry.registerExternalEventServer("github", source)).toBe(false);
		expect(registry.isExternalEventServer("github")).toBe(false);
	});

	it("lists event servers advertised by fresh peers through hosts.mcp_capabilities", async () => {
		insertRow(
			db,
			"hosts",
			{
				site_id: "site-peer",
				host_name: "peer",
				version: null,
				sync_url: null,
				mcp_servers: JSON.stringify(["linear", "plain"]),
				mcp_tools: null,
				mcp_capabilities: JSON.stringify({ linear: { events: true }, plain: {} }),
				models: null,
				online_at: null,
				modified_at: new Date().toISOString(),
				platforms: null,
				deleted: 0,
			},
			"site-peer",
		);
		const list = (await tool().execute?.({ action: "list" })) as string;
		expect(list).toBe("MCP servers with events: linear");
	});
});
