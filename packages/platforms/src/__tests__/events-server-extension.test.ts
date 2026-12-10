import { describe, expect, it } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
	EVENTS_EXTENSION_ID,
	eventsClientExtension,
	eventsListResultSchema,
	eventsPollResultSchema,
	eventsServerExtension,
	PLATFORM_MCP_PROTOCOL_VERSION,
	serverAdvertisesEvents,
} from "../events-protocol.js";

const descriptors = [{ name: "message_received", delivery: ["poll" as const], inputSchema: {} }];

async function connect(server: McpServer) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client(
		{ name: "test", version: "1.0.0" },
		{
			capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } },
			versionNegotiation: { mode: { pin: PLATFORM_MCP_PROTOCOL_VERSION } },
		},
	);
	const handle = serveStdio(() => server, { transport: serverTransport, legacy: "reject" });
	await client.connect(clientTransport);
	return {
		client,
		close: async () => {
			await client.close();
			await handle.close();
		},
	};
}

describe("eventsServerExtension", () => {
	it("advertises the Events capability and serves events/list and events/poll", async () => {
		const polls: unknown[] = [];
		const server = new McpServer(
			{ name: "x", version: "1.0.0" },
			{
				extensions: [
					eventsServerExtension({
						descriptors,
						stream: async () => ({ resultType: "complete" }),
						poll: async (params) => {
							polls.push(params.name);
							return {
								resultType: "complete",
								events: [],
								cursor: "0",
								truncated: false,
								hasMore: false,
								nextPollMs: 2000,
							};
						},
					}),
				],
			},
		);
		const { client, close } = await connect(server);
		try {
			expect(serverAdvertisesEvents(client)).toBe(true);
			const list = await client.request(
				{ method: "events/list", params: {} },
				eventsListResultSchema,
			);
			expect(list.events.map((e) => e.name)).toEqual(["message_received"]);
			const poll = await client.request(
				{ method: "events/poll", params: { name: "message_received", cursor: null } },
				eventsPollResultSchema,
			);
			expect(poll.events).toEqual([]);
			expect(polls).toEqual(["message_received"]);
		} finally {
			await close();
		}
	});

	it("owns the capability entry: a hand-written duplicate fails construction", () => {
		expect(
			() =>
				new McpServer(
					{ name: "x", version: "1.0.0" },
					{
						capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } },
						extensions: [
							eventsServerExtension({
								descriptors,
								stream: async () => ({ resultType: "complete" }),
								poll: async () => ({ resultType: "complete", events: [] }),
							}),
						],
					},
				),
		).toThrow();
	});
});

describe("eventsClientExtension", () => {
	it("advertises the client's Events capability on the wire", async () => {
		const server = new McpServer({ name: "x", version: "1.0.0" });
		server.registerTool("probe", { description: "probe" }, async () => ({ content: [] }));
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const sent: string[] = [];
		const send = clientTransport.send.bind(clientTransport);
		clientTransport.send = (message, options) => {
			sent.push(JSON.stringify(message));
			return send(message, options);
		};
		const client = new Client(
			{ name: "test", version: "1.0.0" },
			{
				extensions: [eventsClientExtension()],
				versionNegotiation: { mode: { pin: PLATFORM_MCP_PROTOCOL_VERSION } },
			},
		);
		const handle = serveStdio(() => server, { transport: serverTransport, legacy: "reject" });
		await client.connect(clientTransport);
		try {
			await client.callTool({ name: "probe", arguments: {} });
			// 2026-07-28 carries client capabilities in every request's envelope.
			const call = sent.find((m) => m.includes('"tools/call"'));
			expect(call).toContain(`"extensions":{"${EVENTS_EXTENSION_ID}":{}}`);
		} finally {
			await client.close();
			await handle.close();
		}
	});

	it("owns the capability entry: a hand-written duplicate fails construction", () => {
		expect(
			() =>
				new Client(
					{ name: "test", version: "1.0.0" },
					{
						capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } },
						extensions: [eventsClientExtension()],
					},
				),
		).toThrow();
	});
});
