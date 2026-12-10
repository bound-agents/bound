/**
 * MCP elicitation (#525): the Bound server broker, plus MCPClient capability
 * advertisement and `elicitation/create` routing, driven against a live
 * in-process McpServer over InMemoryTransport.
 */

import { describe, expect, it } from "bun:test";
import { type PendingMcpElicitation, TypedEventEmitter } from "@bound/shared";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MCPClient } from "../mcp-client";
import { McpElicitationBroker } from "../mcp-elicitation";

const formParams = {
	mode: "form" as const,
	message: "Pick a name",
	requestedSchema: {
		type: "object" as const,
		properties: {
			name: { type: "string" as const, minLength: 2 },
			count: { type: "integer" as const, minimum: 1 },
			ok: { type: "boolean" as const },
		},
		required: ["name"],
	},
};

function makeBroker(interactive = true, timeoutMs?: number) {
	const eventBus = new TypedEventEmitter();
	const events: Array<{ kind: string }> = [];
	eventBus.on("mcp:elicitation", (e) => events.push(e));
	const broker = new McpElicitationBroker({
		eventBus,
		hasInteractiveSurface: () => interactive,
		...(timeoutMs !== undefined && { timeoutMs }),
	});
	return { broker, events, eventBus };
}

async function flush(): Promise<void> {
	await new Promise((r) => setTimeout(r, 0));
}

describe("McpElicitationBroker", () => {
	it("declines immediately with no interactive surface", async () => {
		const { broker, events } = makeBroker(false);
		const result = await broker.handle({ serverName: "s", threadId: "t", params: formParams });
		expect(result).toEqual({ action: "decline" });
		expect(broker.list()).toEqual([]);
		expect(events).toEqual([]);
	});

	it("declines when the probe throws, and after setInteractiveSurfaceProbe swaps it", async () => {
		const { broker } = makeBroker(false);
		broker.setInteractiveSurfaceProbe(() => {
			throw new Error("boom");
		});
		expect(await broker.handle({ serverName: "s", params: formParams })).toEqual({
			action: "decline",
		});
		const seen: Array<string | undefined> = [];
		broker.setInteractiveSurfaceProbe((threadId) => {
			seen.push(threadId);
			return true;
		});
		const pending = broker.handle({ serverName: "s", threadId: "t1", params: formParams });
		expect(seen).toEqual(["t1"]);
		broker.cancelAll();
		expect(await pending).toEqual({ action: "cancel" });
	});

	it("queues a form elicitation, announces it, and resolves accept with validated content", async () => {
		const { broker, events } = makeBroker();
		const pending = broker.handle({ serverName: "srv", threadId: "t", params: formParams });
		const [view] = broker.list();
		expect(view).toMatchObject({
			serverName: "srv",
			threadId: "t",
			mode: "form",
			message: "Pick a name",
		} satisfies Partial<PendingMcpElicitation>);
		expect(broker.get(view?.id ?? "")).toBe(view);
		expect(events[0]?.kind).toBe("created");

		expect(broker.respond(view?.id ?? "", { action: "accept", content: { name: "x" } })).toEqual({
			ok: false,
			status: 400,
			error: "name: must be at least 2 characters",
		});
		expect(broker.respond(view?.id ?? "", { action: "accept", content: {} })).toMatchObject({
			ok: false,
		});
		expect(
			broker.respond(view?.id ?? "", {
				action: "accept",
				content: { name: "Ada", count: 3, ok: true, extra: "dropped" } as never,
			}),
		).toEqual({ ok: true });
		expect(await pending).toEqual({
			action: "accept",
			content: { name: "Ada", count: 3, ok: true },
		});
		expect(events.at(-1)).toEqual({ kind: "resolved", id: view?.id, action: "accept" } as never);
		expect(broker.list()).toEqual([]);
	});

	it("returns 404 for unknown ids and 400 for a bad action", async () => {
		const { broker } = makeBroker();
		expect(broker.respond("nope", { action: "decline" })).toMatchObject({ status: 404 });
		const pending = broker.handle({ serverName: "s", params: formParams });
		const id = broker.list()[0]?.id ?? "";
		expect(broker.respond(id, { action: "maybe" as never })).toMatchObject({ status: 400 });
		expect(broker.respond(id, { action: "decline" })).toEqual({ ok: true });
		expect(await pending).toEqual({ action: "decline" });
	});

	it("accepts url mode without content and carries url + elicitationId", async () => {
		const { broker } = makeBroker();
		const pending = broker.handle({
			serverName: "s",
			params: {
				mode: "url",
				message: "Sign in",
				url: "https://example.com/auth",
				elicitationId: "e1",
			},
		});
		const view = broker.list()[0];
		expect(view).toMatchObject({
			mode: "url",
			url: "https://example.com/auth",
			elicitationId: "e1",
			threadId: null,
		});
		broker.respond(view?.id ?? "", { action: "accept" });
		expect(await pending).toEqual({ action: "accept" });
	});

	it("cancels on timeout and on server abort", async () => {
		const { broker } = makeBroker(true, 5);
		expect(await broker.handle({ serverName: "s", params: formParams })).toEqual({
			action: "cancel",
		});
		const { broker: b2 } = makeBroker(true);
		const controller = new AbortController();
		const pending = b2.handle({ serverName: "s", params: formParams, signal: controller.signal });
		controller.abort();
		expect(await pending).toEqual({ action: "cancel" });
		expect(b2.list()).toEqual([]);
		const aborted = new AbortController();
		aborted.abort();
		expect(
			await b2.handle({ serverName: "s", params: formParams, signal: aborted.signal }),
		).toEqual({ action: "cancel" });
	});
});

async function connect(client: MCPClient, server: McpServer): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client; connected: boolean };
	await internals.client.connect(clientSide);
	internals.connected = true;
}

describe("MCPClient elicitation (#525)", () => {
	it("does not advertise elicitation without a handler", async () => {
		const server = new McpServer({ name: "f", version: "1.0.0" }, { capabilities: {} });
		const client = new MCPClient({ name: "s", transport: "stdio", command: "true" });
		await connect(client, server);
		expect(server.server.getClientCapabilities()?.elicitation).toBeUndefined();
		await client.disconnect();
	});

	it("advertises form + url and attributes a mid-call elicitation to the calling thread", async () => {
		const { broker } = makeBroker();
		const server = new McpServer({ name: "f", version: "1.0.0" }, { capabilities: {} });
		server.registerTool("ask", { inputSchema: z.object({}) }, async () => {
			const answer = await server.server.elicitInput(formParams);
			return { content: [{ type: "text", text: JSON.stringify(answer) }] };
		});
		const client = new MCPClient({
			name: "srv",
			transport: "stdio",
			command: "true",
			elicitationHandler: broker.handle,
		});
		await connect(client, server);
		expect(server.server.getClientCapabilities()?.elicitation).toMatchObject({
			form: {},
			url: {},
		});
		await client.listTools();
		const call = client.callTool("ask", {}, { threadId: "thread-1" });
		for (let i = 0; i < 50 && broker.list().length === 0; i++) await flush();
		const view = broker.list()[0];
		expect(view).toMatchObject({ serverName: "srv", threadId: "thread-1" });
		broker.respond(view?.id ?? "", { action: "accept", content: { name: "Ada" } });
		const result = await call;
		expect(result.content).toContain('"action":"accept"');
		expect(result.content).toContain('"name":"Ada"');
		await client.disconnect();
	});
});

describe("MCPClient server-to-client request middleware (#569)", () => {
	it("holds the session in flight while an elicitation is pending", async () => {
		const { broker } = makeBroker();
		const server = new McpServer({ name: "f", version: "1.0.0" }, { capabilities: {} });
		const client = new MCPClient({
			name: "srv",
			transport: "stdio",
			command: "true",
			elicitationHandler: broker.handle,
		});
		await connect(client, server);
		const internals = client as unknown as { inflight: number };
		const pending = server.server.elicitInput(formParams);
		for (let i = 0; i < 50 && broker.list().length === 0; i++) await flush();
		expect(internals.inflight).toBe(1);
		broker.respond(broker.list()[0]?.id ?? "", { action: "decline" });
		expect(await pending).toMatchObject({ action: "decline" });
		expect(internals.inflight).toBe(0);
		await client.disconnect();
	});

	it("logs a failing elicitation handler with its method and surfaces the error", async () => {
		const warnings: Array<{ message: string; data: Record<string, unknown> }> = [];
		const logger = {
			debug() {},
			info() {},
			error() {},
			warn(message: string, data: Record<string, unknown>) {
				warnings.push({ message, data });
			},
		};
		const server = new McpServer({ name: "f", version: "1.0.0" }, { capabilities: {} });
		const client = new MCPClient(
			{
				name: "srv",
				transport: "stdio",
				command: "true",
				elicitationHandler: async () => {
					throw new Error("broker exploded");
				},
			},
			{ logger: logger as never },
		);
		await connect(client, server);
		await expect(server.server.elicitInput(formParams)).rejects.toThrow("broker exploded");
		expect(warnings).toContainEqual({
			message: "[mcp] server-to-client request failed",
			data: { server: "srv", method: "elicitation/create", error: "broker exploded" },
		});
		expect((client as unknown as { inflight: number }).inflight).toBe(0);
		await client.disconnect();
	});
});
