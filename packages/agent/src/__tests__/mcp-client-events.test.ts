/**
 * MCPClient Events extension (SEP-3415, #517): capability declaration,
 * server-side detection, notification forwarding, and the SDK accessor the
 * platform registry drives `events/*` requests through.
 */

import { describe, expect, it } from "bun:test";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MCPClient } from "../mcp-client";

const EVENTS = "io.modelcontextprotocol/events";

async function connect(client: MCPClient, server: Server): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client; connected: boolean };
	await internals.client.connect(clientSide);
	internals.connected = true;
}

function newClient(): MCPClient {
	return new MCPClient({ name: "ext", transport: "stdio", command: "unused" });
}

describe("MCPClient Events extension (#517)", () => {
	it("declares io.modelcontextprotocol/events in its client capabilities", async () => {
		const server = new Server({ name: "s", version: "1" }, { capabilities: {} });
		const client = newClient();
		await connect(client, server);
		expect(server.getClientCapabilities()?.extensions?.[EVENTS]).toBeDefined();
	});

	it("supportsEvents() reflects what the server advertises", async () => {
		const plain = newClient();
		expect(plain.supportsEvents()).toBe(false);
		await connect(plain, new Server({ name: "s", version: "1" }, { capabilities: {} }));
		expect(plain.supportsEvents()).toBe(false);

		const evented = newClient();
		await connect(
			evented,
			new Server({ name: "s", version: "1" }, { capabilities: { extensions: { [EVENTS]: {} } } }),
		);
		expect(evented.supportsEvents()).toBe(true);
	});

	it("getSdkClient() is undefined until connected and then runs events/list", async () => {
		const server = new Server(
			{ name: "s", version: "1" },
			{ capabilities: { extensions: { [EVENTS]: {} } } },
		);
		server.setRequestHandler("events/list", { params: z.object({}).passthrough() }, async () => ({
			resultType: "complete",
			events: [{ name: "issue.opened", delivery: ["push"] }],
		}));
		const client = newClient();
		expect(client.getSdkClient()).toBeUndefined();
		await connect(client, server);
		const result = (await client
			.getSdkClient()
			?.request({ method: "events/list", params: {} }, z.object({}).passthrough())) as {
			events: Array<{ name: string }>;
		};
		expect(result.events[0]?.name).toBe("issue.opened");
	});

	it("forwards notifications/events/* to listeners until unsubscribed", async () => {
		const server = new Server(
			{ name: "s", version: "1" },
			{ capabilities: { extensions: { [EVENTS]: {} } } },
		);
		const client = newClient();
		const seen: Array<{ method: string; params: unknown }> = [];
		const off = client.onEventsNotification((method, params) => seen.push({ method, params }));
		client.onEventsNotification(() => {
			throw new Error("a broken listener must not starve the others");
		});
		await connect(client, server);
		await server.notification({
			method: "notifications/events/heartbeat",
			params: { cursor: "c1", _meta: { "io.modelcontextprotocol/subscriptionId": 7 } },
		});
		for (let i = 0; i < 50 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
		expect(seen).toHaveLength(1);
		expect(seen[0]?.method).toBe("notifications/events/heartbeat");
		expect((seen[0]?.params as { cursor: string }).cursor).toBe("c1");

		off();
		await server.notification({
			method: "notifications/events/heartbeat",
			params: { cursor: "c2" },
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(seen).toHaveLength(1);
	});
});
