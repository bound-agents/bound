import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema, insertRow } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { McpServer } from "@modelcontextprotocol/server";
import { SpanStatusCode } from "@opentelemetry/api";
import { z } from "zod";
import { PlatformMcpRegistry, setPlatformTelemetry } from "../mcp-registry.js";

/**
 * Tests for cross-host platform tool discovery via the relay proxy.
 *
 * SCENARIO: This host has no Discord platform server registered locally.
 * Discord runs on a remote host. We want the agent on this host to be able
 * to call read-only Discord tools (e.g. `discord_list_channels`) via a
 * relay-backed PlatformRegisteredTool — without separately registering the
 * platform here.
 *
 * The PlatformMcpRegistry takes a `remotePlatformRequest` callback that
 * proxies MCP requests to the remote platform host. On `discoverRemoteTools()`
 * the registry inspects `hosts.platforms` for non-local hosts, calls
 * `tools/list` via that proxy per remote server, and synthesizes
 * PlatformRegisteredTool entries whose `execute` proxies `tools/call` back
 * through the same relay.
 *
 * Read-only tool filtering uses `annotations.readOnlyHint === true`, matching
 * the local-tool path in `getReadOnlyPlatformTools()`.
 */

const mockLogger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
};

class SimpleEventBus {
	private listeners = new Map<string, Set<(payload: unknown) => void>>();
	on<K extends string>(event: K, handler: (payload: unknown) => void): void {
		if (!this.listeners.has(event)) this.listeners.set(event, new Set());
		this.listeners.get(event)?.add(handler);
	}
	emit<K extends string>(event: K, payload: unknown): void {
		const handlers = this.listeners.get(event);
		if (handlers) {
			for (const h of handlers) h(payload);
		}
	}
	off<K extends string>(event: K, handler: (payload: unknown) => void): void {
		this.listeners.get(event)?.delete(handler);
	}
}

/**
 * Stand up a real in-memory MCP server and route tools/list and tools/call
 * to it through an in-process Client. This mirrors what the relay does on
 * the remote side, so we exercise the same JSON-roundtrip shape that
 * executePlatformRequest produces in production.
 */
async function makeRemoteRouter(serverFactory: () => McpServer) {
	const { Client } = await import("@modelcontextprotocol/client");
	const { InMemoryTransport } = await import("@modelcontextprotocol/server");
	const server = serverFactory();
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test-relay-client", version: "1.0.0" }, { capabilities: {} });
	await server.server.connect(serverTransport);
	await client.connect(clientTransport);
	return async (
		_serverName: string,
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> => {
		const res = await client.request({ method, params }, z.object({}).passthrough());
		// Match production: relay round-trips through JSON.stringify(result) →
		// JSON.parse(stdout). Force the same coercion here so registry code
		// can't accidentally rely on rich client objects.
		return JSON.parse(JSON.stringify(res));
	};
}

describe("PlatformMcpRegistry: remote tool relay (Option 2)", () => {
	let db: Database.Database;
	let siteId: string;
	let registry: PlatformMcpRegistry;

	beforeEach(() => {
		setPlatformTelemetry();
		db = new Database(":memory:");
		applySchema(db);
		siteId = `local-${randomBytes(4).toString("hex")}`;
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: new SimpleEventBus() as unknown as TypedEventEmitter,
			logger: mockLogger,
		});
	});

	function seedRemoteHost(remoteSiteId: string, platforms: string[]): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"hosts",
			{
				site_id: remoteSiteId,
				host_name: `host-${remoteSiteId}`,
				version: "test",
				sync_url: null,
				mcp_servers: null,
				mcp_tools: null,
				models: null,
				online_at: now,
				modified_at: now,
				deleted: 0,
				platforms: JSON.stringify(platforms),
				mcp_tool_annotations: null,
			},
			siteId,
		);
	}

	it("bounds one tools/list discovery poll in a parent span and records retry outcomes", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		const spans: Array<{
			name: string;
			attributes: Record<string, string | number | boolean>;
			events: Array<{ name: string; attributes?: Record<string, string | number | boolean> }>;
			ended: boolean;
		}> = [];
		let activeDiscoveryOperation = false;
		setPlatformTelemetry({
			async withSpan(name, attributes, operation) {
				const recorded = { name, attributes: { ...attributes }, events: [], ended: false };
				spans.push(recorded);
				const span = {
					setAttribute(key, value) {
						recorded.attributes[key] = value;
					},
					addEvent(eventName, eventAttributes) {
						recorded.events.push({ name: eventName, attributes: eventAttributes });
					},
					recordException() {},
					setStatus() {},
					end() {
						recorded.ended = true;
					},
				};
				activeDiscoveryOperation = true;
				try {
					return await operation(span);
				} finally {
					activeDiscoveryOperation = false;
				}
			},
		});

		let calls = 0;
		registry.setRemotePlatformRequest(async () => {
			expect(activeDiscoveryOperation).toBe(true);
			calls++;
			if (calls === 1) throw new Error("relay timeout with raw-id-123");
			return { tools: [] };
		});
		await registry.discoverRemoteTools();

		expect(spans).toHaveLength(1);
		expect(spans[0]?.name).toBe("platform.mcp.tool-discovery");
		expect(spans[0]?.ended).toBe(true);
		expect(spans[0]?.attributes).toEqual({
			"platform.category": "discord",
			"server.category": "remote",
			outcome: "success",
		});
		expect(spans[0]?.events).toEqual([
			{ name: "platform.mcp.tool-discovery.attempt", attributes: { attempt: 1, outcome: "error" } },
			{
				name: "platform.mcp.tool-discovery.attempt",
				attributes: { attempt: 2, outcome: "success" },
			},
		]);
		expect(JSON.stringify(spans)).not.toContain("raw-id-123");
	});

	it("ends the tools/list discovery span when both attempts fail", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		const ended: boolean[] = [];
		const attributes: Record<string, string | number | boolean> = {};
		setPlatformTelemetry({
			async withSpan(_name, initialAttributes, operation) {
				Object.assign(attributes, initialAttributes);
				return operation({
					setAttribute(key, value) {
						attributes[key] = value;
					},
					addEvent() {},
					recordException() {},
					setStatus() {},
					end() {
						ended.push(true);
					},
				});
			},
		});
		registry.setRemotePlatformRequest(async () => {
			throw new Error("relay timeout with raw-id-456");
		});

		await registry.discoverRemoteTools();

		expect(ended).toEqual([true]);
		expect(attributes).toEqual({
			"platform.category": "discord",
			"server.category": "remote",
			outcome: "error",
			"error.type": "timeout",
		});
		expect(JSON.stringify(attributes)).not.toContain("raw-id-456");
	});

	function captureDiscoveryStatus(): Array<{ code: number; message?: string }> {
		const statuses: Array<{ code: number; message?: string }> = [];
		setPlatformTelemetry({
			async withSpan(_name, _attributes, operation) {
				return operation({
					setAttribute() {},
					addEvent() {},
					recordException() {},
					setStatus(status) {
						statuses.push(status);
					},
					end() {},
				});
			},
		});
		return statuses;
	}

	it.each([
		["Timeout waiting for platform_request response from remote-A", "timeout"],
		["No fresh remote host found for platform server 'discord'", "transport"],
		["discord connector rejected tools/list", "remote"],
	])(
		"records a non-empty, classified ERROR status message when discovery fails (%s)",
		async (raw, kind) => {
			seedRemoteHost("remote-A", ["discord"]);
			const statuses = captureDiscoveryStatus();
			registry.setRemotePlatformRequest(async () => {
				throw new Error(raw);
			});

			await registry.discoverRemoteTools();

			expect(statuses).toHaveLength(1);
			expect(statuses[0]?.code).toBe(SpanStatusCode.ERROR);
			expect(statuses[0]?.message).toBe(`tools/list ${kind} error after 2 attempts: ${raw}`);
		},
	);

	it("records a non-empty ERROR status message even for an empty error", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		const statuses = captureDiscoveryStatus();
		registry.setRemotePlatformRequest(async () => {
			throw new Error("");
		});

		await registry.discoverRemoteTools();

		expect(statuses[0]?.message).toBe("tools/list remote error after 2 attempts: unknown error");
	});

	it("coalesces discovery triggers: early joiners share the pass, late ones one trailing pass", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		let calls = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		registry.setRemotePlatformRequest(async () => {
			calls++;
			if (calls === 1) await gate;
			return { tools: [] };
		});

		const first = registry.discoverRemoteTools();
		const joined = [registry.discoverRemoteTools(), registry.discoverRemoteTools()];
		for (const p of joined) expect(p).toBe(first);
		await new Promise((r) => setTimeout(r, 5));
		expect(calls).toBe(1);

		// The first pass's request is on the wire: later triggers share one trailing pass.
		const late = [registry.discoverRemoteTools(), registry.discoverRemoteTools()];
		expect(late[1]).toBe(late[0] as Promise<void>);
		expect(late[0]).not.toBe(first);
		release();
		await Promise.all([first, ...joined, ...late]);

		// One pass for the early triggers, one trailing pass for the late ones — not five.
		expect(calls).toBe(2);
	});

	it("startRemoteToolRefresh discovers eagerly, on connector:handle_synced, and every 15 minutes", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		const bus = new SimpleEventBus();
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: bus as unknown as TypedEventEmitter,
			logger: mockLogger,
		});
		let calls = 0;
		registry.setRemotePlatformRequest(async () => {
			calls++;
			return { tools: [] };
		});
		const intervals: Array<{ fn: () => void; ms: number }> = [];
		const cleared: unknown[] = [];
		const handle = Symbol("interval");
		const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

		const stop = registry.startRemoteToolRefresh({
			setInterval(fn, ms) {
				intervals.push({ fn, ms });
				return handle;
			},
			clearInterval(h) {
				cleared.push(h);
			},
		});

		expect(intervals).toHaveLength(1);
		expect(intervals[0]?.ms).toBe(15 * 60_000);
		await flush();
		expect(calls).toBe(1); // eager startup pass

		bus.emit("connector:handle_synced", { handle_id: "h1", server_name: "discord" });
		await flush();
		expect(calls).toBe(2); // immediate, not deferred to the safety net

		intervals[0]?.fn();
		await flush();
		expect(calls).toBe(3);

		stop();
		expect(cleared).toEqual([handle]);
		bus.emit("connector:handle_synced", { handle_id: "h2", server_name: "discord" });
		await flush();
		expect(calls).toBe(3);
	});

	it("discovers remote read-only tools and surfaces them through getReadOnlyPlatformTools()", async () => {
		seedRemoteHost("remote-A", ["discord"]);

		const remotePlatformRequest = await makeRemoteRouter(() => {
			const s = new McpServer({ name: "discord", version: "1.0.0" });
			s.registerTool(
				"discord_list_channels",
				{
					description: "List known DM channel IDs.",
					inputSchema: z.object({}),
					annotations: { readOnlyHint: true },
				},
				async () => ({ content: [{ type: "text", text: '["C1","C2"]' }] }),
			);
			s.registerTool(
				"discord_send_message",
				{
					description: "Send a Discord message.",
					inputSchema: z.object({ channel_id: z.string(), content: z.string() }),
					// no readOnlyHint → must NOT appear in read-only set
				},
				async () => ({ content: [{ type: "text", text: "sent" }] }),
			);
			return s;
		});

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		const readOnly = registry.getReadOnlyPlatformTools();
		expect(readOnly.has("discord_list_channels")).toBe(true);
		expect(readOnly.has("discord_send_message")).toBe(false);

		const tool = readOnly.get("discord_list_channels");
		expect(tool?.kind).toBe("platform");
		expect(tool?.toolDefinition.function.name).toBe("discord_list_channels");
		expect(tool?.annotations?.readOnlyHint).toBe(true);
	});

	it("relay-backed execute proxies tools/call and unwraps content text", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		let lastCallArgs: Record<string, unknown> | undefined;

		const remotePlatformRequest = await makeRemoteRouter(() => {
			const s = new McpServer({ name: "discord", version: "1.0.0" });
			s.registerTool(
				"discord_list_channels",
				{
					description: "List channels.",
					inputSchema: z.object({}),
					annotations: { readOnlyHint: true },
				},
				async (args) => {
					lastCallArgs = args as Record<string, unknown>;
					return { content: [{ type: "text", text: '["C7"]' }] };
				},
			);
			return s;
		});

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		const tool = registry.getReadOnlyPlatformTools().get("discord_list_channels");
		expect(tool).toBeDefined();
		expect(tool?.execute).toBeDefined();
		if (!tool?.execute) throw new Error("unreachable");
		const result = await tool.execute({});
		expect(result).toBe('["C7"]');
		// MCP SDK fills missing args with {} — the test only needs to confirm
		// the call reached the remote handler, not the exact arg shape.
		expect(lastCallArgs).toBeDefined();
	});

	it("relay-backed execute surfaces isError as 'Error: <text>'", async () => {
		seedRemoteHost("remote-A", ["fakeplatform"]);

		const remotePlatformRequest = await makeRemoteRouter(() => {
			const s = new McpServer({ name: "fakeplatform", version: "1.0.0" });
			s.registerTool(
				"sometimes_fails",
				{
					description: "May fail.",
					inputSchema: z.object({}),
					annotations: { readOnlyHint: true },
				},
				async () => ({
					content: [{ type: "text", text: "boom" }],
					isError: true,
				}),
			);
			return s;
		});

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		const tool = registry.getReadOnlyPlatformTools().get("sometimes_fails");
		if (!tool?.execute) throw new Error("tool or execute missing");
		const result = await tool.execute({});
		expect(result).toBe("Error: boom");
	});

	it("local tools take precedence over remote tools with the same name", async () => {
		seedRemoteHost("remote-A", ["discord"]);

		// Local discord server registered on this host
		const localServer = new McpServer({ name: "discord", version: "1.0.0" });
		localServer.registerTool(
			"discord_list_channels",
			{
				description: "LOCAL list channels.",
				inputSchema: z.object({}),
				annotations: { readOnlyHint: true },
			},
			async () => ({ content: [{ type: "text", text: "local" }] }),
		);
		await registry.registerServer("discord", localServer.server);

		// Remote also exposes the same name
		const remotePlatformRequest = await makeRemoteRouter(() => {
			const s = new McpServer({ name: "discord", version: "1.0.0" });
			s.registerTool(
				"discord_list_channels",
				{
					description: "REMOTE list channels.",
					inputSchema: z.object({}),
					annotations: { readOnlyHint: true },
				},
				async () => ({ content: [{ type: "text", text: "remote" }] }),
			);
			return s;
		});

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		const tool = registry.getReadOnlyPlatformTools().get("discord_list_channels");
		expect(tool).toBeDefined();
		if (!tool?.execute) throw new Error("tool or execute missing");
		// Local must win — calling execute should hit the local handler
		const result = await tool.execute({});
		expect(result).toBe("local");
	});

	it("excludes the local site from remote discovery", async () => {
		// Self-row also has platforms set (e.g., this host did register one).
		// Discovery must skip its own site_id and not double-count its tools.
		insertRow(
			db,
			"hosts",
			{
				site_id: siteId,
				host_name: "self",
				version: "test",
				sync_url: null,
				mcp_servers: null,
				mcp_tools: null,
				models: null,
				online_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				deleted: 0,
				platforms: JSON.stringify(["discord"]),
				mcp_tool_annotations: null,
			},
			siteId,
		);

		let remoteCalled = false;
		const remotePlatformRequest = async (
			_serverName: string,
			_method: string,
			_params: Record<string, unknown>,
		): Promise<unknown> => {
			remoteCalled = true;
			return { tools: [] };
		};

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		expect(remoteCalled).toBe(false);
		expect(registry.getReadOnlyPlatformTools().size).toBe(0);
	});

	it("survives a remote tools/list failure without throwing", async () => {
		seedRemoteHost("remote-A", ["broken"]);
		seedRemoteHost("remote-B", ["working"]);

		const remotePlatformRequest = async (
			serverName: string,
			method: string,
			_params: Record<string, unknown>,
		): Promise<unknown> => {
			if (serverName === "broken") throw new Error("relay timeout");
			if (serverName === "working" && method === "tools/list") {
				return {
					tools: [
						{
							name: "ping",
							description: "ping",
							inputSchema: { type: "object", properties: {} },
							annotations: { readOnlyHint: true },
						},
					],
				};
			}
			throw new Error(`unexpected request: ${serverName} ${method}`);
		};

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		// 'working' tool present, 'broken' silently dropped
		const tools = registry.getReadOnlyPlatformTools();
		expect(tools.has("ping")).toBe(true);
		expect(tools.size).toBe(1);
	});

	it("discoverRemoteTools is a no-op when no remote callback is set", async () => {
		seedRemoteHost("remote-A", ["discord"]);
		// No setRemotePlatformRequest call.
		await registry.discoverRemoteTools();
		expect(registry.getReadOnlyPlatformTools().size).toBe(0);
	});

	it("follows nextCursor across tools/list pages", async () => {
		seedRemoteHost("remote-A", ["paged"]);
		const cursorsSeen: Array<unknown> = [];
		const tool = (name: string) => ({
			name,
			description: name,
			inputSchema: { type: "object", properties: {} },
			annotations: { readOnlyHint: true },
		});
		const pages: Record<string, { tools: unknown[]; nextCursor?: string }> = {
			"": { tools: [tool("page_one")], nextCursor: "c2" },
			c2: { tools: [tool("page_two")], nextCursor: "c3" },
			c3: { tools: [tool("page_three")] },
		};
		registry.setRemotePlatformRequest(async (_server, method, params) => {
			if (method !== "tools/list") throw new Error("only tools/list is exercised here");
			cursorsSeen.push(params.cursor);
			return pages[(params.cursor as string | undefined) ?? ""];
		});
		await registry.discoverRemoteTools();

		const tools = registry.getReadOnlyPlatformTools();
		expect([...tools.keys()].sort()).toEqual(["page_one", "page_three", "page_two"]);
		expect(cursorsSeen).toEqual([undefined, "c2", "c3"]);
	});

	it("stops tools/list pagination on a repeated cursor, keeps the partial catalog, and warns", async () => {
		seedRemoteHost("remote-A", ["loopy"]);
		const warnings: string[] = [];
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			eventBus: new SimpleEventBus() as unknown as TypedEventEmitter,
			logger: { ...mockLogger, warn: (msg: string) => warnings.push(msg) },
		});
		let calls = 0;
		registry.setRemotePlatformRequest(async () => {
			calls++;
			return {
				tools: [
					{
						name: `loop_${calls}`,
						inputSchema: { type: "object", properties: {} },
						annotations: { readOnlyHint: true },
					},
				],
				nextCursor: "same",
			};
		});
		await registry.discoverRemoteTools();

		expect(calls).toBe(2);
		const tools = registry.getReadOnlyPlatformTools();
		expect(tools.has("loop_1")).toBe(true);
		expect(tools.has("loop_2")).toBe(true);
		expect(warnings.some((w) => w.includes("repeated cursor 'same'"))).toBe(true);
	});

	it("re-discovery replaces stale remote tools rather than accumulating them", async () => {
		seedRemoteHost("remote-A", ["plat"]);

		let toolName = "first_tool";
		const remotePlatformRequest = async (
			_serverName: string,
			method: string,
			_params: Record<string, unknown>,
		): Promise<unknown> => {
			if (method !== "tools/list") throw new Error("only tools/list is exercised here");
			return {
				tools: [
					{
						name: toolName,
						description: "x",
						inputSchema: { type: "object", properties: {} },
						annotations: { readOnlyHint: true },
					},
				],
			};
		};

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();
		expect(registry.getReadOnlyPlatformTools().has("first_tool")).toBe(true);

		// Remote rotates its tool catalog
		toolName = "second_tool";
		await registry.discoverRemoteTools();

		const tools = registry.getReadOnlyPlatformTools();
		expect(tools.has("second_tool")).toBe(true);
		expect(tools.has("first_tool")).toBe(false);
	});

	it("event-bound thread receives a remote connector's WRITE tools (leader hosts the subscription)", async () => {
		// A spoke reaches Discord only as a remote server: the leader runs the
		// live subscription, this host discovers its tools through the relay.
		// An event-bound thread whose loop runs here must still get the scoped
		// WRITE tools (discord_send_message), not just the read-only set — they
		// relay their tools/call to the leader (R-UD12: any host serves any tool).
		seedRemoteHost("remote-leader", ["discord"]);

		const remotePlatformRequest = await makeRemoteRouter(() => {
			const s = new McpServer({ name: "discord", version: "1.0.0" });
			s.registerTool(
				"discord_list_channels",
				{
					description: "List channels.",
					inputSchema: z.object({}),
					annotations: { readOnlyHint: true },
				},
				async () => ({ content: [{ type: "text", text: '["C1"]' }] }),
			);
			s.registerTool(
				"discord_send_message",
				{
					description: "Send a Discord message.",
					inputSchema: z.object({ channel_id: z.string(), content: z.string() }),
					// no readOnlyHint → a WRITE tool
				},
				async () => ({ content: [{ type: "text", text: "sent" }] }),
			);
			return s;
		});

		registry.setRemotePlatformRequest(remotePlatformRequest);
		await registry.discoverRemoteTools();

		// Build the thread → event task → connector handle chain for Discord.
		const now = new Date().toISOString();
		const threadId = "remote-event-thread";
		const taskId = "remote-event-task";
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: "user-1",
				host_origin: siteId,
				title: "event",
				created_at: now,
				modified_at: now,
				last_message_at: now,
				deleted: 0,
				interface: "platform",
				summary: null,
			},
			siteId,
		);
		insertRow(
			db,
			"tasks",
			{
				id: taskId,
				type: "event",
				thread_id: threadId,
				status: "running",
				created_at: now,
				modified_at: now,
				deleted: 0,
				trigger_spec: "",
				payload: null,
				last_run_at: null,
				next_run_at: null,
				consecutive_failures: 0,
				alert_threshold: 3,
			},
			siteId,
		);
		insertRow(
			db,
			"connector_handles",
			{
				id: "remote-event-handle",
				task_id: taskId,
				server_name: "discord",
				event_name: "message.received",
				event_args: "{}",
				delivery_mode: "poll",
				created_at: now,
				modified_at: now,
				deleted: 0,
				cursor: null,
			},
			siteId,
		);

		const scoped = registry.getToolsForThread(threadId);
		expect(scoped.has("discord_list_channels")).toBe(true);
		expect(scoped.has("discord_send_message")).toBe(true);

		// The write tool is relay-backed and actually invocable.
		const send = scoped.get("discord_send_message");
		expect(send?.execute).toBeDefined();
		if (!send?.execute) throw new Error("unreachable");
		const result = await send.execute({ channel_id: "C1", content: "hi" });
		expect(result).toContain("sent");
	});
});
