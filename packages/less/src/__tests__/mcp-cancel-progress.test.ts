/**
 * boundless MCP request cancellation (`notifications/cancelled`) and progress
 * (`notifications/progress`) through proxyToolCall and the tool registry
 * handler (#521). Driven against a live in-process McpServer over
 * InMemoryTransport so the real SDK request/notification path runs.
 */

import { describe, expect, it } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpServerManager } from "../mcp/manager";
import { formatMcpProgress, proxyToolCall } from "../mcp/proxy";

type HandlerCtx = {
	mcpReq: {
		signal: AbortSignal;
		notify: (n: { method: string; params?: Record<string, unknown> }) => Promise<void>;
	};
};

async function fixture() {
	const server = new McpServer(
		{ name: "fixture", version: "1.0.0" },
		{ capabilities: { tools: {} } },
	);
	let resolveCancelled: (reason: unknown) => void = () => {};
	const cancelled = new Promise<unknown>((r) => {
		resolveCancelled = r;
	});
	let releaseFn: () => void = () => {};
	const released = new Promise<void>((r) => {
		releaseFn = r;
	});
	let meta: Record<string, unknown> | undefined;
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
		meta = request.params?._meta as Record<string, unknown> | undefined;
		const token = meta?.progressToken;
		if (token !== undefined) {
			await ctx.mcpReq.notify({
				method: "notifications/progress",
				params: { progressToken: token, progress: 1, total: 4, message: "indexing" },
			});
			await ctx.mcpReq.notify({
				method: "notifications/progress",
				params: { progressToken: token, progress: 2 },
			});
		}
		await new Promise<void>((resolve) => {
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
		return { content: [{ type: "text", text: "done" }] };
	});

	const client = new Client({ name: "boundless-test", version: "1.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	await client.connect(clientSide);
	const manager = {
		getTaskRunner: () => undefined,
		getServerStates: () => new Map(),
		getClient: () => client,
	} as unknown as McpServerManager;
	return {
		server,
		manager,
		cancelled,
		release: () => releaseFn(),
		lastMeta: () => meta,
	};
}

const mapping = { serverName: "srv", toolName: "slow" };

function withTimeout<T>(p: Promise<T>, ms = 2000): Promise<T> {
	return Promise.race([
		p,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
	]);
}

describe("formatMcpProgress (#521)", () => {
	it("renders counter, total, and message", () => {
		expect(formatMcpProgress({ progress: 3, total: 10, message: "indexing" })).toBe(
			"[3/10] indexing",
		);
		expect(formatMcpProgress({ progress: 3, total: 10 })).toBe("[3/10]");
		expect(formatMcpProgress({ progress: 0.5 })).toBe("[0.5]");
		expect(formatMcpProgress({ progress: 2, message: "working" })).toBe("[2] working");
	});
});

describe("proxyToolCall cancellation (#521)", () => {
	it("aborting the signal returns an error result and sends notifications/cancelled", async () => {
		const fx = await fixture();
		const controller = new AbortController();
		const call = proxyToolCall(fx.manager, mapping, {}, "host", { signal: controller.signal });
		await new Promise((r) => setTimeout(r, 20));
		controller.abort("user pressed esc");
		const result = await call;
		expect(result.isError).toBe(true);
		expect(String(await withTimeout(fx.cancelled))).toContain("user pressed esc");
		await fx.server.close();
	});

	it("an unaborted call without options completes and sends no progressToken", async () => {
		const fx = await fixture();
		const call = proxyToolCall(fx.manager, mapping, {}, "host");
		await new Promise((r) => setTimeout(r, 20));
		fx.release();
		const result = await call;
		expect(result.isError).toBeUndefined();
		expect(result.content.at(-1)).toEqual({ type: "text", text: "done" });
		expect(fx.lastMeta()?.progressToken).toBeUndefined();
		await fx.server.close();
	});
});

describe("proxyToolCall progress (#521)", () => {
	it("attaches a progressToken and forwards formatted progress lines", async () => {
		const fx = await fixture();
		const lines: string[] = [];
		const call = proxyToolCall(fx.manager, mapping, {}, "host", {
			onProgress: (line) => lines.push(line),
		});
		for (let i = 0; i < 100 && lines.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		fx.release();
		await call;
		expect(fx.lastMeta()?.progressToken).toBeDefined();
		expect(lines).toEqual(["[1/4] indexing", "[2]"]);
		await fx.server.close();
	});
});

describe("registry MCP handler wiring (#521)", () => {
	it("forwards the handler signal and context.onProgress into the SDK call", async () => {
		const { buildToolSet } = await import("../tools/registry");
		let seen: { signal?: AbortSignal; onprogress?: unknown; resetTimeoutOnProgress?: boolean } = {};
		const client = {
			callTool: async (_req: unknown, opts: typeof seen) => {
				seen = opts;
				(opts.onprogress as (p: { progress: number; total?: number }) => void)({
					progress: 5,
					total: 10,
				});
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const manager = {
			getTaskRunner: () => undefined,
			getServerStates: () => new Map(),
			getClient: () => client,
		} as unknown as McpServerManager;
		const mcpTools = new Map([
			[
				"srv",
				{
					tools: [{ name: "slow", inputSchema: { type: "object" as const } }],
					config: { transport: "stdio" as const, name: "srv", command: "echo", enabled: true },
				},
			],
		]);
		const { handlers } = buildToolSet({ hostname: "localhost", mcpTools, mcpManager: manager });
		const handler = handlers.get("boundless_mcp_srv_slow");
		if (!handler) throw new Error("missing handler");
		const controller = new AbortController();
		const lines: string[] = [];
		const result = await handler({}, controller.signal, "/", {
			onProgress: (line) => lines.push(line),
		});
		expect(result.isError).toBeUndefined();
		expect(seen.signal).toBe(controller.signal);
		expect(seen.resetTimeoutOnProgress).toBe(true);
		expect(lines).toEqual(["[5/10]"]);
	});
});
