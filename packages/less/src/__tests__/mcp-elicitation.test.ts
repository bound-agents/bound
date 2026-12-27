/**
 * boundless MCP elicitation (#525): the queue, the manager's capability
 * advertisement + headless decline, driven against an in-process McpServer.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import { declineElicitation, ElicitationQueue } from "../mcp/elicitation";
import { McpServerManager } from "../mcp/manager";

const formParams = {
	mode: "form" as const,
	message: "Name?",
	requestedSchema: {
		type: "object" as const,
		properties: { name: { type: "string" as const } },
		required: ["name"],
	},
};

const config: McpServerConfig = {
	name: "fixture",
	transport: "stdio",
	command: "true",
	enabled: true,
};

async function attach(manager: McpServerManager): Promise<McpServer> {
	const internals = manager as unknown as { createClient(c: McpServerConfig): Client };
	const server = new McpServer({ name: "fixture", version: "1.0.0" }, { capabilities: {} });
	const client = internals.createClient(config);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	await client.connect(clientSide);
	return server;
}

const loggers: Array<{ log: AppLogger; dir: string }> = [];

afterEach(() => {
	for (const { log, dir } of loggers.splice(0)) {
		log.close();
		cleanupTmpDirSync(dir);
	}
});

function logger(): AppLogger {
	const dir = join(tmpdir(), `boundless-elicit-${randomBytes(4).toString("hex")}`);
	const log = new AppLogger(dir);
	loggers.push({ log, dir });
	return log;
}

describe("ElicitationQueue", () => {
	it("queues FIFO, notifies, validates form accepts, and settles", async () => {
		const queue = new ElicitationQueue();
		let notified = 0;
		const unsubscribe = queue.subscribe(() => {
			notified++;
		});
		queue.subscribe(() => {
			throw new Error("listener failures are swallowed");
		});
		const first = queue.handle({ serverName: "a", params: formParams });
		const second = queue.handle({
			serverName: "b",
			params: { mode: "url", message: "Go", url: "https://example.com", elicitationId: "e" },
		});
		const head = queue.current();
		expect(head).toMatchObject({ serverName: "a", mode: "form", message: "Name?" });
		expect(queue.respond(head?.id ?? 0, "accept", {})).toEqual({
			ok: false,
			error: "name: required",
		});
		expect(queue.respond(head?.id ?? 0, "accept", { name: "Ada" })).toEqual({ ok: true });
		expect(await first).toEqual({ action: "accept", content: { name: "Ada" } });
		expect(queue.current()).toMatchObject({ mode: "url", url: "https://example.com" });
		expect(queue.respond(999, "decline")).toEqual({ ok: false, error: "elicitation not found" });
		queue.respond(queue.current()?.id ?? 0, "accept");
		expect(await second).toEqual({ action: "accept" });
		expect(queue.current()).toBeNull();
		expect(notified).toBe(4);
		unsubscribe();
	});

	it("cancels on abort, on an already-aborted signal, and on cancelAll", async () => {
		const queue = new ElicitationQueue();
		const controller = new AbortController();
		const aborted = queue.handle({
			serverName: "a",
			params: formParams,
			signal: controller.signal,
		});
		controller.abort();
		expect(await aborted).toEqual({ action: "cancel" });
		const pre = new AbortController();
		pre.abort();
		expect(await queue.handle({ serverName: "a", params: formParams, signal: pre.signal })).toEqual(
			{ action: "cancel" },
		);
		const pending = queue.handle({ serverName: "a", params: formParams });
		queue.cancelAll();
		expect(await pending).toEqual({ action: "cancel" });
	});

	it("declineElicitation always declines", async () => {
		expect(await declineElicitation({ serverName: "a", params: formParams })).toEqual({
			action: "decline",
		});
	});
});

describe("McpServerManager elicitation (#525)", () => {
	it("advertises form + url and declines by default (headless)", async () => {
		const manager = new McpServerManager(logger());
		const server = await attach(manager);
		expect(server.server.getClientCapabilities()?.elicitation).toMatchObject({ form: {}, url: {} });
		expect(await server.server.elicitInput(formParams)).toEqual({ action: "decline" });
	});

	it("routes elicitation/create to the injected handler", async () => {
		const queue = new ElicitationQueue();
		const manager = new McpServerManager(logger(), { elicitationHandler: queue.handle });
		const server = await attach(manager);
		const answer = server.server.elicitInput(formParams);
		for (let i = 0; i < 50 && !queue.current(); i++) await new Promise((r) => setTimeout(r, 5));
		expect(queue.current()?.serverName).toBe("fixture");
		queue.respond(queue.current()?.id ?? 0, "accept", { name: "Ada" });
		expect(await answer).toEqual({ action: "accept", content: { name: "Ada" } });
	});
});

describe("McpServerManager server-to-client request middleware (#569)", () => {
	it("logs a failing elicitation handler with its method and surfaces the error", async () => {
		const log = logger();
		const warnings: Array<{ event: string; data: unknown }> = [];
		log.warn = ((event: string, data: unknown) => {
			warnings.push({ event, data });
		}) as typeof log.warn;
		const manager = new McpServerManager(log, {
			elicitationHandler: async () => {
				throw new Error("queue exploded");
			},
		});
		const server = await attach(manager);
		await expect(server.server.elicitInput(formParams)).rejects.toThrow("queue exploded");
		expect(warnings).toContainEqual({
			event: "mcp_server_request_failed",
			data: { serverName: "fixture", method: "elicitation/create", error: "queue exploded" },
		});
	});

	it("passes successful roots/list answers through untouched", async () => {
		const log = logger();
		const warnings: unknown[] = [];
		log.warn = ((...args: unknown[]) => {
			warnings.push(args);
		}) as typeof log.warn;
		const manager = new McpServerManager(log);
		const server = await attach(manager);
		const { roots } = await server.server.listRoots();
		expect(Array.isArray(roots)).toBe(true);
		expect(warnings).toEqual([]);
	});
});
