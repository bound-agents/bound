import type { AgentLoopConfig as LoopAgentLoopConfig } from "@bound/loop";

/**
 * Agent-side loop configuration: the reusable `@bound/loop` contract plus
 * bound-specific prompt inputs.
 */
export interface AgentLoopConfig extends LoopAgentLoopConfig {
	/** Requester-local correlation for a scheduler wakeup, never sent to the executor. */
	wakeupMessageId?: string;
	/** The claimed intake message that started a relayed intake turn (#936). */
	intakeMessageId?: string;
	/**
	 * Session-frozen prompt bytes declared by the client session (boundless:
	 * the exact `<git-context>` + `<context-files>` blocks read at attach).
	 * Assembled once into the cached system prompt, never the varying tail.
	 */
	frozenSessionPrompt?: string;
	/**
	 * The connection that declared `frozenSessionPrompt` (#1085 R-ET78). An external
	 * wake labels the prompt with this connection's satellite and directory; tool
	 * routing keeps using `connectionId`.
	 */
	frozenSessionPromptConnectionId?: string;
	/**
	 * #748: an event firing's intake fold, deferred to the loop. The loop calls
	 * `fold` once, after it has assembled the rest of the turn, with the tokens
	 * that remain under the turn's truncation target. The scheduler's closure
	 * claims the intake rows that fit, persists the `<task-wakeup>` row, and
	 * acknowledges the claims; rows that do not fit stay pending. A loop that
	 * never assembles a frame (model resolution failed) never folds, so the
	 * firing fails with every row still pending.
	 */
	eventWakeup?: { fold(budgetTokens: number): { folded: number } };
	/**
	 * Per-invocation reasoning effort (aux `invoke` `effort`). Highest runtime
	 * precedence; validated against `REASONING_EFFORT_LEVELS` at the tool
	 * boundary. Forwarded on a relay payload; the executing host applies the
	 * model's reasoning gates.
	 */
	effort?: string;
	/**
	 * The client messages of the executor turn this loop runs, read when it writes an alert, so
	 * that the alert names its run (#1002). Absent, or returning undefined: it names none.
	 */
	turnMessages?: () => import("@bound/shared").NumberedMessage[] | undefined;
	/**
	 * Dispatcher-owned background runner (#384). When set, `background: true`
	 * on a sandbox (`bms_bash`, MCP bridge commands) or client tool
	 * (`boundless_shell`, ...) returns a placeholder immediately and the tool
	 * runs out of band; absent, such calls are refused with an error.
	 */
	backgroundTools?: import("./background-tools").BackgroundToolManager;
	/**
	 * #1085 step 9 S5d: hands a run whose first resolution lands on an admitted
	 * external route to the caller's external-turn runner. Absent: unchanged runs.
	 */
	externalTurn?: import("./external-turn-runner").ExternalTurnHook;
}

export type {
	AgentLoopResult,
	AgentLoopState,
	ClientToolCallRequest,
	DeferredToolResult,
	RegisteredTool,
	ToolResultWithMetadata,
} from "@bound/loop";
export {
	isClientToolCallRequest,
	isDeferredToolResult,
	isToolResultWithMetadata,
	VALID_TRANSITIONS,
} from "@bound/loop";

/**
 * Context passed to native agent tool factories.
 * Extends the fields needed by all tool closures (db, siteId, eventBus, logger, threadId, taskId, modelRouter).
 * Uses inline import() types to avoid circular dependencies.
 */
export interface ToolContext {
	/**
	 * Daemon self-control (#532): drained supervised restart and local-build
	 * rollover for the `daemon` tool. Wired by `bound start`; absent elsewhere,
	 * and the tool then reports it unavailable.
	 */
	daemonControl?: import("@bound/shared").DaemonControl | null;
	db: import("bun:sqlite").Database;
	siteId: string;
	eventBus: import("@bound/shared").TypedEventEmitter;
	logger: import("@bound/shared").Logger;
	threadId?: string;
	taskId?: string;
	/**
	 * The executing host's operator (`users.id` of `allowlist.default_web_user`).
	 * System-owned work acts for this user as well as `SYSTEM_TASK_OWNER`, so
	 * `notify` / `task(schedule)` may cross between the two (#645). Absent:
	 * only the `SYSTEM_TASK_OWNER` half of that principal is recognized.
	 */
	operatorUserId?: string;
	modelRouter?: import("@bound/llm").ModelRouter;
	/** The workspace as this caller may see it (#865); see `createCallerFs`. */
	fs?: import("./file-access").ToolFileSystem;
	/**
	 * Live local MCP clients (#514): lets `skill read` / `activate` fetch an
	 * MCP-served skill from a server connected on this host. Servers owned by a
	 * peer are reached over the `resource_read` relay instead.
	 */
	mcpClients?: Map<string, import("./mcp-client").MCPClient>;
	/**
	 * Caps on pinned-memory creation/promotion (issue #101). When absent the
	 * enforcement code falls back to DEFAULT_PINNED_COUNT_CAP /
	 * DEFAULT_PINNED_SIZE_CAP, so the feature is enabled by default even on
	 * ToolContext construction sites that do not wire config.
	 */
	memoryLimits?: { pinnedCountCap: number; pinnedSizeCap: number };
	/**
	 * Cluster topology role of this host (`"hub"` / `"spoke"`), or undefined when
	 * sync is not configured. Lets `clusterinfo` name which node is the hub —
	 * resolution is gated on this (see `resolveHubSiteId`), because an ungated
	 * `sync_state` read misidentifies the hub as one of its own spokes.
	 */
	topologyRole?: import("./topology.js").TopologyRole;
	/** Hub identity used by the local rollout reconciler; null means unresolved. */
	rolloutHubSiteId?: string | null;
	/** `logs` tool: local log dir override (tests); defaults to the daemon's `<cwd>/logs`. */
	logDir?: string;
	/** `logs` tool: supervisor log directory override (tests). */
	serviceLogDir?: string;
	/** `logs` tool: foreground wait for a peer's `log_search` answer (tests). */
	logSearchTimeoutMs?: number;
	/**
	 * #201: auxiliary-agent namespace. NULL (or undefined) = main agent; a
	 * non-null value scopes all memory reads/writes to the aux identity's
	 * namespace. Set by the nested loop when running an aux thread.
	 */
	agentId?: string | null;
	/**
	 * The dispatching loop's abort signal (#558). A Yard root links its tree
	 * controller to it, so cancelling the turn cancels every in-flight effect
	 * (including spawned aux loops), not just the outer await.
	 */
	abortSignal?: AbortSignal;
	/**
	 * Progress sink for the dispatching loop's inactivity watchdog (#559).
	 * Long-running tools (Yard lifecycle events, nested aux turns) call it as
	 * real work advances; tools that never call it stay bounded by the
	 * watchdog instead of a blind timer.
	 */
	onActivity?: () => void;
	/**
	 * #201 Car C: factory that constructs and runs an AuxAgentLoop for an aux
	 * invocation. Provided by agent-factory where AppContext/sandbox/ModelRouter
	 * are available. When absent, invoke creates + seeds the thread but cannot
	 * run the nested loop (returns the thread handle for later execution).
	 */
	auxLoopRunner?: (params: {
		threadId: string;
		agentId: string;
		persona: string;
		modelHint: string | null;
		/** Invocation reasoning effort (aux `invoke` `effort`), already validated. */
		effort?: string;
		allowlistedTools: string[] | null;
		instructions: string;
		userId: string;
		parentThreadId: string;
		/**
		 * Caller-scoped cancellation (#558): a Yard tree's signal. The runner
		 * composes it with the dispatching loop's own abort signal.
		 */
		abortSignal?: AbortSignal;
		/** #1085 S5f: the run's external-turn hook (background aux runs). */
		externalTurn?: import("./external-turn-runner").ExternalTurnHook;
		/** #1085 S5f: a foreground errand's seed, which owns its external turn. */
		seedMessageId?: string;
	}) => Promise<{
		summary: string;
		error?: string;
		/** The runner refused to start the errand (e.g. no bindable client session, #295). */
		rejected?: boolean;
		/** Too many auxes were running, so this one never started (#974). Catchable in a Yard. */
		notStarted?: boolean;
		/** The errand's loop ended `aborted` because the parent loop was cancelled. */
		aborted?: boolean;
		/**
		 * With `aborted`: the stop ended an external turn that may have run on its route
		 * host (#1085). Still fatal to a Yard run, but the errand is never run again.
		 */
		mayHaveRun?: boolean;
		/** Why a safety filter stopped the final reply. Not an error: the run is not repeated. */
		refusal?: string;
		/** #1085 S5f: the loop's external-turn end, for the caller's mark or retire. */
		externalTurnEnd?: {
			externalTurn?: { kind: string; take: string | null };
			mayHaveRun?: boolean;
		};
		/**
		 * #1085 S5f: a foreground run's end. Runs `write` (the stored report, or nothing) and
		 * marks or retires the external turn in one transaction; a release writes nothing.
		 */
		settle?: (write: () => void) => void;
	}>;
	/**
	 * Yard: lazy accessor for the unified tool registry the current loop
	 * dispatches through. Set by agent-factory AFTER the registry is
	 * constructed (the registry contains the agent tools, so it cannot exist
	 * when the tool factories run — the closure breaks the cycle). When
	 * absent, the yard tool refuses to run rather than dispatching against a
	 * partial toolset.
	 */
	getToolRegistry?: () => Map<string, import("@bound/loop").RegisteredTool>;
	/**
	 * Yard seam for sandbox-kind tools (`bms_bash`, including MCP bridge
	 * subcommands). Registry entries intentionally carry no execute closure —
	 * the loop owns sandbox execution, timeout, and relay behavior — so Yard
	 * receives the SAME executor from agent-factory instead of growing a
	 * special-case command runner.
	 */
	executeSandboxTool?: (
		command: string,
		timeout?: number,
		cwd?: string,
	) => Promise<{
		stdout?: string;
		stderr?: string;
		exitCode?: number;
	}>;
	/**
	 * #384: the process-wide background tool runner, so `cancel` can stop an
	 * in-flight background execution by its id.
	 */
	backgroundTools?: import("./background-tools").BackgroundToolManager;
	/**
	 * Yard seam for client-kind tools. Executes through the existing local WS
	 * dispatch or cross-host client_tool/client_result relay and resolves
	 * inline, consuming the generated tool-result wake so no second agent loop
	 * runs the same thread.
	 */
	executeClientTool?: (
		name: string,
		args: Record<string, unknown>,
		timeoutMs: number,
		signal?: AbortSignal,
		/** Id of the model's tool call this serves (#958). */
		originCallId?: string,
	) => Promise<{ content: string; isError: boolean } | null>;
	/**
	 * This host's own `network` config section as one merge layer (#590):
	 * `null` unset, `"invalid"` failed validation. The web tools merge it with
	 * the replicated cluster policy on every call. Absent -> unset.
	 */
	hostNetworkPolicy?: () => import("@bound/shared").NetworkPolicyLayer;
	/**
	 * Vault key lookup for opening replicated credentials (#493), used by
	 * `web_search` to read BYOK provider keys. Absent -> env fallback only.
	 */
	resolveVaultKey?: import("@bound/core").VaultKeyResolver | null;
	/**
	 * Process-wide web search service (#169), shared so provider session
	 * affinity and cooldowns survive across loops. Absent -> a per-tool service.
	 */
	webSearch?: import("./web-search/service.js").WebSearchService;
	/**
	 * Test seam for the web tools' SSRF-guarded transport. Production leaves it
	 * unset and uses DNS plus the pinned Node HTTP(S) transport.
	 */
	webTransport?: {
		resolveHost?: import("@bound/core").ResolveHost;
		fetchValidatedUrl?: import("@bound/core").FetchValidatedUrl;
	};
}
