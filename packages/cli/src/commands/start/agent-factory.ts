/**
 * Agent loop factory: creates per-invocation MainAgentLoop instances with
 * isolated snapshot state and full sandbox/tool wiring.
 */

import type {
	AgentLoopConfig,
	AgyBridgeTurn,
	AgyTurnDispatcher,
	BuiltInTool,
	MCPClient,
	RegisteredTool,
	ToolContext,
} from "@bound/agent";
import {
	AuxAgentLoop,
	BackgroundToolManager,
	ConcurrentCap,
	createAgentTools,
	createBuiltInTools,
	createCallerFs,
	deliverPendingAuxNotifications,
	dispatchAwaitableClientTool,
	extractAssistantText,
	hostOperatorUserId,
	isRelayRequest,
	MainAgentLoop,
	resolveClientSessionHost,
	resolveReadScope,
	resolveTopologyRole,
	ToolCallDispatcher,
	trackFilePath,
	WebSearchService,
} from "@bound/agent";
import type { AppContext, VaultKeyResolver } from "@bound/core";
import {
	findFileByPathActive,
	findThreadOwnerId,
	listClientSessionSiteIdsByThreadId,
} from "@bound/core";
import type { ModelRouter, ToolDefinition } from "@bound/llm";
import type { PlatformRegisteredTool } from "@bound/platforms";
import {
	advanceBaseline,
	asWorkspaceWriter,
	type ClusterFsResult,
	createVfsRehydrator,
	hasUnsavedWork,
	loopContextStorage,
	type McpAppBinding,
	type McpCallRecord,
	openBaseline,
	saveWorkspaceEdits,
	snapshotWorkspace,
} from "@bound/sandbox";
import type { DaemonControl, NetworkPolicyLayer } from "@bound/shared";
import { createAuxExternalTurn } from "./aux-external-turn.js";
import type { ExternalTurnDeps } from "./external-turn-deps.js";
import type { SandboxResult } from "./sandbox.js";

/** Keep the file-to-thread record with the thread that made an edit another writer's save stored. */
export function creditFileOwner(
	ctx: Pick<AppContext, "db" | "siteId"> & { logger: { warn: AppContext["logger"]["warn"] } },
) {
	return (path: string, owner: string): void => {
		if (owner.startsWith("terminal:")) return;
		try {
			trackFilePath(ctx.db, path, owner, ctx.siteId);
		} catch (error) {
			ctx.logger.warn("Failed to track file path", {
				filePath: path,
				threadId: owner,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
}

/** The single bash tool definition shared by all agent loops. */
export const sandboxTool: ToolDefinition = {
	type: "function",
	function: {
		name: "bms_bash",
		description:
			"Execute a command in the sandboxed shell. MCP tools are available as commands. Run standard shell commands too. Every command starts in /home/user; to run in a different directory pass the `cwd` parameter instead of prefixing the command with a `cd` (an inline `cd` only lasts for that one command).",
		parameters: {
			type: "object",
			properties: {
				command: {
					type: "string",
					description: "The shell command to execute",
				},
				timeout: {
					type: "number",
					description: "Timeout in milliseconds (default 300000)",
				},
				cwd: {
					type: "string",
					description:
						"Working directory for this command, restored afterward (defaults to /home/user). Relative paths resolve against the current directory. Use this instead of a leading `cd`.",
				},
				background: {
					type: "boolean",
					description:
						"Run the command (including an MCP command) in the background. Returns a placeholder with a background execution id immediately; the real output replaces it and re-wakes the thread when the command finishes. Cancel with the cancel tool's background_id. Not supported inside yard.",
				},
			},
			required: ["command"],
		},
	},
};

interface AuxLoopParentContext {
	clientTools?: AgentLoopConfig["clientTools"];
	connectionId?: string;
	/** Surface tag inherited from the dispatching loop (web, boundless, discord, ...). */
	platform?: string;
	/** Full per-session context block (boundless cwd/git/context files, when present). */
	systemPromptAddition?: string;
	/** Connector/platform-authored instructions from the dispatching loop. */
	platformInstructions?: string;
	/**
	 * Session-frozen prompt bytes (boundless git-context + context-files) the
	 * dispatching session declared; the aux system prompt carries them once.
	 */
	frozenSessionPrompt?: string;
	/** The connection that declared `frozenSessionPrompt` (#1085 R-ET78). */
	frozenSessionPromptConnectionId?: string;
	/**
	 * The dispatching loop's watchdog progress sink (#559). A synchronous aux
	 * turn is real work on the parent's behalf, so the nested loop's activity
	 * keeps the parent's inactivity watchdog fed.
	 */
	onActivity?: () => void;
	/**
	 * The dispatching loop's abort signal. A synchronous aux invocation blocks
	 * the parent in `await auxLoop.run()`, so the parent cannot observe its own
	 * abort until the child returns — the child must share the brake line.
	 * Without this, `agent:cancel` aborted the parent's controller while the
	 * nested aux kept issuing LLM calls for its full natural lifetime
	 * (observed live: ten minutes past three operator cancels).
	 */
	abortSignal?: AbortSignal;
}

export interface AgentLoopFactory {
	(config: AgentLoopConfig): MainAgentLoop;
	createAuxLoopRunner(parent: AuxLoopParentContext): NonNullable<ToolContext["auxLoopRunner"]>;
	/**
	 * #1085: the dispatcher an Antigravity turn's bridge calls run through, over the
	 * wake's thread, agent and tools, with this host's sandbox and tool registry.
	 */
	createBridgeDispatcher(turn: AgyBridgeTurn): AgyTurnDispatcher;
	/** Process-wide background tool runner (#384) shared by every loop. */
	backgroundTools: BackgroundToolManager;
	/** #1085 S5f: the process's external-turn holder, once `initServer` built it. */
	attachExternalTurnDeps?(deps: ExternalTurnDeps): void;
}

/**
 * Create a unified tool registry from all tool sources.
 * Assembles platform tools, client tools, agent tools, built-in file tools, and the sandbox bash tool
 * into a single Map keyed by tool name.
 *
 * Duplicate names are detected and logged as warnings; the first registration wins.
 */
export function createToolRegistry(
	builtInTools: Map<string, BuiltInTool> | undefined,
	clientTools: AgentLoopConfig["clientTools"],
	agentTools: RegisteredTool[],
	logger: AppContext["logger"],
	platformTools?: PlatformRegisteredTool[],
): Map<string, RegisteredTool> {
	const registry = new Map<string, RegisteredTool>();

	// Helper to register a tool and detect duplicates
	const registerTool = (name: string, tool: RegisteredTool): void => {
		if (registry.has(name)) {
			logger.warn(`[agent-factory] Duplicate tool registration: "${name}", keeping first`, {
				kind: tool.kind,
			});
			return;
		}
		registry.set(name, tool);
	};

	// 1. Register the sandbox (bash) tool first
	registerTool("bms_bash", {
		kind: "sandbox",
		toolDefinition: sandboxTool,
	});

	// 2. Register client tools
	if (clientTools) {
		for (const [name, toolDef] of clientTools.entries()) {
			registerTool(name, {
				kind: "client",
				toolDefinition: toolDef,
			});
		}
	}

	// 3. Register platform tools (with execute closures intact for MCP dispatch)
	if (platformTools) {
		for (const tool of platformTools) {
			const name = tool.toolDefinition.function.name;
			// Map MCP-spec hints (per the wire schema) onto the agent's local
			// retry-policy fields. Explicit static idempotent/readOnly take
			// precedence over the MCP-style hints when both are present.
			const idempotent = tool.idempotent ?? tool.annotations?.idempotentHint;
			const readOnly = tool.readOnly ?? tool.annotations?.readOnlyHint;
			registerTool(name, {
				kind: "platform",
				toolDefinition: tool.toolDefinition,
				execute: tool.execute,
				idempotent,
				readOnly,
				resolveAnnotations: tool.resolveAnnotations,
			});
		}
	}

	// 4. Register agent tools
	for (const tool of agentTools) {
		const name = tool.toolDefinition.function.name;
		registerTool(name, tool);
	}

	// 5. Register built-in file tools. Their static annotations (bms_read and
	// the other VFS readers are readOnly) must survive: resolveToolAnnotations
	// reads them for relay retries and stream-time precommit (#622).
	if (builtInTools) {
		for (const [name, tool] of builtInTools.entries()) {
			registerTool(name, {
				kind: "builtin",
				toolDefinition: tool.toolDefinition,
				execute: tool.execute,
				...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
				...(tool.idempotent !== undefined ? { idempotent: tool.idempotent } : {}),
			});
		}
	}

	return registry;
}

interface SandboxExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	env: Record<string, string>;
}

/** bms_bash first, then the built-in VFS file tools. */
function baseToolDefinitions(builtInTools: Map<string, BuiltInTool> | undefined): ToolDefinition[] {
	return [
		sandboxTool,
		...(builtInTools ? Array.from(builtInTools.values(), (t) => t.toolDefinition) : []),
	];
}

/**
 * The aux system-prompt note naming session client tools its persona's
 * allowlist withheld (#663). Exported for tests.
 */
function describeWithheldClientTools(withheld: string[]): string {
	return `This aux identity's tool allowlist withholds these tools that the dispatching client session offers: ${withheld.map((n) => `\`${n}\``).join(", ")}. They are absent by configuration, not by fault. If the errand needs one (for example a host shell to run commands), report that as a tooling boundary rather than working around it.`;
}

/**
 * #1085 S5f (Q1): an errand that may have run says so in its error, so a caller (a Yard
 * program, the parent model) does not retry it blindly.
 */
function mayHaveRunText(error: string | undefined, mayHaveRun: boolean): string | undefined {
	if (error === undefined || !mayHaveRun || /may have run/i.test(error)) return error;
	return `${error}; it may have run on the route host, so do not run it again blindly`;
}

function resolveMemoryLimits(appContext: AppContext): ToolContext["memoryLimits"] {
	const result = appContext.optionalConfig.memory;
	if (!result?.ok || !result.value) return undefined;
	const memory = result.value;
	return { pinnedCountCap: memory.pinned_count_cap, pinnedSizeCap: memory.pinned_size_cap };
}

/** This host's live `network` section as one network-policy merge layer (#590). */
function hostNetworkPolicyLayer(appContext: AppContext): NetworkPolicyLayer {
	const result = appContext.optionalConfig.network;
	if (!result) return null;
	return result.ok ? result.value : "invalid";
}

export function createAgentLoopFactory(
	appContext: AppContext,
	modelRouter: ModelRouter,
	sandbox: SandboxResult["sandbox"],
	clusterFsObj: ClusterFsResult | null,
	mcpClients?: Map<string, MCPClient>,
	/** Daemon self-control for the `daemon` tool (#532); absent -> the tool reports unavailable. */
	daemonControl?: DaemonControl | null,
	/** Web tool wiring (#169): vault key lookup for BYOK search provider keys. */
	webTools?: { resolveVaultKey?: VaultKeyResolver | null; webSearch?: WebSearchService },
	rolloutHubSiteId?: string | null,
): AgentLoopFactory {
	// #1085 S5f: set by initServer; foreground aux runs hand their turn to it once present.
	let externalTurnDeps: ExternalTurnDeps | null = null;
	// #169: one web search service per process so provider affinity and
	// cooldowns hold across every loop (main and aux).
	const resolveVaultKey = webTools?.resolveVaultKey ?? null;
	const webSearch =
		webTools?.webSearch ?? new WebSearchService({ db: appContext.db, resolveVaultKey });
	const webToolCtx = {
		hostNetworkPolicy: () => hostNetworkPolicyLayer(appContext),
		resolveVaultKey,
		webSearch,
		// #645: system-owned work acts for this host's operator too. Partial test
		// contexts may omit config; the system half of the principal still holds.
		operatorUserId: hostOperatorUserId(appContext.config),
	} satisfies Partial<ToolContext>;
	// #384: one dispatcher-owned background tool runner per process, shared by
	// every loop this factory produces (main and aux).
	const backgroundTools = new BackgroundToolManager({
		db: appContext.db,
		siteId: appContext.siteId,
		eventBus: appContext.eventBus,
		logger: appContext.logger,
	});
	// Process-lifetime VFS re-hydration closure, shared by every agent loop this
	// factory produces. The VFS (clusterFsObj.fs) is a per-host singleton, so what
	// has already been pulled from the files table is host-global, NOT
	// per-invocation. Called from each loop's HYDRATE_FS stage. Without this,
	// post-boot uploads (web Files tab, synced peer changes) never reach the live
	// sandbox until a restart re-runs hydrateWorkspace.
	const rehydrateFs = clusterFsObj
		? createVfsRehydrator(
				clusterFsObj.fs,
				appContext.db,
				(message, context) => appContext.logger.warn(`[workspace] ${message}`, context),
				appContext.eventBus,
			)
		: undefined;
	/**
	 * The sandbox adapter one agent loop drives. Each call owns its
	 * pre-snapshot, so concurrent loops (and an aux nested in a main loop) never
	 * share FS-persist baselines.
	 */
	const createLoopSandbox = (store: {
		threadId: string;
		taskId?: string;
		parentThreadId?: string;
		/** A read scope fixed by the caller's wake (#1085 R-ET76), used instead of resolving one. */
		readScope?: "all" | readonly string[] | null;
	}) => {
		let preSnapshot: Map<string, string> | null = null;
		let preVersion = -1;
		// Ends hydration's protection of this run's live edits (#929). Set from the
		// run's first pre-snapshot until its save.
		let closeBaseline: (() => void) | null = null;
		const saveTarget = (fs: ClusterFsResult["fs"]) => ({
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			fs,
			writer: store.threadId,
			dispatchedBy: store.parentThreadId,
			onStoredForOwner: creditFileOwner(appContext),
			warn: (message: string, context: Record<string, unknown>) =>
				appContext.logger.warn(`[workspace] ${message}`, context),
		});
		// Every workspace change this run makes is recorded as its own (#907).
		const author = { writer: store.threadId, dispatchedBy: store.parentThreadId };
		// The agent's own view of the workspace (#865), used by every host-side file
		// tool. Built from the same VFS handle the memory tracker wraps, so writes
		// through these tools reach FS_PERSIST.
		const callerFs = clusterFsObj
			? createCallerFs(
					clusterFsObj.fs,
					appContext.db,
					{
						threadId: store.threadId,
						taskId: store.taskId,
						operatorUserId: webToolCtx.operatorUserId,
					},
					store.readScope !== undefined ? { readScope: store.readScope } : {},
				)
			: undefined;
		const fs = callerFs && {
			...callerFs,
			writeFile: (...args: Parameters<typeof callerFs.writeFile>) =>
				asWorkspaceWriter(author, () => callerFs.writeFile(...args)),
			mkdir: (...args: Parameters<typeof callerFs.mkdir>) =>
				asWorkspaceWriter(author, () => callerFs.mkdir(...args)),
		};
		const builtInTools = fs ? createBuiltInTools(fs) : undefined;
		// bms_bash runs in the unkernel Linux guest, inside the loop store.
		const executor = sandbox?.executor ?? null;
		const runCommand = (
			cmd: string,
			opts?: Record<string, unknown>,
		): Promise<SandboxExecResult> => {
			if (!executor) throw new Error("sandbox execution not available");
			const cwd = typeof opts?.cwd === "string" ? opts.cwd : undefined;
			const signal = opts?.signal instanceof AbortSignal ? opts.signal : undefined;
			const timeoutMs =
				typeof opts?.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0
					? Math.floor(opts.timeout)
					: undefined;
			return executor
				.exec(cmd, {
					...(cwd ? { cwd } : {}),
					...(signal ? { signal } : {}),
					...(timeoutMs ? { timeoutMs } : {}),
					...(typeof opts?.onOutput === "function" && {
						onOutput: opts.onOutput as NonNullable<
							import("@bound/sandbox").UnkernelExecOptions["onOutput"]
						>,
					}),
				})
				.then(
					(r) =>
						({
							stdout: r.stdout,
							stderr: r.stderr,
							exitCode: r.exitCode,
							env: {},
						}) as SandboxExecResult,
				);
		};
		return {
			// Runs inside loopContextStorage so command handlers see the loop's
			// threadId/taskId (the unkernel executor captures the store at exec()
			// time for its bridged MCP commands). Results are normalized to
			// {stdout, stderr, exitCode, env}, so a relay request (remote MCP proxy
			// commands) or an MCP Apps binding rides the store side-channel and is
			// lifted back onto the result here.
			exec: sandbox
				? async (cmd: string, opts?: Record<string, unknown>): Promise<SandboxExecResult> => {
						const loopStore = {
							threadId: store.threadId,
							taskId: store.taskId,
							relayRequest: undefined as unknown | undefined,
							mcpApp: undefined as McpAppBinding | undefined,
							mcpCalls: undefined as McpCallRecord[] | undefined,
						};
						const result = await loopContextStorage.run(loopStore, () =>
							asWorkspaceWriter(author, () => runCommand(cmd, opts)),
						);
						// MCP dispatches the command made (#682) ride on every return shape,
						// relay requests included, so the loop can stamp them on the row.
						const mcpCalls =
							loopStore.mcpCalls && loopStore.mcpCalls.length > 0 ? loopStore.mcpCalls : undefined;
						if (loopStore.relayRequest && isRelayRequest(loopStore.relayRequest)) {
							const req = loopStore.relayRequest;
							loopStore.relayRequest = undefined;
							// The agent loop detects the relay request by shape (isRelayRequest).
							return (mcpCalls ? { ...req, mcpCalls } : req) as unknown as SandboxExecResult;
						}
						if (loopStore.mcpApp || mcpCalls) {
							return {
								...result,
								...(loopStore.mcpApp ? { mcpApp: loopStore.mcpApp } : {}),
								...(mcpCalls ? { mcpCalls } : {}),
							} as SandboxExecResult;
						}
						return result;
					}
				: undefined,
			checkMemoryThreshold: sandbox ? () => sandbox.checkMemoryThreshold() : undefined,
			// Runs at HYDRATE_FS before capturePreSnapshot, so the re-pull becomes
			// the OCC baseline and is never mistaken for an agent edit (invariant #5).
			rehydrateFs,
			writeFile: clusterFsObj
				? async (path: string, content: string): Promise<void> => {
						const fs = clusterFsObj.fs;
						const replaced = (await fs.exists(path)) ? await fs.readFileBuffer(path) : null;
						await asWorkspaceWriter(author, () => fs.writeFile(path, content));
						// This adapter writes tool offloads, whose pointers are published before
						// FS_PERSIST. Commit just this file; ordinary workspace edits stay staged.
						const previousHash = preSnapshot?.get(path);
						const after = await snapshotWorkspace(fs, { paths: [path] });
						// Rewriting identical bytes must still reach the store: the row's owner
						// may differ (#865).
						const before =
							previousHash && previousHash !== after.get(path)
								? new Map([[path, previousHash]])
								: new Map<string, string>();
						const saved = await saveWorkspaceEdits({
							...saveTarget(fs),
							before,
							after,
							covers: (candidate) => candidate === path,
							// Only this caller wrote the file, so its user is known (#865).
							createdBy: findThreadOwnerId(appContext.db, store.threadId),
						});
						if (saved.changes === 0 && saved.conflictPaths.length > 0) {
							// The stored file was kept, e.g. because another user owns it (#865).
							// Undo the write so the end-of-loop flush cannot store it there. If it
							// repeated a refused edit, the save has undone it already.
							await asWorkspaceWriter(author, async () => {
								if (!replaced) await fs.rm(path, { force: true });
								else if (!Buffer.from(content).equals(replaced)) await fs.writeFile(path, replaced);
							});
						}
						const hash = after.get(path);
						if (!hash || findFileByPathActive(appContext.db, path)?.content !== content) {
							throw new Error("Tool offload did not reach the file store");
						}
						preSnapshot?.set(path, hash);
					}
				: undefined,
			capturePreSnapshot: async (): Promise<void> => {
				if (!clusterFsObj) return;
				// Memoized per VFS mutation version: when nothing wrote the VFS since the
				// last snapshot (the common client-tool round-trip), this is a map copy,
				// not a read + SHA-256 pass over every file.
				const snap = await clusterFsObj.snapshot();
				if (closeBaseline && preSnapshot) {
					// The run hydrated again, e.g. because its model changed. Starting over
					// would take its edits so far for saved ones. The open baseline is this map.
					advanceBaseline(clusterFsObj.fs, appContext.db, preSnapshot, snap.hashes);
					return;
				}
				preSnapshot = snap.hashes;
				preVersion = snap.version;
				closeBaseline = openBaseline(clusterFsObj.fs, preSnapshot);
			},
			persistFs: async () => {
				if (!clusterFsObj || !preSnapshot) {
					return { changes: 0 };
				}
				// No mutation started or settled since the pre-snapshot, so the
				// post-snapshot would equal it and the diff would be empty. An edit an
				// earlier save could not store is already in both, and still needs a retry.
				try {
					if (
						preVersion === clusterFsObj.getMutationVersion() &&
						!hasUnsavedWork(clusterFsObj.fs, store.threadId)
					) {
						return { changes: 0, changedPaths: [] };
					}
					const post = await clusterFsObj.snapshot();
					const saved = await saveWorkspaceEdits({
						...saveTarget(clusterFsObj.fs),
						before: preSnapshot,
						after: post.hashes,
					});
					// Unsaved edits keep their own baseline, so this one can advance.
					preSnapshot = post.hashes;
					preVersion = post.version;
					return saved;
				} finally {
					closeBaseline?.();
					closeBaseline = null;
				}
			},
			fs,
			builtInTools,
		};
	};

	const createAuxLoopRunner = (
		parent: AuxLoopParentContext,
	): NonNullable<ToolContext["auxLoopRunner"]> => {
		const memoryLimits = resolveMemoryLimits(appContext);
		const topologyRole = resolveTopologyRole(appContext.optionalConfig) ?? "hub";
		// #201: an aux loop shares the VFS and sandbox but keeps its own
		// snapshot state so its FS persist cannot collide with the parent's.
		const auxCap = new ConcurrentCap(20);

		const rawAuxLoopRunner: ToolContext["auxLoopRunner"] = async (params) => {
			const auxSandbox = createLoopSandbox({
				threadId: params.threadId,
				parentThreadId: params.parentThreadId,
			});
			const { builtInTools } = auxSandbox;
			// #558: the nested loop observes BOTH brake lines — the dispatching
			// loop's own signal and a Yard caller's tree signal (deadline, parent
			// abort, run teardown).
			const auxAbortSignal = composeAbortSignals(parent.abortSignal, params.abortSignal);

			// Aux ToolContext with agentId set for memory namespace scoping.
			// Same lazy-registry pattern as the main path below: yard dispatches
			// yielded tool effects through the registry that is built FROM these
			// tools, so the accessor closes over a let-binding assigned after
			// construction. The aux registry already encodes the capability
			// boundary (EXCLUDED_TOOLS + allowlist), so a yard run inside an aux
			// sees exactly the aux's effective toolset — nested calls cannot
			// escalate back to the main agent's tools.
			let auxToolRegistry: Map<string, RegisteredTool> | undefined;
			const auxToolCtx: ToolContext = {
				db: appContext.db,
				siteId: appContext.siteId,
				eventBus: appContext.eventBus,
				logger: appContext.logger,
				threadId: params.threadId,
				modelRouter,
				fs: auxSandbox.fs,
				mcpClients,
				daemonControl,
				rolloutHubSiteId,
				memoryLimits,
				topologyRole,
				agentId: params.agentId,
				abortSignal: auxAbortSignal,
				onActivity: parent.onActivity,
				...webToolCtx,
				executeSandboxTool: async (command, timeout, cwd) => {
					if (!auxSandbox.exec) throw new Error("sandbox execution not available");
					return auxSandbox.exec(command, { timeout, cwd });
				},
				executeClientTool: (name, args, timeoutMs, signal, originCallId) =>
					dispatchAwaitableClientTool({
						db: appContext.db,
						eventBus: appContext.eventBus,
						siteId: appContext.siteId,
						threadId: params.threadId,
						toolName: name,
						args,
						originCallId,
						connectionId: parent.connectionId,
						// No session of its own: relay through the parent's (#295).
						sessionThreadId: params.parentThreadId,
						timeoutMs,
						signal,
						topologyRole,
					}),
				getToolRegistry: () => {
					if (!auxToolRegistry) throw new Error("aux tool registry accessed before construction");
					return auxToolRegistry;
				},
			};

			// Capability boundary — always excluded from aux toolset
			const EXCLUDED_TOOLS = new Set(["aux", "task", "cancel", "notify"]);
			const allAgentTools = createAgentTools(auxToolCtx);
			let filteredAgentTools = allAgentTools.filter(
				(t) => !EXCLUDED_TOOLS.has(t.toolDefinition.function.name),
			);
			if (params.allowlistedTools) {
				const allow = new Set(params.allowlistedTools);
				filteredAgentTools = filteredAgentTools.filter((t) =>
					allow.has(t.toolDefinition.function.name),
				);
			}

			// Inherit the dispatching thread's client (WS) tools so an aux running
			// under a boundless session can actually reach the operator's working
			// directory. Without this an aux only ever sees the sandboxed VFS and
			// cannot read the repo it was asked to investigate. Delivery works
			// because the WS layer falls back to the PARENT thread's subscriptions
			// (nothing ever subscribes to an aux thread), and AuxAgentLoop resolves
			// these inline instead of deferring — a nested loop has no re-wake path.
			const parentClientTools = parent.clientTools;
			const auxClientTools = (() => {
				if (!parentClientTools) return undefined;
				if (!params.allowlistedTools) return parentClientTools;
				const allow = new Set(params.allowlistedTools);
				const scoped = new Map(
					Array.from(parentClientTools.entries()).filter(([name]) => allow.has(name)),
				);
				return scoped.size > 0 ? scoped : undefined;
			})();
			const auxClientToolDefs = auxClientTools ? Array.from(auxClientTools.values()) : [];
			// A persona allowlist also scopes the session's client tools (#663): a
			// read-only persona dispatched from a boundless thread gets the file
			// readers but not `boundless_shell`. Name what it withheld so the aux
			// reports a tooling boundary instead of guessing at a missing shell.
			const withheldClientTools =
				parentClientTools && params.allowlistedTools
					? Array.from(parentClientTools.keys()).filter((name) => !auxClientTools?.has(name))
					: [];
			const auxSystemPromptAddition =
				withheldClientTools.length > 0
					? [parent.systemPromptAddition, describeWithheldClientTools(withheldClientTools)]
							.filter((part): part is string => !!part)
							.join("\n\n")
					: parent.systemPromptAddition;

			// Fail at dispatch rather than run an errand that cannot do its job
			// (#295): the parent is attached to a client session, the aux needs
			// client tools (no allowlist, or an allowlist naming a tool no server
			// path provides), and no session can serve them — no client tools
			// reached this loop, or there is neither a local connection nor a live
			// remote session host to relay to (invariant #21).
			const serverToolNames = new Set([
				sandboxTool.function.name,
				...(builtInTools ? builtInTools.keys() : []),
				...allAgentTools.map((t) => t.toolDefinition.function.name),
			]);
			const needsClientTools =
				!params.allowlistedTools ||
				params.allowlistedTools.some((name) => !serverToolNames.has(name));
			if (
				needsClientTools &&
				listClientSessionSiteIdsByThreadId(appContext.db, params.parentThreadId).length > 0
			) {
				const bindable =
					auxClientTools !== undefined &&
					(parent.connectionId !== undefined ||
						resolveClientSessionHost(appContext.db, params.parentThreadId, appContext.siteId) !==
							null);
				if (!bindable) {
					const reason = `client session unavailable for aux dispatch: parent thread ${params.parentThreadId} is attached to a client session, but no live session can serve this errand's client tools`;
					appContext.logger.warn("[aux] Rejected dispatch without a bindable client session", {
						threadId: params.threadId,
						parentThreadId: params.parentThreadId,
					});
					return { summary: `Error: ${reason}`, error: reason, rejected: true };
				}
			}

			const auxToolDefs = filteredAgentTools.map((t) => t.toolDefinition);
			auxToolRegistry = createToolRegistry(
				builtInTools,
				auxClientTools,
				filteredAgentTools,
				appContext.logger,
				undefined,
			);

			// #1085 S5f: a foreground errand's turn, owned by its seed (a background run brings
			// its own). No deadline: the parent's cancel, timeout or Yard tree stops it.
			const deps = externalTurnDeps;
			const seedMessageId = params.seedMessageId;
			const foreground =
				!params.externalTurn && deps && seedMessageId
					? createAuxExternalTurn({
							deps,
							db: appContext.db,
							siteId: appContext.siteId,
							logger: appContext.logger,
							seedMessageId,
							ownerUserId: params.userId,
							...(params.effort !== undefined && { effort: params.effort }),
							fileReadScope: () => {
								const scope = resolveReadScope(appContext.db, {
									threadId: params.threadId,
									operatorUserId: webToolCtx.operatorUserId,
								});
								return scope === "all" || scope === null ? scope : [...scope].sort();
							},
							...(auxAbortSignal && { stopSignal: auxAbortSignal }),
							stopOnExecutorTimeout: true,
							triggerMessageIds: [seedMessageId],
							// #559: the parent's watchdog, fed only on progress during the wait.
							...(parent.onActivity && { onActivity: parent.onActivity }),
							deliverNotifications: () =>
								deliverPendingAuxNotifications({
									db: appContext.db,
									siteId: appContext.siteId,
									hostName: appContext.hostName,
									threadId: params.threadId,
									logger: appContext.logger,
									eventBus: appContext.eventBus,
								}),
						})
					: null;
			const externalTurn = params.externalTurn ?? foreground?.hook;
			const auxLoop = new AuxAgentLoop(appContext, auxSandbox, modelRouter, {
				threadId: params.threadId,
				userId: params.userId,
				modelId: params.modelHint ?? undefined,
				// Invocation effort (aux invoke `effort`): highest runtime precedence.
				...(params.effort !== undefined && { effort: params.effort }),
				// Preserve the parent surface's complete injected context verbatim —
				// notably boundless cwd/git/context-file blocks.
				systemPromptAddition: auxSystemPromptAddition,
				frozenSessionPrompt: parent.frozenSessionPrompt,
				frozenSessionPromptConnectionId: parent.frozenSessionPromptConnectionId,
				// The aux identity replaces the main persona in the stable prefix.
				personaOverride: params.persona,
				platformInstructions: parent.platformInstructions,
				platform: parent.platform ?? "aux",
				tools: [...baseToolDefinitions(builtInTools), ...auxToolDefs, ...auxClientToolDefs],
				toolRegistry: auxToolRegistry,
				clientTools: auxClientTools,
				// Carries the parent's WS connection so the inline client-tool
				// dispatch takes the local path rather than resolving a relay host.
				connectionId: parent.connectionId,
				backgroundTools,
				// Couple the parent's brake line: agent:cancel aborts the parent's
				// controller, and a synchronous aux blocks the parent until it
				// returns — so the nested loop must observe the same signal.
				abortSignal: auxAbortSignal,
				// #559: aux turns are progress on the parent's behalf.
				onActivity: parent.onActivity,
				...(externalTurn && { externalTurn }),
			});

			const loopResult = await auxLoop.run();
			const end =
				loopResult.externalTurn !== undefined || loopResult.mayHaveRun === true
					? {
							...(loopResult.externalTurn && { externalTurn: loopResult.externalTurn }),
							...(loopResult.mayHaveRun === true && { mayHaveRun: true }),
						}
					: undefined;

			// Extended-thinking and tool-use turns persist a ContentBlock[] transcript
			// for provider replay. An aux result is its final visible assistant text,
			// not that private/internal persistence representation.
			const lastAssistant = appContext.db
				.prepare(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant' AND deleted = 0 ORDER BY created_at DESC LIMIT 1",
				)
				.get(params.threadId) as { content: string } | null;

			return {
				summary: lastAssistant ? extractAssistantText(lastAssistant.content) : "(no response)",
				// An aborted outcome names its cause (executor deadline, inactivity
				// watchdog, ...) so the aux tool metadata and an enclosing Yard
				// failure report it instead of an unexplained abort.
				error: mayHaveRunText(
					loopResult.outcome === "aborted"
						? (loopResult.error ??
								(loopResult.abortReason
									? `auxiliary agent loop was aborted: ${loopResult.abortReason}`
									: "auxiliary agent loop was aborted"))
						: loopResult.error,
					loopResult.mayHaveRun === true,
				),
				...(loopResult.refusal !== undefined && { refusal: loopResult.refusal }),
				// A parent-cancel abort is fatal to an enclosing Yard run: the typed
				// flag lets the aux tool mark it so Yard stops dispatching waves. An
				// external turn that was stopped (#1085) is such a cancel too, but it may
				// have run: `mayHaveRun` tells the aux tool to store the report so recovery
				// never runs the errand again. Any other external turn that may have run
				// (interrupted, timed out, erased, a hook throw) is a finished errand with
				// its error, never `aborted`.
				...(loopResult.outcome === "aborted" &&
				(loopResult.mayHaveRun !== true || loopResult.externalTurn?.kind === "stopped")
					? { aborted: true, ...(loopResult.mayHaveRun === true && { mayHaveRun: true }) }
					: {}),
				...(end && { externalTurnEnd: end }),
				...(foreground && {
					settle: (write: () => void) => {
						foreground.finish(end ?? {}, write);
					},
				}),
			};
		};

		// #201: wrap the runner with a concurrent-invocation cap so an agent
		// cannot spawn unbounded nested loops. The cap lives in this closure
		// and is shared across all invocations on this host.
		const auxLoopRunner: ToolContext["auxLoopRunner"] = async (params) => {
			if (!auxCap.acquire()) {
				const reason = `${auxCap.capacity} auxiliary agents started by this agent are already running, which is the limit. Invoke it again when one of them has finished.`;
				return { summary: `Error: ${reason}`, error: reason, notStarted: true };
			}
			try {
				return await rawAuxLoopRunner(params);
			} finally {
				auxCap.release();
			}
		};

		return auxLoopRunner;
	};

	const factory = (config: AgentLoopConfig): MainAgentLoop => {
		const loopSandbox = createLoopSandbox({ threadId: config.threadId, taskId: config.taskId });
		const builtInTools = loopSandbox.builtInTools;

		const platformToolDefs =
			config.platformTools?.map((tool) => ({
				type: "function" as const,
				function: {
					name: tool.toolDefinition.function.name,
					description: tool.toolDefinition.function.description,
					parameters: tool.toolDefinition.function.parameters,
				},
			})) ?? [];

		const memoryLimits = resolveMemoryLimits(appContext);
		const topologyRole = resolveTopologyRole(appContext.optionalConfig) ?? "hub";
		const auxLoopRunner = createAuxLoopRunner({
			clientTools: config.clientTools,
			connectionId: config.connectionId,
			platform: config.platform,
			systemPromptAddition: config.systemPromptAddition,
			frozenSessionPrompt: config.frozenSessionPrompt,
			frozenSessionPromptConnectionId: config.frozenSessionPromptConnectionId,
			platformInstructions: config.platformInstructions,
			abortSignal: config.abortSignal,
			onActivity: config.onActivity,
		});

		// Yard dispatches yielded tool effects through the same unified registry
		// the loop uses, but the registry is built FROM the agent tools — so the
		// yard factory receives a lazy accessor over a let-binding assigned below.
		let toolRegistry: Map<string, RegisteredTool> | undefined;
		const toolCtx: ToolContext = {
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
			threadId: config.threadId,
			taskId: config.taskId,
			modelRouter,
			fs: loopSandbox.fs,
			mcpClients,
			daemonControl,
			rolloutHubSiteId,
			memoryLimits,
			topologyRole,
			auxLoopRunner,
			abortSignal: config.abortSignal,
			onActivity: config.onActivity,
			...webToolCtx,
			backgroundTools,
			executeSandboxTool: async (command, timeout, cwd) => {
				if (!loopSandbox.exec) throw new Error("sandbox execution not available");
				return loopSandbox.exec(command, { timeout, cwd });
			},
			executeClientTool: (name, args, timeoutMs, signal, originCallId) =>
				dispatchAwaitableClientTool({
					db: appContext.db,
					eventBus: appContext.eventBus,
					siteId: appContext.siteId,
					threadId: config.threadId,
					toolName: name,
					args,
					originCallId,
					connectionId: config.connectionId,
					timeoutMs,
					signal,
					topologyRole,
				}),
			getToolRegistry: () => {
				if (!toolRegistry) throw new Error("tool registry accessed before construction");
				return toolRegistry;
			},
		};
		const agentTools = createAgentTools(toolCtx);

		// Create the unified tool registry for registry-based dispatch.
		// Platform tools are registered with their execute closures intact for MCP dispatch.
		toolRegistry = createToolRegistry(
			builtInTools,
			config.clientTools,
			agentTools,
			appContext.logger,
			config.platformTools,
		);

		return new MainAgentLoop(appContext, loopSandbox, modelRouter, {
			...config,
			tools: [...baseToolDefinitions(builtInTools), ...platformToolDefs],
			toolRegistry,
			backgroundTools,
		});
	};
	factory.createAuxLoopRunner = createAuxLoopRunner;
	factory.createBridgeDispatcher = (turn: AgyBridgeTurn): AgyTurnDispatcher => {
		const taskId = turn.taskId ?? undefined;
		// R-ET76, R-ET116: the wake's read scope, never one this host resolves again.
		const loopSandbox = createLoopSandbox({
			threadId: turn.threadId,
			...(taskId && { taskId }),
			readScope: turn.fileReadScope,
		});
		const allowed = new Set(turn.tools.map((t) => t.function.name));
		const memoryLimits = resolveMemoryLimits(appContext);
		const topologyRole = resolveTopologyRole(appContext.optionalConfig) ?? "hub";
		let toolRegistry: Map<string, RegisteredTool> | undefined;
		let clientTools: Map<string, ToolDefinition> | undefined;
		// R-ET133: closing the dispatcher aborts the calls still running, aux errands included.
		const controller = new AbortController();
		// R-ET128: a foreground `aux` call runs its errand here, as the native loop's does.
		const auxLoopRunner = factory.createAuxLoopRunner({
			abortSignal: controller.signal,
			get clientTools() {
				return clientTools;
			},
		});
		const toolCtx: ToolContext = {
			db: appContext.db,
			siteId: appContext.siteId,
			eventBus: appContext.eventBus,
			logger: appContext.logger,
			threadId: turn.threadId,
			...(taskId && { taskId }),
			modelRouter,
			fs: loopSandbox.fs,
			mcpClients,
			daemonControl,
			rolloutHubSiteId,
			memoryLimits,
			topologyRole,
			// An aux wake keeps its memory namespace (#201).
			agentId: turn.agent.kind === "aux" ? turn.agent.id : null,
			auxLoopRunner,
			abortSignal: controller.signal,
			...webToolCtx,
			backgroundTools,
			executeSandboxTool: async (command, timeout, cwd) => {
				if (!loopSandbox.exec) throw new Error("sandbox execution not available");
				return loopSandbox.exec(command, { timeout, cwd });
			},
			executeClientTool: (name, args, timeoutMs, signal, originCallId) =>
				dispatchAwaitableClientTool({
					db: appContext.db,
					eventBus: appContext.eventBus,
					siteId: appContext.siteId,
					threadId: turn.threadId,
					toolName: name,
					args,
					originCallId,
					timeoutMs,
					signal,
					topologyRole,
				}),
			getToolRegistry: () => {
				if (!toolRegistry) throw new Error("tool registry accessed before construction");
				return toolRegistry;
			},
		};
		const allAgentTools = createAgentTools(toolCtx);
		// Only the tools the wake's loop has: a bridge call never reaches more (R-ET116).
		const agentTools = allAgentTools.filter((t) => allowed.has(t.toolDefinition.function.name));
		const builtInTools = loopSandbox.builtInTools
			? new Map([...loopSandbox.builtInTools].filter(([name]) => allowed.has(name)))
			: undefined;
		// A wake tool no server path provides is a client tool of the thread's session.
		const serverToolNames = new Set([
			sandboxTool.function.name,
			...(loopSandbox.builtInTools ? loopSandbox.builtInTools.keys() : []),
			...allAgentTools.map((t) => t.toolDefinition.function.name),
		]);
		const wakeClientTools = new Map(
			turn.tools
				.filter((t) => !serverToolNames.has(t.function.name))
				.map((t) => [t.function.name, t as ToolDefinition] as const),
		);
		clientTools = wakeClientTools.size > 0 ? wakeClientTools : undefined;
		const registry = createToolRegistry(builtInTools, clientTools, agentTools, appContext.logger);
		if (!allowed.has("bms_bash")) registry.delete("bms_bash");
		toolRegistry = registry;
		const config = {
			threadId: turn.threadId,
			toolRegistry: registry,
			...(clientTools && { clientTools }),
			backgroundTools,
		};
		const dispatcher = new ToolCallDispatcher({
			ctx: () => appContext,
			sandbox: () => loopSandbox,
			config: () => config,
			currentTurnId: () => null,
		});
		return {
			runInline: (call, opts) => dispatcher.runInline(call, opts),
			// The bridge's calls edit the workspace as a loop's do: a baseline at open,
			// and FS_PERSIST of their edits at close.
			open: async () => {
				await loopSandbox.rehydrateFs?.();
				await loopSandbox.capturePreSnapshot();
			},
			close: async () => {
				// An errand that outlived the turn must not write after the save.
				controller.abort();
				await loopSandbox.persistFs();
			},
		};
	};
	factory.attachExternalTurnDeps = (deps: ExternalTurnDeps) => {
		externalTurnDeps = deps;
	};
	factory.backgroundTools = backgroundTools;
	return factory;
}

/** Combine optional abort signals into one (undefined when none are given). */
function composeAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (present.length === 0) return undefined;
	if (present.length === 1) return present[0];
	return AbortSignal.any(present);
}
