/**
 * #431 / #291: the unkernel Linux executor is the sandbox's only shell, and
 * every consumer of the sandbox drives it:
 *
 *  - `initSandbox` builds it with the MCP bridge commands and the read-only
 *    `/mcp` resource mount; without WebAssembly JSPI the sandbox still comes
 *    up and logs that shell commands will fail;
 *  - `createAgentLoopFactory` routes `bms_bash` through `executor.exec`
 *    inside `loopContextStorage`;
 *  - `reloadMcpServers` / `reconnectResolvedMcpServer` push the live command
 *    set (built-in `workspool` and remote proxies included) onto the executor.
 *
 * Every real executor is disposed in `afterEach`, so no warm worker outlives a
 * test.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MCPClient, Tool } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	addClusterGuestInstalls,
	applyMetricsSchema,
	applySchema,
	getDurableWork,
	insertDurableWork,
	loadOptionalConfigs,
	setClusterNetworkPolicy,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import {
	type CommandDefinition,
	createClusterFs,
	loopContextStorage,
	type UnkernelExecutor,
	UnkernelUnsupportedError,
} from "@bound/sandbox";
import type { McpConfig } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { reloadConfigs } from "../../../sighup.js";
import { createAgentLoopFactory } from "../agent-factory.js";
import { reconnectResolvedMcpServer, reloadMcpServers } from "../mcp.js";
import {
	applySandboxNetworkPolicy,
	initSandbox,
	subscribeClusterNetworkPolicy,
} from "../sandbox.js";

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
			warn: (msg: string) => {
				infos.push(msg);
			},
			error: () => {},
		},
		eventBus: new TypedEventEmitter(),
		hostName: "test-host",
		siteId: "test-site-id",
		config: {},
		// Hermetic: the embedded base system, never a downloaded distro image.
		optionalConfig: {
			sync: { ok: true, value: {} },
			sandbox: { ok: true, value: { distro: "builtin", offline_fallback: true } },
		},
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

describe("initSandbox executor (#431)", () => {
	it("builds unkernel on a JSPI host, bridging MCP commands and mounting /mcp read-only", async () => {
		const infos: string[] = [];
		const appContext = makeAppContext(makeDb(), infos);
		const { sandbox, commandContext } = await initSandbox(
			appContext,
			new Map<string, MCPClient>(),
			[echoCommand("probe-server")],
			new Set(["probe-server"]),
		);
		expect(sandbox).not.toBeNull();
		const executor = sandbox?.executor ?? null;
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

	it("bridges only payload-free workspool status, not operator actions", async () => {
		const db = makeDb();
		insertDurableWork(db, {
			id: "private-row",
			kind: "client_tool",
			target_site_id: "local",
			idempotency_key: "private-key",
			payload: JSON.stringify({ data: "private-payload" }),
		});
		db.run("UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'private-error'");
		const before = getDurableWork(db, "private-row");
		const { sandbox } = await initSandbox(makeAppContext(db), new Map(), [], new Set());
		if (!sandbox) throw new Error("initSandbox returned no sandbox");
		const { executor } = sandbox;
		executors.push(executor);
		const status = await executor.exec("workspool status");
		expect(status.exitCode).toBe(0);
		expect(JSON.parse(status.stdout)).toEqual([
			{
				kind: "client_tool",
				claim_state: "dead_letter",
				count: 1,
				oldest_age_ms: expect.any(Number),
			},
		]);
		for (const action of ["list", "redrive --id private-row", "purge --all-unclaimed --force"]) {
			const denied = await executor.exec(`/run/kw/bin/workspool ${action}`);
			expect(denied.exitCode).not.toBe(0);
			expect(denied.stdout + denied.stderr).not.toContain("private-payload");
		}
		expect(getDurableWork(db, "private-row")).toEqual(before);
	}, 120_000);

	const alpineImage = process.env.BOUND_TEST_ALPINE_IMAGE;
	it.skipIf(!alpineImage)(
		"reads a new DB declaration on a warm Alpine guest and respects the host jail",
		async () => {
			if (!alpineImage) throw new Error("Alpine image required");
			const db = makeDb();
			const appContext = makeAppContext(db);
			Object.assign(appContext.optionalConfig, {
				network: { ok: true, value: { jail: true } },
				sandbox: { ok: true, value: { distro: { file: alpineImage } } },
			});
			const { sandbox } = await initSandbox(appContext, new Map(), [], new Set());
			if (!sandbox) throw new Error("initSandbox returned no sandbox");
			const { executor } = sandbox;
			executors.push(executor);
			expect(executor.network).toBe("deny");
			const before = await executor.exec("command -v jq || echo missing");
			expect(before).toMatchObject({ exitCode: 0, stdout: "missing\n", stderr: "" });
			addClusterGuestInstalls(db, { packages: ["jq"] }, appContext.siteId);
			const after = await executor.exec("command -v jq || echo still-missing");
			expect(after).toMatchObject({ exitCode: 0, stdout: "still-missing\n" });
			expect(after.stderr).toContain("reinstalling the declared guest installs");
			expect(after.stderr).toContain("apk add jq failed");
			expect((await executor.exec("true")).stderr).toBe("");
			expect(executor.bootCount).toBe(1);
		},
		60_000,
	);

	it("still builds the sandbox without WebAssembly JSPI, with a failing shell", async () => {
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
		if (!sandbox) return;
		executors.push(sandbox.executor);
		expect(sandbox.executor.support.supported).toBe(false);
		expect(infos.some((m) => m.includes("WebAssembly JSPI unavailable"))).toBe(true);
		await expect(sandbox.executor.exec("probe-server")).rejects.toBeInstanceOf(
			UnkernelUnsupportedError,
		);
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
	it("routes bms_bash through sandbox.executor inside the loop store", async () => {
		const db = makeDb();
		const linuxCalls: Array<{
			cmd: string;
			opts: Record<string, unknown> | undefined;
			store: { threadId?: string } | undefined;
		}> = [];
		const sandbox = {
			checkMemoryThreshold: () => ({ overThreshold: false }),
			executor: {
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
		const controller = new AbortController();
		await factory({
			threadId,
			userId,
			modelId: "mock-model",
			abortSignal: controller.signal,
		} as never).run();

		expect(linuxCalls).toHaveLength(1);
		expect(linuxCalls[0]?.cmd).toBe("uname -s");
		expect(linuxCalls[0]?.opts?.cwd).toBe("/tmp");
		expect(linuxCalls[0]?.opts?.signal).toBe(controller.signal);
		expect(linuxCalls[0]?.opts?.timeoutMs).toBe(300_000);
		expect(linuxCalls[0]?.store?.threadId).toBe(threadId);
		const toolRow = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.get(threadId) as { content: string } | null;
		expect(toolRow?.content).toContain("from-linux");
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
	return {
		syncs,
		sandbox: {
			executor: {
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
		expect(recorder.syncs[0]).toContain("bms-install");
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
		expect(recorder.syncs).toHaveLength(1);
		expect(recorder.syncs[0]).toEqual(expect.arrayContaining(["workspool", "sentry"]));
	});
});

describe("initSandbox network policy (#465)", () => {
	function withNetwork(appContext: AppContext, value: unknown): AppContext {
		(appContext.optionalConfig as Record<string, unknown>).network =
			value === undefined ? undefined : { ok: true, value };
		return appContext;
	}

	async function boot(appContext: AppContext): Promise<UnkernelExecutor> {
		const { sandbox } = await initSandbox(appContext, new Map(), [], new Set());
		const executor = sandbox?.executor;
		if (!executor) throw new Error("initSandbox returned no executor");
		executors.push(executor);
		return executor;
	}

	it("passes the resolved network.json policy into createSandbox", async () => {
		expect((await boot(withNetwork(makeAppContext(makeDb()), undefined))).network).toBe("allow");
		expect((await boot(withNetwork(makeAppContext(makeDb()), { jail: false }))).network).toBe(
			"allow",
		);
		expect((await boot(withNetwork(makeAppContext(makeDb()), { jail: true }))).network).toBe(
			"deny",
		);
		const invalid = makeAppContext(makeDb());
		(invalid.optionalConfig as Record<string, unknown>).network = {
			ok: false,
			error: { message: "bad", filename: "network.json" },
		};
		expect((await boot(invalid)).network).toBe("deny");
	});

	it("applySandboxNetworkPolicy re-applies a reloaded jail to the live executor", async () => {
		const infos: string[] = [];
		const appContext = withNetwork(makeAppContext(makeDb(), infos), { jail: false });
		const { sandbox } = await initSandbox(appContext, new Map(), [], new Set());
		if (sandbox) executors.push(sandbox.executor);
		expect(sandbox?.executor.network).toBe("allow");

		withNetwork(appContext, { jail: true });
		await applySandboxNetworkPolicy(appContext, sandbox);
		expect(sandbox?.executor.network).toBe("deny");
		expect(infos).toContain("[sandbox] Network policy changed on reload");

		withNetwork(appContext, undefined);
		await applySandboxNetworkPolicy(appContext, sandbox);
		expect(sandbox?.executor.network).toBe("allow");

		// No sandbox (init failed): a no-op.
		await applySandboxNetworkPolicy(appContext, null);
	});

	it("a replicated cluster jail overrides a host jail-off and reaches the live executor (#590)", async () => {
		const db = makeDb();
		const appContext = withNetwork(makeAppContext(db), { jail: false });
		const { sandbox } = await initSandbox(appContext, new Map(), [], new Set());
		if (sandbox) executors.push(sandbox.executor);
		expect(sandbox?.executor.network).toBe("allow");

		const requests: number[] = [];
		const unsubscribe = subscribeClusterNetworkPolicy(appContext.eventBus, () => {
			requests.push(1);
		});
		setClusterNetworkPolicy(db, { jail: true }, "test-site-id");
		appContext.eventBus.emit("changelog:written", {
			hlc: "h",
			tableName: "cluster_config",
			siteId: "test-site-id",
		});
		appContext.eventBus.emit("changelog:written", {
			hlc: "h",
			tableName: "messages",
			siteId: "test-site-id",
		});
		expect(requests).toHaveLength(1);
		unsubscribe();

		await applySandboxNetworkPolicy(appContext, sandbox);
		expect(sandbox?.executor.network).toBe("deny");

		setClusterNetworkPolicy(db, { jail: false, allowed_hosts: ["*.example.com"] }, "test-site-id");
		withNetwork(appContext, { jail: false, allowed_hosts: ["api.example.com", "other.org"] });
		await applySandboxNetworkPolicy(appContext, sandbox);
		expect(sandbox?.executor.network).toEqual({ allowedHosts: ["api.example.com"] });
	});

	it("rejects the unenforced HTTP policy keys at load and fails closed across reloadConfigs (#543)", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "sandbox-network-543-"));
		try {
			const writeNetwork = (value: unknown) =>
				writeFileSync(join(configDir, "network.json"), JSON.stringify(value));

			// Boot: the startup loader rejects the key and the guest boots jailed.
			writeNetwork({ allowedUrlPrefixes: ["https://api.example.com"] });
			const appContext = makeAppContext(makeDb());
			const rejected = (await loadOptionalConfigs(configDir)).network;
			expect(rejected?.ok).toBe(false);
			if (rejected && !rejected.ok) {
				expect(rejected.error.message).toContain("network.allowedUrlPrefixes is not supported");
				expect(rejected.error.message).toContain("network.jail");
			}
			(appContext.optionalConfig as Record<string, unknown>).network = rejected;
			const { sandbox } = await initSandbox(appContext, new Map(), [], new Set());
			if (sandbox) executors.push(sandbox.executor);
			expect(sandbox?.executor.network).toBe("deny");

			const reload = () =>
				reloadConfigs({
					appContext,
					configDir,
					logger: appContext.logger,
					onNetworkConfigChanged: () => applySandboxNetworkPolicy(appContext, sandbox),
				});

			// Reload onto the supported contract: jail off opens the network.
			writeNetwork({ jail: false });
			await reload();
			expect(appContext.optionalConfig.network?.ok).toBe(true);
			expect(sandbox?.executor.network).toBe("allow");

			// Reload from jail off onto an unenforced key: the failed result replaces
			// the previous jail-off value and the guest fails closed.
			writeNetwork({ jail: false, transform: [{ url: "https://x/", headers: { A: "b" } }] });
			await reload();
			expect(appContext.optionalConfig.network?.ok).toBe(false);
			expect(sandbox?.executor.network).toBe("deny");

			// Reload back onto a valid jail-off config: the network opens again.
			writeNetwork({ jail: false });
			await reload();
			expect(appContext.optionalConfig.network?.ok).toBe(true);
			expect(sandbox?.executor.network).toBe("allow");
		} finally {
			await cleanupTmpDir(configDir);
		}
	});
});
