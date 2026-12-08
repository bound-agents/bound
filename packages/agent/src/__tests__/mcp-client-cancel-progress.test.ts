/**
 * MCP request cancellation (`notifications/cancelled`) and progress
 * (`notifications/progress`) for MCPClient and the bridge command (#521).
 * Driven against a live in-process McpServer over InMemoryTransport so the
 * real SDK request/notification path runs.
 */

import { describe, expect, it } from "bun:test";
import type { CommandContext } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { generateMCPCommands } from "../mcp-bridge";
import { MCPClient, type McpProgressUpdate } from "../mcp-client";

type HandlerCtx = {
	mcpReq: {
		signal: AbortSignal;
		notify: (n: { method: string; params?: Record<string, unknown> }) => Promise<void>;
	};
};

interface Fixture {
	server: McpServer;
	/** Resolves with the abort reason when the server sees the request cancelled. */
	cancelled: Promise<unknown>;
	/** `_meta` of the most recent request the server received. */
	lastMeta: () => Record<string, unknown> | undefined;
	/** Set to release a blocked handler. */
	release: () => void;
}

/**
 * A server whose `tools/call`, `resources/read`, and `prompts/get` handlers
 * emit two progress notifications (when the client sent a progressToken) and
 * then block until released or cancelled.
 */
function makeFixture(): Fixture {
	const server = new McpServer(
		{ name: "fixture", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {}, prompts: {} } },
	);
	let resolveCancelled: (reason: unknown) => void = () => {};
	const cancelled = new Promise<unknown>((r) => {
		resolveCancelled = r;
	});
	let meta: Record<string, unknown> | undefined;
	let releaseFn: () => void = () => {};
	const released = new Promise<void>((r) => {
		releaseFn = r;
	});

	const block = async (
		request: { params?: Record<string, unknown> },
		ctx: HandlerCtx,
	): Promise<void> => {
		meta = request.params?._meta as Record<string, unknown> | undefined;
		const token = meta?.progressToken;
		if (token !== undefined) {
			await ctx.mcpReq.notify({
				method: "notifications/progress",
				params: { progressToken: token, progress: 1, total: 3, message: "step one" },
			});
			await ctx.mcpReq.notify({
				method: "notifications/progress",
				params: { progressToken: token, progress: 2 },
			});
		}
		await new Promise<void>((resolve) => {
			if (ctx.mcpReq.signal.aborted) {
				resolveCancelled(ctx.mcpReq.signal.reason);
				resolve();
				return;
			}
			ctx.mcpReq.signal.addEventListener(
				"abort",
				() => {
					resolveCancelled(ctx.mcpReq.signal.reason);
					resolve();
				},
				{ once: true },
			);
			void released.then(resolve);
		});
	};

	const s = server.server as unknown as {
		setRequestHandler: (
			method: string,
			handler: (request: { params?: Record<string, unknown> }, ctx: HandlerCtx) => unknown,
		) => void;
	};
	s.setRequestHandler("tools/list", async () => ({
		tools: [{ name: "slow", inputSchema: { type: "object" } }],
	}));
	s.setRequestHandler("tools/call", async (request, ctx) => {
		await block(request, ctx);
		return { content: [{ type: "text", text: "done" }] };
	});
	s.setRequestHandler("resources/read", async (request, ctx) => {
		await block(request, ctx);
		return { contents: [{ uri: "x://y", text: "body" }] };
	});
	s.setRequestHandler("prompts/get", async (request, ctx) => {
		await block(request, ctx);
		return { messages: [{ role: "user", content: { type: "text", text: "hi" } }] };
	});

	return { server, cancelled, lastMeta: () => meta, release: () => releaseFn() };
}

async function connect(client: MCPClient, server: McpServer): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client; connected: boolean };
	await internals.client.connect(clientSide);
	internals.connected = true;
}

async function connected(): Promise<{ client: MCPClient; fx: Fixture }> {
	const fx = makeFixture();
	const client = new MCPClient({ name: "srv", transport: "stdio", command: "true" });
	await connect(client, fx.server);
	return { client, fx };
}

function withTimeout<T>(p: Promise<T>, ms = 2000): Promise<T> {
	return Promise.race([
		p,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
	]);
}

describe("MCPClient cancellation (#521)", () => {
	it("aborting callTool rejects locally and sends notifications/cancelled upstream", async () => {
		const { client, fx } = await connected();
		const controller = new AbortController();
		const call = client.callTool("slow", {}, { signal: controller.signal });
		await new Promise((r) => setTimeout(r, 20));
		controller.abort("user cancelled");
		await expect(call).rejects.toThrow();
		// The server-side handler signal fires only on a received notifications/cancelled.
		const reason = await withTimeout(fx.cancelled);
		expect(String(reason)).toContain("user cancelled");
		await fx.server.close();
	});

	it("an already-aborted signal never reaches the server handler", async () => {
		const { client, fx } = await connected();
		const call = client.callTool("slow", {}, { signal: AbortSignal.abort("early") });
		await expect(call).rejects.toThrow();
		expect(fx.lastMeta()).toBeUndefined();
		await fx.server.close();
	});

	it("aborting readResource cancels upstream", async () => {
		const { client, fx } = await connected();
		const controller = new AbortController();
		const read = client.readResource("x://y", { signal: controller.signal });
		await new Promise((r) => setTimeout(r, 20));
		controller.abort("stop read");
		await expect(read).rejects.toThrow();
		expect(String(await withTimeout(fx.cancelled))).toContain("stop read");
		await fx.server.close();
	});

	it("aborting invokePrompt cancels upstream", async () => {
		const { client, fx } = await connected();
		const controller = new AbortController();
		const prompt = client.invokePrompt("p", {}, { signal: controller.signal });
		await new Promise((r) => setTimeout(r, 20));
		controller.abort("stop prompt");
		await expect(prompt).rejects.toThrow();
		expect(String(await withTimeout(fx.cancelled))).toContain("stop prompt");
		await fx.server.close();
	});

	it("calls without options complete normally and send no progressToken", async () => {
		const { client, fx } = await connected();
		const call = client.callTool("slow", {});
		await new Promise((r) => setTimeout(r, 20));
		fx.release();
		const result = await call;
		expect(result.content).toBe("done");
		expect(fx.lastMeta()?.progressToken).toBeUndefined();
		await fx.server.close();
	});
});

describe("MCPClient progress (#521)", () => {
	it("attaches a progressToken and forwards notifications/progress to onProgress", async () => {
		const { client, fx } = await connected();
		const updates: McpProgressUpdate[] = [];
		const call = client.callTool("slow", {}, { onProgress: (u) => updates.push(u) });
		for (let i = 0; i < 100 && updates.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		fx.release();
		await call;
		expect(fx.lastMeta()?.progressToken).toBeDefined();
		expect(updates).toEqual([{ progress: 1, total: 3, message: "step one" }, { progress: 2 }]);
		await fx.server.close();
	});
});

describe("MCP bridge command cancellation + progress (#521)", () => {
	function makeCtx(eventBus: TypedEventEmitter, signal?: AbortSignal): CommandContext {
		return {
			db: {} as never,
			siteId: "site",
			eventBus,
			logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
			threadId: "thread-1",
			...(signal && { signal }),
		};
	}

	async function bridgeCommand(client: MCPClient) {
		const { commands } = await generateMCPCommands(new Map([["srv", client]]));
		const cmd = commands.find((c) => c.name === "srv");
		if (!cmd) throw new Error("no srv command");
		return cmd;
	}

	it("emits mcp:progress events for the invoking thread", async () => {
		const { client, fx } = await connected();
		const cmd = await bridgeCommand(client);
		const eventBus = new TypedEventEmitter();
		const events: unknown[] = [];
		eventBus.on("mcp:progress", (e) => events.push(e));
		const run = cmd.handler({ subcommand: "slow" }, makeCtx(eventBus));
		for (let i = 0; i < 100 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		fx.release();
		const result = await run;
		expect(result.exitCode).toBe(0);
		expect(events).toEqual([
			{
				thread_id: "thread-1",
				server: "srv",
				tool: "slow",
				progress: 1,
				total: 3,
				message: "step one",
			},
			{ thread_id: "thread-1", server: "srv", tool: "slow", progress: 2 },
		]);
		await fx.server.close();
	});

	it("the command context's abort signal cancels the upstream tool call", async () => {
		const { client, fx } = await connected();
		const cmd = await bridgeCommand(client);
		const controller = new AbortController();
		const run = cmd.handler(
			{ subcommand: "slow" },
			makeCtx(new TypedEventEmitter(), controller.signal),
		);
		await new Promise((r) => setTimeout(r, 20));
		controller.abort("guest killed");
		const result = await run;
		expect(result.exitCode).not.toBe(0);
		expect(String(await withTimeout(fx.cancelled))).toContain("guest killed");
		await fx.server.close();
	});
});
