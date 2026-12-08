/**
 * MCPClient coverage for resource templates + unsubscribe (#519), tool
 * outputSchema / structuredContent (#520), and prompt list_changed, prompt
 * media, and completion/complete (#522). Driven against a live in-process
 * McpServer over InMemoryTransport so the real SDK request/response path runs.
 */

import { describe, expect, it } from "bun:test";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { MCPClient } from "../mcp-client";

const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type LogCall = { level: string; message: string; fields: Record<string, unknown> };

function recordingLogger() {
	const calls: LogCall[] = [];
	const rec = (level: string) => (message: string, fields: Record<string, unknown>) =>
		calls.push({ level, message, fields });
	return {
		calls,
		logger: {
			debug: rec("debug"),
			info: rec("info"),
			warn: rec("warn"),
			error: rec("error"),
		} as never,
	};
}

/** Connect the MCPClient's own SDK client to an in-process server and mark it connected. */
async function connect(client: MCPClient, server: McpServer): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client; connected: boolean };
	await internals.client.connect(clientSide);
	internals.connected = true;
}

function makeServer(capabilities: Record<string, unknown>): McpServer {
	return new McpServer({ name: "fixture", version: "1.0.0" }, { capabilities });
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 50 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("resources/templates/list (#519)", () => {
	it("walks every template page via nextCursor", async () => {
		const server = makeServer({ resources: {} });
		const cursors: Array<string | undefined> = [];
		server.server.setRequestHandler("resources/templates/list", async (request) => {
			const cursor = (request.params as { cursor?: string } | undefined)?.cursor;
			cursors.push(cursor);
			if (!cursor) {
				return {
					resourceTemplates: [{ uriTemplate: "logs://{date}", name: "logs" }],
					nextCursor: "p2",
				};
			}
			return { resourceTemplates: [{ uriTemplate: "user://{id}/profile", name: "profile" }] };
		});
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		const listing = await client.listResourceTemplatesWithStatus();
		expect(listing.truncated).toBe(false);
		expect(listing.items.map((t) => t.uriTemplate)).toEqual([
			"logs://{date}",
			"user://{id}/profile",
		]);
		expect(cursors).toContain("p2");
		await server.close();
	});

	it("throws when not connected", async () => {
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await expect(client.listResourceTemplates()).rejects.toThrow("not connected");
		await expect(client.unsubscribeResource("x://y")).rejects.toThrow("not connected");
		await expect(
			client.complete({ type: "ref/prompt", name: "p" }, { name: "a", value: "" }),
		).rejects.toThrow("not connected");
	});
});

describe("resources/unsubscribe (#519)", () => {
	it("unsubscribes explicitly and releases remaining subscriptions on disconnect", async () => {
		const server = makeServer({ resources: { subscribe: true } });
		const subscribed: string[] = [];
		const unsubscribed: string[] = [];
		server.server.setRequestHandler("resources/subscribe", async (request) => {
			subscribed.push((request.params as { uri: string }).uri);
			return {};
		});
		server.server.setRequestHandler("resources/unsubscribe", async (request) => {
			unsubscribed.push((request.params as { uri: string }).uri);
			return {};
		});
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		await client.subscribeResource("mem://a");
		await client.subscribeResource("mem://b");
		await client.unsubscribeResource("mem://a");
		expect(unsubscribed).toEqual(["mem://a"]);
		await client.disconnect();
		expect(subscribed).toEqual(["mem://a", "mem://b"]);
		expect(unsubscribed).toEqual(["mem://a", "mem://b"]);
		expect(client.isConnected()).toBe(false);
	});
});

describe("tool outputSchema + structuredContent (#520)", () => {
	const outputSchema = {
		type: "object",
		properties: { temperature: { type: "number" } },
		required: ["temperature"],
	};

	function weatherServer(structuredContent: unknown, text = "sunny"): McpServer {
		const server = makeServer({ tools: {} });
		server.server.setRequestHandler("tools/list", async () => ({
			tools: [
				{
					name: "weather",
					title: "Weather",
					inputSchema: { type: "object" },
					outputSchema,
					annotations: { readOnlyHint: true, openWorldHint: true },
				},
			],
		}));
		server.server.setRequestHandler("tools/call", async () => ({
			content: [{ type: "text", text }],
			...(structuredContent === undefined ? {} : { structuredContent }),
		}));
		return server;
	}

	it("delivers a conforming payload with no schema annotation", async () => {
		const server = weatherServer({ temperature: 21 });
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		const [tool] = await client.listTools();
		expect(tool?.outputSchema).toEqual(outputSchema);
		const result = await client.callTool("weather", {});
		expect(result.outputSchemaError).toBeUndefined();
		expect(result.structuredContent).toEqual({ temperature: 21 });
		expect(result.content).toBe('sunny\n\nStructured content:\n{"temperature":21}');
		await server.close();
	});

	it("keeps a mismatching payload, annotates content, and logs the mismatch", async () => {
		const rec = recordingLogger();
		const server = weatherServer({ temperature: "warm" });
		const client = new MCPClient(
			{ name: "srv", transport: "stdio", command: "true" },
			{ logger: rec.logger },
		);
		await connect(client, server);
		await client.listTools();
		const result = await client.callTool("weather", {});
		expect(result.structuredContent).toEqual({ temperature: "warm" });
		expect(result.outputSchemaError).toBeDefined();
		expect(result.content).toContain('Structured content:\n{"temperature":"warm"}');
		expect(result.content).toContain("[structuredContent does not match the tool's outputSchema:");
		expect(rec.calls.some((c) => c.level === "warn" && c.fields.tool === "weather")).toBe(true);
		await server.close();
	});

	it("annotates a declared outputSchema with no structuredContent instead of throwing", async () => {
		const server = weatherServer(undefined);
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		await client.listTools();
		const result = await client.callTool("weather", {});
		expect(result.content).toContain("sunny");
		expect(result.outputSchemaError).toBe(
			"tool declares an outputSchema but returned no structuredContent",
		);
		await server.close();
	});

	it("does not duplicate structuredContent already mirrored as JSON text", async () => {
		const server = weatherServer({ temperature: 21 }, '{"temperature":21}');
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		await client.listTools();
		const result = await client.callTool("weather", {});
		expect(result.content).toBe('{"temperature":21}');
		await server.close();
	});
});

describe("prompts (#522)", () => {
	it("dispatches notifications/prompts/list_changed to listeners", async () => {
		const server = makeServer({ prompts: { listChanged: true } });
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		let fired = 0;
		const off = client.onPromptsListChanged(() => fired++);
		client.onPromptsListChanged(() => {
			throw new Error("listener failure must not stop dispatch");
		});
		await server.server.notification({ method: "notifications/prompts/list_changed" });
		await waitFor(() => fired > 0);
		expect(fired).toBe(1);
		off();
		await server.server.notification({ method: "notifications/prompts/list_changed" });
		await new Promise((r) => setTimeout(r, 20));
		expect(fired).toBe(1);
		await server.close();
	});

	it("preserves image, audio, and binary resource blocks from prompts/get", async () => {
		const server = makeServer({ prompts: {} });
		server.server.setRequestHandler("prompts/get", async () => ({
			messages: [
				{ role: "user", content: { type: "text", text: "look at this" } },
				{ role: "user", content: { type: "image", data: PNG_B64, mimeType: "image/png" } },
				{ role: "user", content: { type: "audio", data: "AAAA", mimeType: "audio/wav" } },
				{
					role: "user",
					content: {
						type: "resource",
						resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob: "JVBERg==" },
					},
				},
			],
		}));
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		const result = await client.invokePrompt("p", {});
		expect(result.messages.map((m) => m.content)).toEqual([
			"look at this",
			"[image attached: image/png]",
			"[audio attached: audio/wav]",
			"[resource attached: application/pdf]",
		]);
		expect(result.images).toEqual([{ media_type: "image/png", data: PNG_B64 }]);
		expect(result.documents).toEqual([
			{ media_type: "audio/wav", data: "AAAA" },
			{ media_type: "application/pdf", data: "JVBERg==", uri: "file:///a.pdf" },
		]);
		await server.close();
	});
});

describe("completion/complete (#522)", () => {
	it("sends ref, argument, and context and returns values with paging metadata", async () => {
		const server = makeServer({ prompts: {}, completions: {} });
		const seen: unknown[] = [];
		server.server.setRequestHandler("completion/complete", async (request) => {
			seen.push(request.params);
			return { completion: { values: ["alpha", "alpine"], total: 5, hasMore: true } };
		});
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		const result = await client.complete(
			{ type: "ref/prompt", name: "greet" },
			{ name: "who", value: "al" },
			{ lang: "en" },
		);
		expect(result).toEqual({ values: ["alpha", "alpine"], total: 5, hasMore: true });
		expect(seen[0]).toMatchObject({
			ref: { type: "ref/prompt", name: "greet" },
			argument: { name: "who", value: "al" },
			context: { arguments: { lang: "en" } },
		});
		await server.close();
	});

	it("refuses servers that do not advertise completions", async () => {
		const server = makeServer({ prompts: {} });
		const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
		await connect(client, server);
		await expect(
			client.complete({ type: "ref/resource", uri: "logs://{date}" }, { name: "date", value: "" }),
		).rejects.toThrow("does not advertise completions");
		await server.close();
	});
});
