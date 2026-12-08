/**
 * MCP Tasks (#516) on the Bound server MCP client: task-backed tool calls,
 * status forwarding, cancel-on-abort, detach-on-disconnect + resume, and the
 * cluster_config reference store.
 */

import { describe, expect, it } from "bun:test";
import { applySchema, createDatabase, listClusterConfigEntriesByPrefix } from "@bound/core";
import type { CommandContext } from "@bound/sandbox";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import type { Client } from "@modelcontextprotocol/client";
import { formatMcpTaskRefs, generateMCPCommands } from "../mcp-bridge";
import { MCPClient, type MCPServerConfig } from "../mcp-client";
import {
	createClusterConfigMcpTaskRefStore,
	createInMemoryMcpTaskRefStore,
	formatMcpTaskStatus,
	type McpTaskRef,
	type McpTaskRefStore,
	McpTaskRunner,
	parseMcpTaskRef,
} from "../mcp-tasks";
import { type FakeTasksServerOptions, startFakeTasksServer } from "./fake-tasks-server";

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const CONFIG: MCPServerConfig = { name: "srv", transport: "stdio", command: "fake-server" };

/** Connect an MCPClient to the fake server the way `connect()` would. */
async function connectFake(store: McpTaskRefStore, options: FakeTasksServerOptions = {}) {
	const server = await startFakeTasksServer(options);
	const client = new MCPClient(CONFIG, { logger: silent, taskRefStore: store });
	const internals = client as unknown as {
		client: Client;
		connected: boolean;
		taskRunner: McpTaskRunner | undefined;
	};
	await internals.client.connect(server.clientTransport);
	internals.connected = true;
	internals.taskRunner = await McpTaskRunner.open(internals.client, {
		server: CONFIG.name,
		endpoint: { name: CONFIG.name, transport: "stdio", command: "fake-server" },
		store,
		logger: silent,
	});
	await client.listTools();
	return { server, client };
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("MCPClient task-backed tool calls (#516)", () => {
	it("runs a taskSupport:optional tool as a task, forwards status, and drops the ref on completion", async () => {
		const store = createInMemoryMcpTaskRefStore();
		const { server, client } = await connectFake(store);
		expect(client.supportsTasks()).toBe(true);
		const statuses: string[] = [];
		const pending = client.callTool(
			"slow",
			{ n: 1 },
			{ threadId: "thread-1", onTaskStatus: (u) => statuses.push(formatMcpTaskStatus(u)) },
		);
		const taskId = await server.waitForTask();
		await waitFor(() => client.listTaskRefs().length === 1);
		const ref = client.listTaskRefs()[0];
		expect(ref?.taskId).toBe(taskId);
		expect(ref?.status).toBe("active");
		expect(ref?.threadId).toBe("thread-1");
		server.setStatus(taskId, "indexing");
		await waitFor(() => statuses.some((s) => s.includes("indexing")));
		server.complete(taskId, "done");
		const result = await pending;
		expect(result.content).toContain("done");
		expect(result.structuredContent).toEqual({ text: "done" });
		expect(result.isError).toBe(false);
		expect(statuses.some((s) => s.startsWith(`task ${taskId} working`))).toBe(true);
		expect(client.listTaskRefs()).toEqual([]);
		await client.disconnect();
	});

	it("keeps plain tools on the ordinary tools/call path", async () => {
		const { server, client } = await connectFake(createInMemoryMcpTaskRefStore());
		const result = await client.callTool("plain", {});
		expect(result.content).toBe("immediate plain");
		const call = server.calls.find((c) => c.method === "tools/call");
		expect(call?.params.task).toBeUndefined();
		await client.disconnect();
	});

	it("sends tasks/cancel when the call's signal aborts and drops the ref", async () => {
		const { server, client } = await connectFake(createInMemoryMcpTaskRefStore());
		const controller = new AbortController();
		const pending = client.callTool("slow", {}, { signal: controller.signal });
		const taskId = await server.waitForTask();
		await waitFor(() => client.listTaskRefs().length === 1);
		controller.abort();
		await expect(pending).rejects.toThrow();
		await waitFor(() => server.tasks.get(taskId)?.status === "cancelled");
		expect(server.calls.some((c) => c.method === "tasks/cancel")).toBe(true);
		await waitFor(() => client.listTaskRefs().length === 0);
		expect(client.listTaskRefs()).toEqual([]);
		await client.disconnect();
	});

	it("keeps a detached ref when the server refuses tasks/cancel", async () => {
		const { server, client } = await connectFake(createInMemoryMcpTaskRefStore(), {
			rejectCancel: true,
		});
		const controller = new AbortController();
		const pending = client.callTool("slow", {}, { signal: controller.signal });
		const taskId = await server.waitForTask();
		await waitFor(() => client.listTaskRefs().length === 1);
		controller.abort();
		await expect(pending).rejects.toThrow();
		await waitFor(() => client.listTaskRefs()[0]?.status === "detached");
		expect(client.listTaskRefs().map((r) => [r.taskId, r.status])).toEqual([[taskId, "detached"]]);
		await client.disconnect();
	});

	it("detaches in-flight tasks on disconnect and resumes them on a new connection", async () => {
		const store = createInMemoryMcpTaskRefStore();
		const first = await connectFake(store);
		const pending = first.client.callTool("slow", {});
		const taskId = await first.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await first.client.disconnect();
		await expect(pending).rejects.toThrow();
		expect(store.list("srv").map((r) => [r.taskId, r.status])).toEqual([[taskId, "detached"]]);

		// A fresh connection to the "same" endpoint (same server state) resumes it.
		const second = await connectFake(store);
		second.server.tasks.set(taskId, { ...(first.server.tasks.get(taskId) as never), waiters: [] });
		const resumed = second.client.resumeTask(taskId);
		await waitFor(() => second.server.calls.some((c) => c.method === "tasks/get"));
		second.server.complete(taskId, "resumed");
		const result = await resumed;
		expect(result.content).toContain("resumed");
		expect(store.list("srv")).toEqual([]);
		await second.client.disconnect();
	});

	it("cancels a detached task by id", async () => {
		const store = createInMemoryMcpTaskRefStore();
		const first = await connectFake(store);
		const pending = first.client.callTool("slow", {});
		const taskId = await first.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await first.client.disconnect();
		await pending.catch(() => {});
		const second = await connectFake(store);
		second.server.tasks.set(taskId, { ...(first.server.tasks.get(taskId) as never), waiters: [] });
		await second.client.cancelTask(taskId);
		expect(second.server.tasks.get(taskId)?.status).toBe("cancelled");
		expect(store.list()).toEqual([]);
		await second.client.disconnect();
	});

	it("rejects resume for an unknown task id", async () => {
		const { client } = await connectFake(createInMemoryMcpTaskRefStore());
		await expect(client.resumeTask("nope")).rejects.toThrow(/No MCP task nope/);
		await client.disconnect();
	});

	it("falls back to ordinary calls when the server lacks the tasks capability", async () => {
		const { server, client } = await connectFake(createInMemoryMcpTaskRefStore(), {
			tasksCapability: false,
		});
		const result = await client.callTool("slow", {});
		expect(result.content).toContain("immediate slow");
		expect(server.calls.find((c) => c.method === "tools/call")?.params.task).toBeUndefined();
		await client.disconnect();
	});

	it("refuses task helpers while disconnected", async () => {
		const client = new MCPClient(CONFIG, { logger: silent });
		expect(client.supportsTasks()).toBe(false);
		expect(client.listTaskRefs()).toEqual([]);
		await expect(client.cancelTask("x")).rejects.toThrow(/not connected/);
	});

	it("reports a connected server without a task session", async () => {
		const client = new MCPClient(CONFIG, { logger: silent });
		(client as unknown as { connected: boolean }).connected = true;
		await expect(client.resumeTask("x")).rejects.toThrow(/does not support tasks/);
	});
});

describe("McpTaskRunner.open", () => {
	it("returns undefined when the session cannot be created", async () => {
		const debug: string[] = [];
		const runner = await McpTaskRunner.open({} as Client, {
			server: "srv",
			endpoint: { name: "srv", transport: "stdio" },
			store: createInMemoryMcpTaskRefStore(),
			logger: { ...silent, debug: (msg: string) => debug.push(msg) },
		});
		expect(runner).toBeUndefined();
		expect(debug).toContain("[mcp] tasks session unavailable");
	});
});

function sampleRef(taskId: string, server = "srv"): McpTaskRef {
	return {
		server,
		taskId,
		tool: "slow",
		status: "detached",
		reference: {
			endpointId: "e",
			generation: "v1",
			taskId,
			originalOperation: "tools/call",
		} as never,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

describe("cluster_config task-ref store", () => {
	it("persists, lists per host/server, re-sets after tombstone, and removes", () => {
		const db = createDatabase(":memory:");
		applySchema(db);
		const store = createClusterConfigMcpTaskRefStore(db, "site-a");
		const other = createClusterConfigMcpTaskRefStore(db, "site-b");
		store.put(sampleRef("t1"));
		store.put(sampleRef("t2", "other"));
		other.put(sampleRef("t3"));
		expect(store.list().map((r) => r.taskId)).toEqual(["t2", "t1"]);
		expect(store.list("srv").map((r) => r.taskId)).toEqual(["t1"]);
		expect(other.list().map((r) => r.taskId)).toEqual(["t3"]);
		expect(store.get("srv", "t1")?.tool).toBe("slow");
		store.remove("srv", "t1");
		store.remove("srv", "t1");
		expect(store.get("srv", "t1")).toBeUndefined();
		store.put({ ...sampleRef("t1"), status: "active" });
		expect(store.get("srv", "t1")?.status).toBe("active");
		expect(listClusterConfigEntriesByPrefix(db, "mcp.task:site-a:srv:")).toHaveLength(1);
		const changes = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config'")
			.get() as {
			n: number;
		};
		expect(changes.n).toBeGreaterThan(0);
	});

	it("skips malformed values", () => {
		expect(parseMcpTaskRef("{")).toBeUndefined();
		expect(parseMcpTaskRef(JSON.stringify({ server: "s" }))).toBeUndefined();
		expect(parseMcpTaskRef(JSON.stringify(sampleRef("t")))?.taskId).toBe("t");
	});
});

describe("bridge task flags (#516)", () => {
	function ctx(): CommandContext {
		const db = createDatabase(":memory:");
		applySchema(db);
		return {
			db,
			siteId: "site",
			eventBus: new TypedEventEmitter(),
			logger: silent,
			threadId: "th",
		};
	}

	it("formats refs and the empty case", () => {
		expect(formatMcpTaskRefs("srv", [])).toBe("No MCP tasks recorded for srv\n");
		expect(formatMcpTaskRefs("srv", [sampleRef("t1")])).toContain("t1\tslow\tdetached");
	});

	it("lists, resumes, and cancels through --tasks / --task-resume / --task-cancel", async () => {
		const store = createInMemoryMcpTaskRefStore();
		const first = await connectFake(store);
		const pending = first.client.callTool("slow", {});
		const taskId = await first.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await first.client.disconnect();
		await pending.catch(() => {});
		const second = await connectFake(store);
		second.server.tasks.set(taskId, { ...(first.server.tasks.get(taskId) as never), waiters: [] });

		const { commands } = await generateMCPCommands(new Map([["srv", second.client]]), new Map());
		const command = commands.find((c) => c.name === "srv");
		if (!command) throw new Error("no srv command");
		const context = ctx();
		const progress: string[] = [];
		context.eventBus.on("mcp:progress", (e) => progress.push(e.message ?? ""));

		const listed = await command.handler({ tasks: "true" }, context);
		expect(listed.stdout).toContain(`${taskId}\tslow\tdetached`);

		const resumed = command.handler({ "task-resume": taskId }, context);
		await waitFor(() => second.server.calls.some((c) => c.method === "tasks/get"));
		second.server.complete(taskId, "via-bridge");
		const out = await resumed;
		expect(out.exitCode).toBe(0);
		expect(out.stdout).toContain("via-bridge");
		expect(progress.some((m) => m.startsWith(`task ${taskId}`))).toBe(true);

		const missing = await command.handler({ "task-cancel": "ghost" }, context);
		expect(missing.exitCode).toBe(1);
		await second.client.disconnect();
	});
});
