/**
 * MCP Tasks (#516) in boundless: the manager's per-connection task runner,
 * proxyToolCall task routing with status forwarding, cancel-on-abort,
 * detach-on-terminate + resume, and the JSON-file reference store.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, type Tool } from "@modelcontextprotocol/client";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import { McpServerManager, type McpServerState } from "../mcp/manager";
import { proxyResumeTask, proxyToolCall } from "../mcp/proxy";
import {
	createFileMcpTaskRefStore,
	defaultMcpTaskRefsPath,
	formatMcpTaskStatus,
	type McpTaskRef,
	type McpTaskRefStore,
	McpTaskRunner,
} from "../mcp/tasks";
import { buildToolSet } from "../tools/registry";
import { TOOL_NAMES } from "../tools/types";
import { type FakeTasksServerOptions, startFakeTasksServer } from "./fake-tasks-server";

let testDir: string;
let logger: AppLogger;

beforeEach(() => {
	testDir = join(tmpdir(), `boundless-mcp-tasks-${randomBytes(4).toString("hex")}`);
	mkdirSync(testDir, { recursive: true });
	logger = new AppLogger(testDir);
});

afterEach(() => {
	logger.close();
	rmSync(testDir, { recursive: true, force: true });
});

const CONFIG = {
	name: "srv",
	transport: "stdio",
	command: "fake-server",
	enabled: true,
} as McpServerConfig;

/** Wire a manager's running state to the fake server the way connectServer would. */
async function connectFake(store: McpTaskRefStore, options: FakeTasksServerOptions = {}) {
	const server = await startFakeTasksServer(options);
	const manager = new McpServerManager(logger, { taskRefStore: store });
	const client = new Client({ name: "boundless", version: "0.0.1" });
	await client.connect(server.clientTransport);
	const tools = (await client.listTools()).tools as Tool[];
	const tasks = await McpTaskRunner.open(client, {
		server: "srv",
		endpoint: { name: "srv", transport: "stdio", command: "fake-server" },
		store,
		logger,
	});
	const state: McpServerState = {
		config: CONFIG,
		status: "running",
		client,
		tools,
		error: null,
		transport: null,
		...(tasks && { tasks }),
	};
	(manager as unknown as { servers: Map<string, McpServerState> }).servers.set("srv", state);
	return { server, manager };
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((b) => b.text ?? "").join("\n");
}

describe("boundless MCP Tasks (#516)", () => {
	it("routes taskSupport tools through tasks, forwards status, and drops the ref", async () => {
		const store = createFileMcpTaskRefStore(join(testDir, "tasks.json"));
		const { server, manager } = await connectFake(store);
		const statuses: string[] = [];
		const pending = proxyToolCall(manager, { serverName: "srv", toolName: "slow" }, {}, "host", {
			onProgress: (s) => statuses.push(s),
		});
		const taskId = await server.waitForTask();
		await waitFor(() => manager.listTaskRefs("srv").length === 1);
		expect(manager.listTaskRefs()[0]?.status).toBe("active");
		server.setStatus(taskId, "indexing");
		await waitFor(() => statuses.some((s) => s.includes("indexing")));
		server.complete(taskId, "done");
		const result = await pending;
		expect(result.isError).toBeUndefined();
		expect(text(result)).toContain("done");
		expect(manager.listTaskRefs()).toEqual([]);
		await manager.terminateAll();
	});

	it("keeps plain tools on ordinary tools/call", async () => {
		const { server, manager } = await connectFake(
			createFileMcpTaskRefStore(join(testDir, "t.json")),
		);
		const result = await proxyToolCall(
			manager,
			{ serverName: "srv", toolName: "plain" },
			{},
			"host",
		);
		expect(text(result)).toContain("immediate plain");
		expect(server.calls.find((c) => c.method === "tools/call")?.params.task).toBeUndefined();
		await manager.terminateAll();
	});

	it("cancels the remote task on abort", async () => {
		const { server, manager } = await connectFake(
			createFileMcpTaskRefStore(join(testDir, "t.json")),
		);
		const controller = new AbortController();
		const pending = proxyToolCall(manager, { serverName: "srv", toolName: "slow" }, {}, "host", {
			signal: controller.signal,
		});
		const taskId = await server.waitForTask();
		await waitFor(() => manager.listTaskRefs().length === 1);
		controller.abort();
		const result = await pending;
		expect(result.isError).toBe(true);
		expect(server.tasks.get(taskId)?.status).toBe("cancelled");
		await waitFor(() => manager.listTaskRefs().length === 0);
		expect(manager.listTaskRefs()).toEqual([]);
		await manager.terminateAll();
	});

	it("keeps a detached ref when tasks/cancel is refused", async () => {
		const { server, manager } = await connectFake(
			createFileMcpTaskRefStore(join(testDir, "t.json")),
			{ rejectCancel: true },
		);
		const controller = new AbortController();
		const pending = proxyToolCall(manager, { serverName: "srv", toolName: "slow" }, {}, "host", {
			signal: controller.signal,
		});
		await server.waitForTask();
		await waitFor(() => manager.listTaskRefs().length === 1);
		controller.abort();
		await pending;
		await waitFor(() => manager.listTaskRefs()[0]?.status === "detached");
		expect(manager.listTaskRefs()[0]?.status).toBe("detached");
		await manager.terminateAll();
	});

	it("detaches on terminate, then resumes and cancels on a new connection", async () => {
		const path = join(testDir, "tasks.json");
		const store = createFileMcpTaskRefStore(path);
		const first = await connectFake(store);
		const pending = proxyToolCall(first.manager, { serverName: "srv", toolName: "slow" }, {}, "h");
		const taskId = await first.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await first.manager.terminateAll();
		await pending;
		expect(first.server.calls.some((c) => c.method === "tasks/cancel")).toBe(false);
		// The reference survives in the file for a fresh process.
		const reread = createFileMcpTaskRefStore(path);
		expect(reread.list().map((r) => [r.taskId, r.status])).toEqual([[taskId, "detached"]]);

		const second = await connectFake(reread);
		const original = first.server.tasks.get(taskId);
		second.server.tasks.set(taskId, { ...(original as never), waiters: [] });
		const statuses: string[] = [];
		const resumed = proxyResumeTask(second.manager, "srv", taskId, "h", {
			onProgress: (s) => statuses.push(s),
		});
		await waitFor(() => second.server.calls.some((c) => c.method === "tasks/get"));
		second.server.complete(taskId, "resumed");
		const result = await resumed;
		expect(text(result)).toContain("resumed");
		expect(text(result)).toContain("slow");
		expect(reread.list()).toEqual([]);

		const missing = await proxyResumeTask(second.manager, "srv", "ghost", "h");
		expect(missing.isError).toBe(true);
		expect(text(missing)).toContain("Error resuming MCP task");
		await second.manager.terminateAll();
	});

	it("cancels a detached task by id", async () => {
		const store = createFileMcpTaskRefStore(join(testDir, "tasks.json"));
		const first = await connectFake(store);
		const pending = proxyToolCall(first.manager, { serverName: "srv", toolName: "slow" }, {}, "h");
		const taskId = await first.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await first.manager.terminateAll();
		await pending;
		const second = await connectFake(store);
		second.server.tasks.set(taskId, { ...(first.server.tasks.get(taskId) as never), waiters: [] });
		await second.manager.cancelTask("srv", taskId);
		expect(second.server.tasks.get(taskId)?.status).toBe("cancelled");
		expect(store.list()).toEqual([]);
		await second.manager.terminateAll();
	});

	it("lists, resumes, and cancels detached tasks through boundless_mcp_tasks", async () => {
		const store = createFileMcpTaskRefStore(join(testDir, "tasks.json"));
		const first = await connectFake(store);
		const pendingA = proxyToolCall(first.manager, { serverName: "srv", toolName: "slow" }, {}, "h");
		const taskA = await first.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await first.manager.terminateAll();
		await pendingA;

		const second = await connectFake(store);
		second.server.tasks.set(taskA, { ...(first.server.tasks.get(taskA) as never), waiters: [] });
		const { handlers, tools } = buildToolSet({ hostname: "h", mcpManager: second.manager });
		expect(tools.some((t) => t.function.name === TOOL_NAMES.mcpTasks)).toBe(true);
		const tool = handlers.get(TOOL_NAMES.mcpTasks);
		if (!tool) throw new Error("boundless_mcp_tasks not registered");
		const signal = new AbortController().signal;

		const listed = await tool({}, signal, testDir);
		expect(text(listed)).toContain(`srv\t${taskA}\tslow\tdetached`);
		const filtered = await tool({ action: "list", server: "other" }, signal, testDir);
		expect(text(filtered)).toContain("No MCP tasks recorded");

		const missingArgs = await tool({ action: "resume", server: "srv" }, signal, testDir);
		expect(missingArgs.isError).toBe(true);
		const unknown = await tool({ action: "bogus" }, signal, testDir);
		expect(unknown.isError).toBe(true);

		const resumed = tool({ action: "resume", server: "srv", task_id: taskA }, signal, testDir);
		await waitFor(() => second.server.calls.some((c) => c.method === "tasks/get"));
		second.server.complete(taskA, "resumed via tool");
		expect(text(await resumed)).toContain("resumed via tool");
		expect(store.list()).toEqual([]);

		// Cancel path: record a second detached task, then cancel it via the tool.
		const pendingB = proxyToolCall(
			second.manager,
			{ serverName: "srv", toolName: "slow" },
			{},
			"h",
		);
		const taskB = await second.server.waitForTask();
		await waitFor(() => store.list().length === 1);
		await second.manager.terminateAll();
		await pendingB;
		const third = await connectFake(store);
		third.server.tasks.set(taskB, { ...(second.server.tasks.get(taskB) as never), waiters: [] });
		const cancelTool = buildToolSet({ hostname: "h", mcpManager: third.manager }).handlers.get(
			TOOL_NAMES.mcpTasks,
		);
		const cancelled = await cancelTool?.(
			{ action: "cancel", server: "srv", task_id: taskB },
			signal,
			testDir,
		);
		expect(cancelled && text(cancelled)).toContain(`Cancelled MCP task ${taskB}`);
		expect(third.server.tasks.get(taskB)?.status).toBe("cancelled");
		const cancelGone = await cancelTool?.(
			{ action: "cancel", server: "down", task_id: "x" },
			signal,
			testDir,
		);
		expect(cancelGone?.isError).toBe(true);
		await third.manager.terminateAll();
	});

	it("omits boundless_mcp_tasks without a server manager", () => {
		const { tools } = buildToolSet({ hostname: "h" });
		expect(tools.some((t) => t.function.name === TOOL_NAMES.mcpTasks)).toBe(false);
	});

	it("rejects task helpers for a server that is not running", async () => {
		const manager = new McpServerManager(logger, {
			taskRefStore: createFileMcpTaskRefStore(join(testDir, "t.json")),
		});
		expect(manager.getTaskRunner("srv")).toBeUndefined();
		await expect(manager.cancelTask("srv", "x")).rejects.toThrow(/not running/);
		await expect(manager.resumeTask("srv", "x")).rejects.toThrow(/not running/);
	});

	it("falls back to ordinary calls when the server lacks the tasks capability", async () => {
		const { server, manager } = await connectFake(
			createFileMcpTaskRefStore(join(testDir, "t.json")),
			{
				tasksCapability: false,
				tools: [
					{ name: "slow", inputSchema: { type: "object" }, execution: { taskSupport: "optional" } },
				],
			},
		);
		const result = await proxyToolCall(
			manager,
			{ serverName: "srv", toolName: "slow" },
			{},
			"host",
		);
		expect(text(result)).toContain("immediate slow");
		expect(server.calls.find((c) => c.method === "tools/call")?.params.task).toBeUndefined();
		await manager.terminateAll();
	});

	it("returns undefined from open when no session can be built", async () => {
		const runner = await McpTaskRunner.open({} as Client, {
			server: "srv",
			endpoint: { name: "srv", transport: "stdio" },
			store: createFileMcpTaskRefStore(join(testDir, "t.json")),
			logger,
		});
		expect(runner).toBeUndefined();
	});
});

describe("file task-ref store", () => {
	const ref = (taskId: string, server = "srv"): McpTaskRef => ({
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
	});

	it("persists, filters, replaces, and removes refs", () => {
		const path = join(testDir, "nested", "tasks.json");
		const store = createFileMcpTaskRefStore(path);
		expect(store.list()).toEqual([]);
		store.put(ref("a"));
		store.put(ref("b", "other"));
		store.put({ ...ref("a"), status: "active" });
		expect(
			store
				.list()
				.map((r) => r.taskId)
				.sort(),
		).toEqual(["a", "b"]);
		expect(store.list("srv").map((r) => r.status)).toEqual(["active"]);
		expect(store.get("other", "b")?.tool).toBe("slow");
		store.remove("srv", "a");
		store.remove("srv", "a");
		expect(store.get("srv", "a")).toBeUndefined();
		expect(JSON.parse(readFileSync(path, "utf8")).tasks).toHaveLength(1);
	});

	it("reads malformed files and entries as empty", () => {
		const path = join(testDir, "bad.json");
		writeFileSync(path, "{");
		expect(createFileMcpTaskRefStore(path).list()).toEqual([]);
		writeFileSync(path, JSON.stringify({ tasks: [{ server: "s" }, ref("ok")] }));
		expect(
			createFileMcpTaskRefStore(path)
				.list()
				.map((r) => r.taskId),
		).toEqual(["ok"]);
		writeFileSync(path, JSON.stringify({ tasks: "nope" }));
		expect(createFileMcpTaskRefStore(path).list()).toEqual([]);
	});

	it("defaults under ~/.bound/less and formats status lines", () => {
		expect(defaultMcpTaskRefsPath()).toMatch(/\.bound[\\/]less[\\/]mcp-tasks\.json$/);
		expect(formatMcpTaskStatus({ taskId: "t", status: "working" })).toBe("task t working");
		expect(formatMcpTaskStatus({ taskId: "t", status: "working", statusMessage: "x" })).toBe(
			"task t working: x",
		);
	});
});
