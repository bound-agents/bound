/**
 * #431: `initSandbox()` picks the unkernel Linux executor on JSPI hosts with no
 * operator config, and every consumer of the sandbox follows that choice:
 *
 *  - `initSandbox` selects `unkernel` (MCP bridge commands + the read-only
 *    `/mcp` resource mount) when the runtime has WebAssembly JSPI and falls
 *    back to just-bash (`linuxExecutor: null`) when it does not;
 *  - `createAgentLoopFactory` routes `bms_bash` through `linuxExecutor.exec`
 *    inside `loopContextStorage`, and through `sandbox.bash.exec` when null;
 *  - `reloadMcpServers` / `reconnectResolvedMcpServer` push the live command
 *    set (built-in `workspool` and remote proxies included) onto the executor.
 *
 * Every real executor is disposed in `afterEach`, so no warm worker outlives a
 * test.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { MCPClient, Tool } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import {
	type CommandDefinition,
	createClusterFs,
	loopContextStorage,
	type UnkernelExecutor,
} from "@bound/sandbox";
import type { McpConfig } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory.js";
import { reconnectResolvedMcpServer, reloadMcpServers } from "../mcp.js";
import { initSandbox } from "../sandbox.js";

const openDbs: Database[] = [];
const executors: UnkernelExecutor[] = [];
const restorers: Array<() => void> = [];

afterEach(async () => {
	for (const restore of restorers.splice(0)) restore();
	for (const executor of executors.splice(0)) await executor.dispose();
	for (const db of openDbs.splice(0)) {
		try {
			db.close();
		} catch {
			// already closed
		}
	}
});

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.run("INSERT INTO hosts (site_id, host_name, modified_at, deleted) VALUES (?, ?, ?, ?)", [
		"test-site-id",
		"test-host",
		new Date().toISOString(),
		0,
	]);
	openDbs.push(db);
	return db;
}

function makeAppContext(db: Database, infos: string[] = []): AppContext {
	return {
		db,
		logger: {
			debug: () => {},
			info: (msg: string) => {
				infos.push(msg);
			},
			warn: () => {},
			error: () => {},
		},
		eventBus: new TypedEventEmitter(),
		hostName: "test-host",
		siteId: "test-site-id",
		config: {},
		optionalConfig: { sync: { ok: true, value: {} } },
	} as unknown as AppContext;
}

function echoCommand(name: string): CommandDefinition {
	return {
		name,
		description: `${name} test command`,
		args: [],
		handler: async () => ({ stdout: `${name} ran\n`, stderr: "", exitCode: 0 }),
	};
}

function stubNoJspi(): void {
	const wasm = WebAssembly as unknown as Record<string, unknown>;
	const original = wasm.Suspending;
	wasm.Suspending = undefined;
	restorers.push(() => {
		wasm.Suspending = original;
	});
}

describe("initSandbox executor selection (#431)", () => {
	it("selects unkernel on a JSPI host, bridging MCP commands and mounting /mcp read-only", async () => {
		const infos: string[] = [];
		const appContext = makeAppContext(makeDb(), infos);
		const { sandbox, commandContext } = await initSandbox(
			appContext,
			new Map<string, MCPClient>(),
			[echoCommand("probe-server")],
			new Set(["probe-server"]),
		);
		expect(sandbox).not.toBeNull();
		const executor = sandbox?.linuxExecutor ?? null;
		expect(executor).not.toBeNull();
		if (!executor) return;
		executors.push(executor);
		expect(commandContext).not.toBeNull();
		expect(executor.support.supported).toBe(true);
		expect(executor.commandNames).toContain("workspool");
		expect(executor.commandNames).toContain("probe-server");
		expect(infos).toContain("[sandbox] Sandbox ready (executor: unkernel)");

		const result = await executor.exec(
			"probe-server; test -d /mcp && echo mcp-mounted; touch /mcp/x 2>/dev/null || echo mcp-readonly",
		);
		expect(result.stdout).toContain("probe-server ran");
		expect(result.stdout).toContain("mcp-mounted");
		expect(result.stdout).toContain("mcp-readonly");
	}, 120_000);

	it("falls back to just-bash when the runtime lacks WebAssembly JSPI", async () => {
		stubNoJspi();
		const infos: string[] = [];
		const appContext = makeAppContext(makeDb(), infos);
		const { sandbox } = await initSandbox(
			appContext,
			new Map<string, MCPClient>(),
			[echoCommand("probe-server")],
			new Set(["probe-server"]),
		);
		expect(sandbox).not.toBeNull();
		expect(sandbox?.linuxExecutor).toBeNull();
		expect(infos).toContain("[sandbox] Sandbox ready (executor: just-bash)");
		const result = await sandbox?.bash.exec("probe-server");
		expect(result?.stdout).toContain("probe-server ran");
	}, 60_000);
});

/** One `bms_bash` tool call, then a final text turn. */
class ToolThenTextBackend implements LLMBackend {
	callCount = 0;
	constructor(private readonly command: string) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.callCount++;
		const usage = {
			input_tokens: 10,
			output_tokens: 5,
			cache_write_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		};
		if (this.callCount === 1) {
			yield { type: "tool_use_start" as const, id: "call_1", name: "bms_bash" };
			yield {
				type: "tool_use_args" as const,
				id: "call_1",
				partial_json: JSON.stringify({ command: this.command, cwd: "/tmp" }),
			};
			yield { type: "tool_use_end" as const, id: "call_1" };
			yield { type: "done" as const, usage };
			return;
		}
		yield { type: "text" as const, content: "done" };
		yield { type: "done" as const, usage };
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

function seedThread(db: Database): { threadId: string; userId: string } {
	const now = new Date().toISOString();
	const userId = randomUUID();
	const threadId = randomUUID();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
		[userId, "Test User", null, now, now, 0],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		[threadId, userId, "web", "test-site-id", now, now, now, 0],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
		[randomUUID(), threadId, "user", "run a command", now, "test-site-id", 0],
	);
	return { threadId, userId };
}

function makeRouter(backend: LLMBackend): ModelRouter {
	return new ModelRouter(new Map<string, LLMBackend>([["mock-model", backend]]), "mock-model");
}

describe("createAgentLoopFactory bms_bash routing (#431)", () => {
	it("routes bms_bash through sandbox.linuxExecutor inside the loop store", async () => {
		const db = makeDb();
		const bashCalls: string[] = [];
		const linuxCalls: Array<{
			cmd: string;
			opts: Record<string, unknown> | undefined;
			store: { threadId?: string } | undefined;
		}> = [];
		const sandbox = {
			bash: {
				exec: async (cmd: string) => {
					bashCalls.push(cmd);
					return { stdout: "", stderr: "", exitCode: 0, env: {} };
				},
			},
			checkMemoryThreshold: () => ({ overThreshold: false }),
			linuxExecutor: {
				exec: async (cmd: string, opts?: Record<string, unknown>) => {
					linuxCalls.push({
						cmd,
						opts,
						store: loopContextStorage.getStore() as { threadId?: string } | undefined,
					});
					return {
						stdout: "from-linux\n",
						stderr: "",
						exitCode: 0,
						timedOut: false,
						aborted: false,
					};
				},
			},
		};
		const backend = new ToolThenTextBackend("uname -s");
		const factory = createAgentLoopFactory(
			makeAppContext(db),
			makeRouter(backend),
			sandbox as never,
			createClusterFs({ db, siteId: "test-site-id" }),
		);
		const { threadId, userId } = seedThread(db);
		await factory({ threadId, userId, modelId: "mock-model" } as never).run();

		expect(bashCalls).toEqual([]);
		expect(linuxCalls).toHaveLength(1);
		expect(linuxCalls[0]?.cmd).toBe("uname -s");
		expect(linuxCalls[0]?.opts?.cwd).toBe("/tmp");
		expect(linuxCalls[0]?.opts?.signal).toBeInstanceOf(AbortSignal);
		expect(linuxCalls[0]?.store?.threadId).toBe(threadId);
		const toolRow = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.get(threadId) as { content: string } | null;
		expect(toolRow?.content).toContain("from-linux");
	}, 30_000);

	it("falls back to sandbox.bash when linuxExecutor is null", async () => {
		const db = makeDb();
		const bashCalls: string[] = [];
		const sandbox = {
			bash: {
				exec: async (cmd: string) => {
					bashCalls.push(cmd);
					return { stdout: "from-bash\n", stderr: "", exitCode: 0, env: {} };
				},
			},
			checkMemoryThreshold: () => ({ overThreshold: false }),
			linuxExecutor: null,
		};
		const backend = new ToolThenTextBackend("echo hi");
		const factory = createAgentLoopFactory(
			makeAppContext(db),
			makeRouter(backend),
			sandbox as never,
			createClusterFs({ db, siteId: "test-site-id" }),
		);
		const { threadId, userId } = seedThread(db);
		await factory({ threadId, userId, modelId: "mock-model" } as never).run();
		expect(bashCalls).toEqual(["echo hi"]);
	}, 30_000);
});

function makeMockClient(name: string, tools: string[]): MCPClient {
	return {
		getConfig: () => ({ name, transport: "stdio", command: "x" }),
		isConnected: () => true,
		listTools: async () => tools.map((t) => ({ name: t }) as Tool),
		listResources: async () => [],
		listPrompts: async () => [],
		getServerDescription: () => `${name} server`,
		getServerInstructions: () => undefined,
		getServerInfo: () => ({ name, version: "1.0.0" }),
		getServerCapabilities: () => ({ tools: {} }),
		callTool: async () => ({ content: "ok", isError: false }),
		connect: async () => {},
		disconnect: async () => {},
	} as unknown as MCPClient;
}

function makeSyncRecorder() {
	const syncs: string[][] = [];
	const registered: string[] = [];
	return {
		syncs,
		registered,
		sandbox: {
			bash: {
				registerCommand: (cmd: { name: string }) => {
					registered.push(cmd.name);
				},
			},
			linuxExecutor: {
				syncCommands: async (defs: CommandDefinition[]) => {
					syncs.push(defs.map((d) => d.name));
				},
			},
		},
	};
}

describe("MCP live reload syncs the unkernel executor (#431)", () => {
	it("reloadMcpServers pushes added servers and drops removed ones, keeping workspool", async () => {
		const db = makeDb();
		const appContext = makeAppContext(db);
		const mcpClientsMap = new Map<string, MCPClient>([["old", makeMockClient("old", ["t"])]]);
		const mcpServerNames = new Set(["old"]);
		const recorder = makeSyncRecorder();
		const oldConfig: McpConfig = { servers: [{ name: "old", transport: "stdio", command: "x" }] };
		const newConfig: McpConfig = { servers: [{ name: "fresh", transport: "stdio", command: "y" }] };
		const result = await reloadMcpServers({
			appContext,
			mcpClientsMap,
			mcpServerNames,
			confirmGates: new Map(),
			sandbox: recorder.sandbox,
			commandContext: {
				db,
				siteId: "test-site-id",
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig,
			newConfig,
			createClient: (cfg) => makeMockClient(cfg.name, ["do_thing"]),
		});
		expect(result.added).toEqual(["fresh"]);
		expect(result.removed).toEqual(["old"]);
		expect(recorder.syncs).toHaveLength(1);
		expect(recorder.syncs[0]).toContain("workspool");
		expect(recorder.syncs[0]).toContain("fresh");
		expect(recorder.syncs[0]).not.toContain("old");
	});

	it("reloadMcpServers syncs a removal-only reload", async () => {
		const db = makeDb();
		const appContext = makeAppContext(db);
		const mcpClientsMap = new Map<string, MCPClient>([["old", makeMockClient("old", ["t"])]]);
		const recorder = makeSyncRecorder();
		await reloadMcpServers({
			appContext,
			mcpClientsMap,
			mcpServerNames: new Set(["old"]),
			confirmGates: new Map(),
			sandbox: recorder.sandbox,
			commandContext: {
				db,
				siteId: "test-site-id",
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			oldConfig: { servers: [{ name: "old", transport: "stdio", command: "x" }] },
			newConfig: { servers: [] },
		});
		expect(recorder.syncs).toHaveLength(1);
		expect(recorder.syncs[0]).toContain("workspool");
		expect(recorder.syncs[0]).not.toContain("old");
	});

	it("reconnectResolvedMcpServer pushes the reconnected server's commands", async () => {
		const db = makeDb();
		const appContext = makeAppContext(db);
		const mcpClientsMap = new Map<string, MCPClient>([
			["sentry", makeMockClient("sentry", ["find_issues"])],
		]);
		const recorder = makeSyncRecorder();
		await reconnectResolvedMcpServer({
			appContext,
			mcpClientsMap,
			mcpServerNames: new Set(["sentry"]),
			confirmGates: new Map(),
			sandbox: recorder.sandbox,
			commandContext: {
				db,
				siteId: "test-site-id",
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				mcpClients: mcpClientsMap,
			},
			serverName: "sentry",
		});
		expect(recorder.registered).toContain("sentry");
		expect(recorder.syncs).toHaveLength(1);
		expect(recorder.syncs[0]).toEqual(expect.arrayContaining(["workspool", "sentry"]));
	});
});
