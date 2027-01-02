import type {
	BoundClient,
	ClusterModelInfo,
	ModelRoutingInfo,
	TurnProvenanceInfo,
} from "@bound/client";
import type { ContentBlock } from "@bound/llm";
import type { Message } from "@bound/shared";
import { effortChoices } from "@bound/shared/reasoning-ladder";
import { Box, type DOMElement, useBoxMetrics } from "ink";
import type React from "react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { type McpServerConfig, saveMcpConfig } from "../config";
import type { AppLogger } from "../logging";
import type { ApprovalQueue } from "../mcp/approval";
import type { ElicitationQueue } from "../mcp/elicitation";
import type { McpServerManager } from "../mcp/manager";
import { createInstalledBuildCheck, type InstalledBuildCheck } from "../session/installed-build";
import {
	DRAFT_VIEW_THREAD_ID,
	type MaterializeDeps,
	materializeDraftThread,
} from "../session/materialize";
import { transitionThread } from "../session/transition";
import { UpgradeReexecGate } from "../session/upgrade-reexec";
import { checkLowboxAvailable } from "../tools/lowbox-runtime";
import { checkSandboxAvailable } from "../tools/sandbox";
import { SandboxOverrideStore } from "../tools/sandbox-override";
import {
	recordSandboxOverride,
	resetSandboxOverrideNotice,
	takeResetSandboxOverride,
} from "../tools/sandbox-override-marker";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";
import type { ToolHandler } from "../tools/types";
import { ApprovalPrompt, useApprovalCurrent } from "./components/ApprovalPrompt";
import { ElicitationPrompt, useElicitationCurrent } from "./components/ElicitationPrompt";
import { useCancelHandler } from "./hooks/useCancelHandler";
import { useConnectionState } from "./hooks/useConnectionState";
import { useFullscreenTerminal } from "./hooks/useFullscreenTerminal";
import { useMcpServers } from "./hooks/useMcpServers";
import { useMessages } from "./hooks/useMessages";
import { useStreamingToolInputs } from "./hooks/useStreamingToolInputs";
import { useTerminalSize } from "./hooks/useTerminalSize";
import { localAbortControllers, useToolCalls } from "./hooks/useToolCalls";
import {
	effortSavedMessage,
	effortShowMessage,
	effortUnknownMessage,
	effortUnsupportedMessage,
	modelReasoningFor,
	statusEffortLabel,
} from "./util/effort";
import {
	annotateMessagesWithProvenance,
	availabilityLabel,
	buildLogicalModelIndex,
	buildMessageProvenanceMap,
	buildSiteHostIndex,
	describeTurnProvenance,
	latestFinishedTurn,
	modelAvailability,
	toLogicalModel,
} from "./util/model-provenance";
import { type ModelCandidate, resolveModelName } from "./util/resolve-model";
import { formatThreadTitleForTerminal, TerminalTitleController } from "./util/terminal-title";
import { ChatView } from "./views/ChatView";
import { InspectorView } from "./views/InspectorView";
import { McpView } from "./views/McpView";
import { type PickerMode, PickerView } from "./views/PickerView";
import { truncateLabel } from "./views/picker-label";

/** Smallest approval card: borders, header, one argument line, notice, controls. */
const APPROVAL_MIN_CARD_ROWS = 6;
/** Chat rows (composer and footer) kept on screen below an open prompt. */
const CHAT_MIN_ROWS_BELOW_PROMPT = 4;
const NULL_TERMINAL_TITLE = new TerminalTitleController(
	{ isTTY: false, write: () => undefined },
	{ TERM: "dumb" },
);
type AppView = "chat" | "mcp" | "picker" | "inspector";
interface AppState {
	view: AppView;
	pickerMode?: PickerMode;
	/** The session's thread, or null for a draft session not yet materialized (#541). */
	threadId: string | null;
	/**
	 * Bumped by thread switches and /clear, not by materializing a draft, so
	 * the first send keeps the same ChatView (input, scroll) mounted.
	 */
	viewEpoch: number;
	model: string | null;
	degraded: boolean;
	bannerMessage: string | null;
	bannerType: "error" | "info" | null;
}
type AppAction =
	| { type: "SET_VIEW"; view: AppView; pickerMode?: PickerMode }
	| { type: "SET_THREAD"; threadId: string | null }
	| { type: "MATERIALIZE_THREAD"; threadId: string }
	| { type: "SET_MODEL"; model: string }
	| { type: "SET_BANNER"; message: string | null; bannerType: "error" | "info" | null }
	| { type: "DISMISS_BANNER" }
	| { type: "SET_DEGRADED"; degraded: boolean };

function appReducer(state: AppState, action: AppAction): AppState {
	switch (action.type) {
		case "SET_VIEW":
			return { ...state, view: action.view, pickerMode: action.pickerMode };
		case "SET_THREAD":
			return {
				...state,
				threadId: action.threadId,
				viewEpoch: state.viewEpoch + 1,
				view: "chat",
			};
		case "MATERIALIZE_THREAD":
			return { ...state, threadId: action.threadId };
		case "SET_MODEL":
			return { ...state, model: action.model };
		case "SET_BANNER":
			return { ...state, bannerMessage: action.message, bannerType: action.bannerType };
		case "DISMISS_BANNER":
			return { ...state, bannerMessage: null, bannerType: null };
		case "SET_DEGRADED":
			return { ...state, degraded: action.degraded };
		default:
			return state;
	}
}

export interface AppProps {
	client: BoundClient | null;
	/**
	 * The launch thread, or null for a draft session (#541): no thread exists
	 * until the first message is sent.
	 */
	threadId: string | null;
	configDir: string;
	cwd: string;
	/**
	 * Short git SHA of the running build (or "dev" when running from source).
	 * Surfaced in the session-log splash header so the operator can identify
	 * the binary version they're talking to without leaving the TUI.
	 */
	commitHash: string;
	hostname: string;
	mcpManager: McpServerManager;
	/** Queue of server-initiated MCP elicitations (#525) the TUI prompts for. */
	elicitations?: ElicitationQueue;
	/** Approval prompts for boundless-local MCP tools listed in `confirm` (#839). */
	approvals?: ApprovalQueue;
	mcpConfigs: McpServerConfig[];
	logger: AppLogger;
	initialMessages: Message[];
	model: string | null;
	toolHandlers: Map<string, ToolHandler>;
	/** Initial title fetched during startup, used before the first refresh poll. */
	initialThreadTitle?: string | null;
	/** Terminal title controller owned by boundless.tsx so shutdown can restore it. */
	terminalTitle?: TerminalTitleController;
	/** Context files injected into the system prompt during thread transitions. */
	contextFiles?: string[];
	/** Resolved shell for the bash-family tool (streaming + spawn invocation). */
	shell: ResolvedShell;
	/** Resolved filesystem sandbox policy for the bash-family tool. */
	sandbox: ResolvedSandboxConfig;
	/**
	 * Per-thread sandbox override store (the `/sandbox` TUI command). Session-
	 * scoped, operator-only. The tool-call hook reads it through a thread-pinned
	 * read-only resolver; the `/sandbox` dispatch in ChatView mutates it.
	 */
	sandboxOverrides?: SandboxOverrideStore;
	/**
	 * Called once, between turns, after the daemon reconnects on a different
	 * build (#344), with the thread the TUI is on at that moment (#438), or
	 * null for a draft session (#541). boundless.tsx unmounts and re-execs
	 * itself with `--attach <threadId>` (no `--attach` for a draft).
	 */
	onDaemonUpgraded?: (threadId: string | null) => void;
	/**
	 * Waits until the binary the re-exec runs reports the daemon's new build
	 * (#814). Defaults to probing the compiled boundless with `--version`.
	 */
	awaitInstalledBuild?: InstalledBuildCheck;
	/** Called whenever /clear, a thread switch, or a first send changes the thread (#438, #541). */
	onActiveThreadChange?: (threadId: string | null) => void;
	/** Override draft materialization deps (lock, session registry) for tests. */
	materializeDeps?: Partial<MaterializeDeps>;
	/**
	 * Read-only observer session (`--observe`, #759): subscribes without ever
	 * becoming the thread's tool session, and holds no thread lock.
	 */
	observe?: boolean;
}

/**
 * App: Root TUI component with state management and Ctrl-C integration.
 *
 * Composes all hooks and views, implements CancelStateMachine for Ctrl-C handling.
 * Routes views based on current mode (chat/mcp/picker).
 */
export function App({
	client,
	threadId: initialThreadId,
	configDir,
	cwd,
	commitHash,
	hostname,
	mcpManager,
	elicitations,
	approvals,
	mcpConfigs: initialMcpConfigs,
	logger,
	initialMessages,
	model: initialModel,
	toolHandlers,
	initialThreadTitle = null,
	terminalTitle = NULL_TERMINAL_TITLE,
	contextFiles,
	shell,
	sandbox,
	sandboxOverrides: providedSandboxOverrides,
	onDaemonUpgraded,
	awaitInstalledBuild,
	onActiveThreadChange,
	materializeDeps,
	observe = false,
}: AppProps): React.ReactElement {
	// Callers that don't wire the store (tests, embedded renders) get a private
	// session-scoped one, so `/sandbox` still works and the tool path still reads
	// through a resolver.
	const [fallbackSandboxOverrides] = useState(
		() =>
			new SandboxOverrideStore(
				observe
					? {}
					: { onChange: (id, override) => recordSandboxOverride(configDir, id, override) },
			),
	);
	const sandboxOverrides = providedSandboxOverrides ?? fallbackSandboxOverrides;
	// `/mcp` edits replace the server list for this session and later attaches.
	const [mcpConfigs, setMcpConfigs] = useState(initialMcpConfigs);
	// R-BL18: persist to mcp.json, then reconcile the running servers. The
	// manager's status events rebuild the tool set and re-send session:configure.
	const handleMcpConfigChange = async (next: McpServerConfig[]) => {
		saveMcpConfig(configDir, { servers: next });
		setMcpConfigs(next);
		const result = await mcpManager.reload(next);
		if (result.failed.length > 0) {
			throw new Error(`Could not start ${result.failed.join(", ")}`);
		}
	};
	const [state, dispatch] = useReducer(appReducer, {
		view: "chat",
		threadId: initialThreadId,
		viewEpoch: 0,
		model: initialModel,
		degraded: false,
		bannerMessage: null,
		bannerType: null,
	});
	// Thread-keyed views and hooks take a string; a draft session uses a local
	// key that never matches server traffic or reaches a thread endpoint.
	const viewThreadId = state.threadId ?? DRAFT_VIEW_THREAD_ID;

	// The viewed thread, read by event handlers that must drop other threads'
	// traffic (aux threads, a thread we just left). Updated during render so a
	// handler never sees a stale id after a switch commits.
	const viewedThreadRef = useRef(viewThreadId);
	viewedThreadRef.current = viewThreadId;
	// The session's thread (null in draft), for the upgrade gate's restart target.
	const activeThreadRef = useRef(state.threadId);
	activeThreadRef.current = state.threadId;

	// Wire in React hooks for state management
	const { messages, clearMessages, replaceMessages, appendPendingUserMessage } = useMessages(
		client,
		initialMessages,
		viewedThreadRef,
	);
	// Alternate screen + mouse tracking + exit summary (#322).
	useFullscreenTerminal(state.threadId, messages);
	const { inFlightTools, abortAll } = useToolCalls(
		client,
		toolHandlers,
		hostname,
		cwd,
		shell,
		sandbox,
		// Thread-pinned, read-only resolver: the ONLY sandbox control the tool path
		// sees. It reads the live `/sandbox` override for THIS thread at command
		// time and cannot mutate it (see sandbox-override.ts). Rebuilt when the
		// viewed thread changes so /attach and /clear see the right thread's state.
		useMemo(() => sandboxOverrides.resolverFor(viewThreadId), [sandboxOverrides, viewThreadId]),
		state.threadId ?? undefined,
		logger,
		approvals?.approve,
	);
	const { runningCount: mcpServerCount } = useMcpServers(mcpManager);
	const connectionState = useConnectionState(client);

	// Ctrl-C hint state
	const [ctrlCHint, setCtrlCHint] = useState<string | null>(null);

	const dismissModal = useCallback(() => {
		if (state.view !== "chat") {
			dispatch({ type: "SET_VIEW", view: "chat" });
			return true;
		}
		return false;
	}, [state.view]);

	const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const showHint = useCallback((message: string, durationMs = 2000) => {
		setCtrlCHint(message);
		if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
		hintTimerRef.current = setTimeout(() => {
			hintTimerRef.current = null;
			setCtrlCHint(null);
		}, durationMs);
	}, []);
	useEffect(
		() => () => {
			if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
		},
		[],
	);

	// Ctrl-C handling via CancelStateMachine
	const { stateMachine } = useCancelHandler({
		client,
		threadId: viewThreadId,
		abortAll,
		dismissModal,
		showHint,
		showError: (message) => dispatch({ type: "SET_BANNER", message, bannerType: "error" }),
	});

	// Keep modal state in sync (an effect, not a render-time mutation)
	useEffect(() => {
		stateMachine.modalOpen = state.view !== "chat";
	}, [stateMachine, state.view]);

	// Track whether the agent loop is processing (for thinking indicator)
	const [isProcessing, setIsProcessing] = useState(false);
	// Tool calls whose arguments are still streaming from the model (#246).
	const streamingToolInputs = useStreamingToolInputs(client, viewThreadId);
	// Model actually serving the live turn (`thread:status.model`, #392). Kept
	// apart from `state.model` (what the session requests) so a fallback
	// substitute shows in the status bar without changing the next request.
	const [servingModelId, setServingModelId] = useState<string | null>(null);
	// Bumped when a turn finishes, so provenance re-loads for the new turn.
	const [turnsCompleted, setTurnsCompleted] = useState(0);
	const wasActiveRef = useRef(false);
	useEffect(() => {
		// A new thread starts idle: a spinner from the thread we left (whose
		// inactive status we will never receive now) must not carry over.
		setIsProcessing(false);
		setServingModelId(null);
		wasActiveRef.current = false;
		if (!client) return;
		const handler = (data: { thread_id: string; active: boolean; model?: string | null }) => {
			if (data.thread_id === state.threadId) {
				setIsProcessing(data.active);
				if (data.active) {
					if (data.model) setServingModelId(data.model);
				} else if (wasActiveRef.current) {
					setTurnsCompleted((n) => n + 1);
				}
				wasActiveRef.current = data.active;
			}
		};
		client.on("thread:status", handler);
		return () => {
			client.off("thread:status", handler);
		};
	}, [client, state.threadId]);

	// Server `error` frames (`{ type: "error", code, message }`, #402) â e.g. a
	// rejected `message:send`. Surface them in the error banner and drop the
	// thinking indicator: a rejected send never starts a turn, so no inactive
	// `thread:status` would ever clear it. Socket-level `error` events carry no
	// string `code` and are left to the reconnect loop.
	useEffect(() => {
		if (!client) return;
		const handler = (data: unknown) => {
			if (typeof data !== "object" || data === null) return;
			const err = data as { code?: unknown; message?: unknown };
			if (typeof err.code !== "string" || typeof err.message !== "string") return;
			// #759: a result for a call the daemon already settled (cancelled, or
			// re-delivered to another session). Nothing is left to pair or wait on,
			// and no turn state changes, so it is not an operator-facing error.
			if (err.code === "unknown_call_id") {
				logger.warn("tool_result_unknown_call_id", { message: err.message });
				return;
			}
			setIsProcessing(false);
			dispatch({
				type: "SET_BANNER",
				message: `Server error: ${err.message}`,
				bannerType: "error",
			});
		};
		client.on("error", handler);
		return () => {
			client.off("error", handler);
		};
	}, [client, logger]);

	// #695: a newer boundless session with the same satellite ref attached to
	// this thread, so the daemon dropped our subscription. Live status and tool
	// calls no longer reach this client; say so instead of looking idle.
	// `/attach` on the same thread resubscribes and takes the thread back.
	const evictedRef = useRef(false);
	useEffect(() => {
		evictedRef.current = false;
		if (!client) return;
		const onEvicted = (data: unknown) => {
			const evicted = data as { thread_id?: unknown };
			if (evicted.thread_id !== state.threadId) return;
			evictedRef.current = true;
			setIsProcessing(false);
			dispatch({
				type: "SET_BANNER",
				message:
					"Detached: another boundless session with this directory name took over this thread. Dismiss this banner, then run /attach and pick this thread to take it back, or start from a differently named directory to run both.",
				bannerType: "error",
			});
		};
		client.on("session:evicted", onEvicted);
		return () => {
			client.off("session:evicted", onEvicted);
		};
	}, [client, state.threadId]);

	// #387: a turn parked on a single-route usage limit. Show the reset time in
	// the info banner; a resume, a superseding send, or a cancel clears it.
	useEffect(() => {
		if (!client) return;
		const onParked = (data: unknown) => {
			const park = data as { thread_id?: unknown; model?: unknown; resets_at?: unknown };
			if (park.thread_id !== state.threadId) return;
			if (typeof park.model !== "string" || typeof park.resets_at !== "string") return;
			setIsProcessing(false);
			dispatch({
				type: "SET_BANNER",
				message: `Waiting for ${truncateLabel(park.model, 40)} quota reset at ${new Date(park.resets_at).toLocaleString()} (send a message or /model to override)`,
				bannerType: "info",
			});
		};
		const onCleared = (data: unknown) => {
			const cleared = data as { thread_id?: unknown };
			if (cleared.thread_id !== state.threadId) return;
			dispatch({ type: "SET_BANNER", message: null, bannerType: null });
		};
		client.on("llm:rate_limit_parked", onParked);
		client.on("llm:rate_limit_park_cleared", onCleared);
		return () => {
			client.off("llm:rate_limit_parked", onParked);
			client.off("llm:rate_limit_park_cleared", onCleared);
		};
	}, [client, state.threadId]);

	// #344: the daemon came back on a different build. Re-exec between turns so
	// this client's tool schemas match the upgraded daemon. The gate fires onto
	// the thread viewed at fire time, never the launch thread (#438).
	const onDaemonUpgradedRef = useRef(onDaemonUpgraded);
	onDaemonUpgradedRef.current = onDaemonUpgraded;
	const upgradeGateRef = useRef<UpgradeReexecGate | null>(null);
	if (upgradeGateRef.current === null && onDaemonUpgraded) {
		upgradeGateRef.current = new UpgradeReexecGate(
			() => onDaemonUpgradedRef.current?.(activeThreadRef.current),
			{
				// #814: re-exec only once the binary on disk is the daemon's build.
				awaitInstalledBuild: awaitInstalledBuild ?? createInstalledBuildCheck(),
				onStale: (build) =>
					dispatch({
						type: "SET_BANNER",
						message: `Daemon upgraded to ${build.version}, but the installed boundless still reports an older build; staying on this one. Restart boundless once the new binary is installed.`,
						bannerType: "error",
					}),
			},
		);
	}
	useEffect(() => () => upgradeGateRef.current?.dispose(), []);
	useEffect(() => {
		onActiveThreadChange?.(state.threadId);
	}, [onActiveThreadChange, state.threadId]);
	// #763: the `/sandbox` override is session-scoped and is never rehydrated.
	// When a previous session left one active on this thread (a restart, or the
	// re-exec after a daemon upgrade), say it was reset instead of silently
	// running sandboxed again. An observer leaves the marker for the tool session.
	// biome-ignore lint/correctness/useExhaustiveDependencies: fires per thread; the store and observe flag are fixed for the session
	useEffect(() => {
		const threadId = state.threadId;
		if (observe || threadId === null || sandboxOverrides.get(threadId)) return;
		const reset = takeResetSandboxOverride(configDir, threadId);
		if (reset) {
			dispatch({
				type: "SET_BANNER",
				message: resetSandboxOverrideNotice(reset),
				bannerType: "info",
			});
		}
	}, [state.threadId]);
	useEffect(() => {
		if (!client) return;
		const handler = (data: unknown) => {
			const change = data as { current?: { version?: unknown; commit_hash?: unknown } };
			const current = change.current;
			const version = typeof current?.version === "string" ? current.version : "a new build";
			dispatch({
				type: "SET_BANNER",
				message: `Daemon upgraded to ${version}; boundless restarts after the current turn once the new binary is installed.`,
				bannerType: "info",
			});
			upgradeGateRef.current?.noteDaemonUpgraded(
				typeof current?.version === "string" && typeof current.commit_hash === "string"
					? { version: current.version, commit_hash: current.commit_hash }
					: null,
			);
		};
		client.on("daemon:version_changed", handler);
		return () => {
			client.off("daemon:version_changed", handler);
		};
	}, [client]);
	useEffect(() => {
		upgradeGateRef.current?.setTurnActive(isProcessing || inFlightTools.size > 0);
	}, [isProcessing, inFlightTools]);

	// One-time sandbox availability probe, so `/sandbox` can report a passthrough
	// host (mxc/lowbox can't contain here) and explain that `/sandbox allow` has no
	// effect there. The underlying check is memoized per process in the sandbox
	// module; `null` means still settling.
	const [sandboxAvailable, setSandboxAvailable] = useState<boolean | null>(null);
	useEffect(() => {
		let cancelled = false;
		const probe =
			process.platform === "win32"
				? Promise.resolve(checkLowboxAvailable())
				: checkSandboxAvailable();
		void probe
			.then((r) => {
				if (!cancelled) setSandboxAvailable(r.supported);
			})
			.catch(() => {
				if (!cancelled) setSandboxAvailable(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	// Logical model id â display name (spec Â§2.1), fetched once so the status line
	// shows the user-facing name the picker displays, never the internal id. The
	// id itself is the fallback until the fetch lands (or when it has no entry).
	const [modelDisplayNames, setModelDisplayNames] = useState<ReadonlyMap<string, string>>(
		() => new Map(),
	);
	// Catalogs kept for logical-model normalization, availability, and failover
	// host names (#390, #392).
	const [catalogModels, setCatalogModels] = useState<readonly ClusterModelInfo[]>([]);
	const [routingModels, setRoutingModels] = useState<readonly ModelRoutingInfo[]>([]);
	useEffect(() => {
		if (!client) return;
		let cancelled = false;
		// The status line's model can be a logical model id (the picker selects
		// logical models) or a backend id (inherited from a thread hint or a turn's
		// model_id, e.g. `zai-glm-5.3-flash`). `/models` returns one row per logical
		// model, so key by both its backend id and its logical id, then add every
		// route's backend id from the routing API so a backend served on another
		// host still resolves to its model's display name.
		Promise.all([
			client.listModels(),
			// Best-effort: an older server (or a client without the routing API)
			// leaves only the /models names. Deferred so a missing method rejects
			// into the catch instead of throwing synchronously.
			Promise.resolve()
				.then(() => client.getRoutingModels())
				.catch(() => ({
					models: [] as Awaited<ReturnType<typeof client.getRoutingModels>>["models"],
				})),
		])
			.then(([res, routing]) => {
				if (cancelled) return;
				const names = new Map<string, string>();
				for (const m of routing.models) {
					if (!m.display_name) continue;
					names.set(m.logical_model, m.display_name);
					for (const r of m.routes) {
						// RouteId is `${siteId}:${provider}:${backendId}`; the backend id may
						// itself contain colons (e.g. Bedrock `...-v1:0`).
						const backendId = r.route_id.split(":").slice(2).join(":");
						if (backendId && !names.has(backendId)) names.set(backendId, m.display_name);
					}
				}
				for (const m of res.models) {
					const name = m.display_name ?? (m.logical_model && names.get(m.logical_model));
					if (!name) continue;
					if (!names.has(m.id)) names.set(m.id, name);
					if (m.logical_model && !names.has(m.logical_model)) names.set(m.logical_model, name);
				}
				setModelDisplayNames(names);
				setCatalogModels(res.models);
				setRoutingModels(routing.models);
			})
			.catch(() => {
				// Best-effort: an older server / failed fetch leaves the id showing.
			});
		return () => {
			cancelled = true;
		};
	}, [client]);
	const displayModel = useCallback(
		(id: string) => modelDisplayNames.get(id) ?? id,
		[modelDisplayNames],
	);
	const modelDisplay = state.model ? displayModel(state.model) : null;
	const logicalIndex = useMemo(
		() => buildLogicalModelIndex(catalogModels, routingModels),
		[catalogModels, routingModels],
	);
	const siteHosts = useMemo(() => buildSiteHostIndex(routingModels), [routingModels]);

	// Per-turn provenance (#392): loaded on attach and after every completed
	// turn, folded into assistant metadata so MessageBlock renders a durable
	// fallback/failover annotation.
	const [turnProvenance, setTurnProvenance] = useState<readonly TurnProvenanceInfo[]>([]);
	useEffect(() => {
		const threadId = state.threadId;
		if (threadId === null) {
			// A draft has no turns yet.
			setTurnProvenance([]);
			return;
		}
		if (!client || typeof client.getThreadProvenance !== "function") return;
		let cancelled = false;
		void turnsCompleted;
		Promise.resolve()
			.then(() => client.getThreadProvenance(threadId))
			.then((res) => {
				if (!cancelled) setTurnProvenance(res.turns ?? []);
			})
			.catch(() => {
				// Best-effort annotation; an older server has no endpoint.
			});
		return () => {
			cancelled = true;
		};
	}, [client, state.threadId, turnsCompleted]);
	const annotatedMessages = useMemo(
		() =>
			annotateMessagesWithProvenance(
				messages,
				buildMessageProvenanceMap(messages, turnProvenance, siteHosts),
			),
		[messages, turnProvenance, siteHosts],
	);
	// Latest turn's failover host, for the status bar.
	const latestProvenance = useMemo(() => {
		const last = latestFinishedTurn(turnProvenance);
		return last ? describeTurnProvenance(last, siteHosts) : null;
	}, [turnProvenance, siteHosts]);
	// Serving model for the status bar: the live turn's model, else the latest
	// substituted turn's. Hidden when it is the requested model.
	const servingRaw = servingModelId ?? latestProvenance?.servedModel ?? null;
	const servingDiffers =
		servingRaw !== null &&
		state.model !== null &&
		toLogicalModel(servingRaw, logicalIndex) !== toLogicalModel(state.model, logicalIndex);
	const servingDisplay = servingDiffers && servingRaw ? displayModel(servingRaw) : null;

	// Reasoning effort for the requested model (#392): the cluster's per-model
	// override (`routing.model_efforts`). Server-owned; `/effort` edits it.
	const [effortConfig, setEffortConfig] = useState<{
		model_efforts: Record<string, string>;
	} | null>(null);
	const loadEffortConfig = useCallback(async () => {
		if (!client || typeof client.getClusterDefaults !== "function") return null;
		const res = await client.getClusterDefaults();
		const next = { model_efforts: res.model_efforts ?? {} };
		setEffortConfig(next);
		return next;
	}, [client]);
	useEffect(() => {
		void loadEffortConfig().catch(() => {
			// Best-effort: an older server leaves effort hidden.
		});
	}, [loadEffortConfig]);
	const requestedLogical = state.model ? toLogicalModel(state.model, logicalIndex) : null;
	const requestedReasoning = requestedLogical
		? modelReasoningFor(requestedLogical, catalogModels, routingModels)
		: undefined;
	const effortOverride =
		requestedLogical && effortConfig
			? (effortConfig.model_efforts[requestedLogical] ?? null)
			: null;
	const statusEffort = requestedLogical
		? statusEffortLabel(requestedReasoning, effortOverride)
		: null;
	// Banners stay one line: a long display name must not grow the frame past
	// stdout.rows (Ink then full-clears the terminal).
	const bannerModel = (id: string) => truncateLabel(displayModel(id), 40);

	// The thread owner's display name labels user rows stamped before `user_name`
	// (#258). Read on the same poll as the terminal title.
	const [userDisplayName, setUserDisplayName] = useState<string | null>(null);
	// The main agent's configured name and, in an aux thread, the aux identity's
	// name (#339) â label main-agent rows and assistant headers. Same poll.
	const [agentName, setAgentName] = useState<string | null>(null);
	const [auxAgentName, setAuxAgentName] = useState<string | null>(null);

	useEffect(() => {
		const threadId = state.threadId;
		let cancelled = false;
		let lastTitle = threadId === initialThreadId ? initialThreadTitle : null;

		// A draft session has no thread row to poll until its first send.
		if (threadId === null) {
			terminalTitle.set(formatThreadTitleForTerminal(null));
			return;
		}

		if (lastTitle !== null) {
			terminalTitle.set(formatThreadTitleForTerminal(lastTitle));
		}

		const refreshTitle = async () => {
			if (!client) return;
			try {
				const thread = await client.getThread(threadId);
				if (cancelled) return;
				setUserDisplayName(thread.userDisplayName ?? null);
				setAgentName(thread.agentName ?? null);
				setAuxAgentName(thread.auxAgentName ?? null);
				if (thread.title === lastTitle) return;
				lastTitle = thread.title;
				terminalTitle.set(formatThreadTitleForTerminal(thread.title));
			} catch {
				// The terminal title is cosmetic; losing one refresh must not disturb chat.
			}
		};

		void refreshTitle();
		const interval = setInterval(refreshTitle, 15_000);

		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	}, [client, initialThreadId, initialThreadTitle, state.threadId, terminalTitle]);

	// Dispatch helpers
	const handleSetView = (view: AppView, pickerMode?: PickerMode) => {
		dispatch({ type: "SET_VIEW", view, pickerMode });
	};

	const transitionInFlightRef = useRef(false);
	// The in-flight first-send thread creation of a draft session (#541). Every
	// send during it awaits the same promise, so a double submit makes one thread.
	const materializingRef = useRef<Promise<string | null> | null>(null);
	const handleSetThread = async (threadId: string) => {
		if (!client) return;
		// Re-selecting the current thread just closes the picker, unless the
		// daemon evicted this session (#695): then resubscribe to take it back.
		// The connection's session:configure is still on file daemon-side, so
		// the subscribe alone re-records affinity and evicts the other session.
		if (threadId === state.threadId) {
			if (evictedRef.current) {
				evictedRef.current = false;
				client.subscribe(threadId);
				dispatch({ type: "DISMISS_BANNER" });
			}
			dispatch({ type: "SET_VIEW", view: "chat" });
			return;
		}
		// A first send is creating this session's thread; switching now would
		// strand it with its lock held.
		if (materializingRef.current) {
			dispatch({ type: "SET_VIEW", view: "chat" });
			handleSetBanner("Starting a new thread; try /attach again once it is ready.", "info");
			return;
		}
		// A second Enter during a slow attach must not race a second transition.
		if (transitionInFlightRef.current) return;
		transitionInFlightRef.current = true;
		try {
			await runSetThread(threadId);
		} finally {
			transitionInFlightRef.current = false;
		}
	};

	const runSetThread = async (threadId: string) => {
		if (!client) return;
		{
			// Adapt the InFlightTool map to the AbortController map that
			// transitionThread expects for its drain step.
			const abortMap = new Map(localAbortControllers(inFlightTools));

			const result = await transitionThread({
				client,
				oldThreadId: state.threadId,
				newThreadId: threadId,
				configDir,
				cwd,
				hostname,
				mcpManager,
				mcpConfigs,
				logger,
				inFlightTools: abortMap,
				model: state.model,
				injectContextFiles: contextFiles,
				shell,
				sandbox,
				observe,
			});

			if (!result.ok || result.attachResult === null) {
				// Close the picker so the error banner in ChatView is visible.
				dispatch({ type: "SET_VIEW", view: "chat" });
				dispatch({
					type: "SET_BANNER",
					message:
						!result.ok && result.degraded
							? `Attach failed and rollback failed: ${result.error}. Session may be degraded â consider restarting.`
							: `Attach failed: ${result.ok ? "no thread" : result.error}. Staying on current thread.`,
					bannerType: "error",
				});
				return;
			}

			// performAttach already fetched the canonical message list
			// (bounded by the same 200-msg cap used at startup).
			replaceMessages(result.attachResult.messages);
			dispatch({ type: "SET_THREAD", threadId: result.threadId });

			// Resume the thread on the model it REQUESTS (`model_hint`), never the
			// fallback that last served it (#390). Without a hint, the last serving
			// backend normalized to its logical model. A thread with neither keeps
			// the current selection.
			const inheritedModel =
				result.attachResult.requestedModelHint ??
				(result.attachResult.lastUsedModelId
					? toLogicalModel(result.attachResult.lastUsedModelId, logicalIndex)
					: null);
			if (inheritedModel && inheritedModel !== state.model) {
				dispatch({ type: "SET_MODEL", model: inheritedModel });
				dispatch({
					type: "SET_BANNER",
					message: `Model set to ${bannerModel(inheritedModel)} (last used in this thread)`,
					bannerType: "info",
				});
			}
		}
	};

	const handleSetModel = (model: string) => {
		dispatch({ type: "SET_MODEL", model });
	};

	// A warning suffix when the selected model cannot currently serve (#392).
	const availabilityWarning = (logical: string): string => {
		const label = availabilityLabel(modelAvailability(logical, catalogModels, routingModels));
		return label ? ` â warning: ${label}; turns may fall back or fail` : "";
	};

	// `/model <name>`: resolve against the available models so a typo is an
	// error, not a silently-accepted unknown id.
	const handleModelByName = async (name: string) => {
		if (!client) return;
		try {
			const [res, routing] = await Promise.all([
				client.listModels(),
				Promise.resolve()
					.then(() => client.getRoutingModels())
					.catch(() => ({ models: [] as ModelRoutingInfo[] })),
			]);
			const candidates: ModelCandidate[] = res.models.map((m) => ({
				id: m.logical_model ?? m.id,
				aliases: [
					m.id,
					m.logical_model ?? null,
					m.display_name ?? null,
					modelDisplayNames.get(m.id) ?? null,
				],
			}));
			const match = resolveModelName(name, candidates);
			if (!match) {
				handleSetBanner(`Unknown model: ${name}. Run /model to pick from the list.`, "error");
				return;
			}
			handleSetModel(match);
			const label = availabilityLabel(modelAvailability(match, res.models, routing?.models ?? []));
			if (label) {
				handleSetBanner(
					`Model switched to ${bannerModel(match)} â warning: ${label}; turns may fall back or fail`,
					"error",
				);
			} else {
				handleSetBanner(`Model switched to ${bannerModel(match)}`, "info");
			}
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : String(error);
			handleSetBanner(`Could not load models: ${errorMsg}`, "error");
		}
	};

	const handleSetBanner = (message: string | null, bannerType: "error" | "info" | null) => {
		dispatch({ type: "SET_BANNER", message, bannerType });
	};

	// `/effort [level|clear]` (#392). There is no per-thread effort API, so the
	// knob is the cluster's per-model effort (`routing.model_efforts`) for the
	// requested logical model; it applies to every thread using that model.
	const handleEffort = async (arg: string) => {
		if (!client) return;
		const level = arg.toLowerCase();
		const target = requestedLogical;
		const reasoning = requestedReasoning;
		// The model's own ladder when published, else the whole vocabulary.
		const levels = effortChoices(reasoning);
		try {
			if (target && reasoning?.supported === false) {
				handleSetBanner(effortUnsupportedMessage(displayModel(target)), level ? "error" : "info");
				return;
			}
			if (!level) {
				const cfg = (await loadEffortConfig()) ?? effortConfig;
				const perModel = target ? cfg?.model_efforts[target] : undefined;
				handleSetBanner(effortShowMessage(perModel ?? null, levels), "info");
				return;
			}
			if (!target) {
				handleSetBanner("/effort needs a selected model: run /model first.", "error");
				return;
			}
			if (level !== "clear" && !levels.includes(level)) {
				handleSetBanner(effortUnknownMessage(levels), "error");
				return;
			}
			const next = level === "clear" ? null : level;
			await client.setClusterDefaults({ model_efforts: { [target]: next } });
			await loadEffortConfig().catch(() => null);
			handleSetBanner(effortSavedMessage(displayModel(target), next), "info");
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : String(error);
			handleSetBanner(`/effort failed: ${errorMsg}`, "error");
		}
	};

	const handleDismissBanner = () => {
		dispatch({ type: "DISMISS_BANNER" });
	};

	const handleClear = useCallback(async () => {
		if (!client) return;
		// Thread creation or a switch in flight owns the session state.
		if (materializingRef.current || transitionInFlightRef.current) return;
		setIsProcessing(false);

		// Already a draft: nothing to leave, just clear the screen.
		if (state.threadId === null) {
			clearMessages();
			return;
		}

		const abortMap = new Map(localAbortControllers(inFlightTools));

		transitionInFlightRef.current = true;
		const result = await transitionThread({
			client,
			oldThreadId: state.threadId,
			newThreadId: null, // /clear → back to a draft session (#541)
			configDir,
			cwd,
			hostname,
			mcpManager,
			mcpConfigs,
			logger,
			inFlightTools: abortMap,
			model: state.model,
			injectContextFiles: contextFiles,
			shell,
			sandbox,
			observe,
		}).finally(() => {
			transitionInFlightRef.current = false;
		});

		if (!result.ok) {
			dispatch({
				type: "SET_BANNER",
				message: result.degraded
					? `Clear failed and rollback failed: ${result.error}. Session may be degraded â consider restarting.`
					: `Clear failed: ${result.error}. Staying on current thread.`,
				bannerType: "error",
			});
			return;
		}

		clearMessages();
		dispatch({ type: "SET_THREAD", threadId: null });
	}, [
		client,
		state.threadId,
		state.model,
		contextFiles,
		configDir,
		cwd,
		hostname,
		mcpManager,
		mcpConfigs,
		logger,
		inFlightTools,
		clearMessages,
		shell,
		sandbox,
		observe,
	]);

	// Draft session (#541): create the thread on first send; a failure leaves
	// the session in draft.
	const ensureThread = (activeClient: BoundClient): Promise<string | null> => {
		if (state.threadId !== null) return Promise.resolve(state.threadId);
		if (materializingRef.current) return materializingRef.current;
		const pending = materializeDraftThread({
			client: activeClient,
			configDir,
			cwd,
			logger,
			deps: materializeDeps,
		})
			.then((result) => {
				if (!result.ok) {
					handleSetBanner(`Failed to send message: ${result.error}`, "error");
					return null;
				}
				const threadId = result.thread.id;
				// `/sandbox` choices made in draft carry over to the new thread.
				const draftOverride = sandboxOverrides.get(DRAFT_VIEW_THREAD_ID);
				if (draftOverride) {
					sandboxOverrides.set(threadId, draftOverride);
					sandboxOverrides.clear(DRAFT_VIEW_THREAD_ID);
				}
				// Point the event filters at the new thread before the send can echo.
				viewedThreadRef.current = threadId;
				activeThreadRef.current = threadId;
				dispatch({ type: "MATERIALIZE_THREAD", threadId });
				return threadId;
			})
			.finally(() => {
				materializingRef.current = null;
			});
		materializingRef.current = pending;
		return pending;
	};

	const handleSendMessage = async (message: string | ContentBlock[]): Promise<boolean> => {
		if (!client) {
			handleSetBanner("Not connected. Try again when the connection returns.", "error");
			return false;
		}
		if (transitionInFlightRef.current) {
			handleSetBanner("A thread switch is in progress; send again once it finishes.", "info");
			return false;
		}
		try {
			const threadId = state.threadId ?? (await ensureThread(client));
			if (threadId === null) return false; // ensureThread already explained why.
			// #759: take an evicted session back before sending so the reply and
			// the user-message echo can reach this view.
			const evicted = evictedRef.current && threadId === state.threadId;
			if (evicted) client.subscribe(threadId);
			if (!client.sendMessage(threadId, message, { modelId: state.model || undefined })) {
				throw new Error("Not connected. Try again when the connection returns.");
			}
			stateMachine.messageSent();
			if (evicted) {
				evictedRef.current = false;
				dispatch({ type: "DISMISS_BANNER" });
			}
			// Echo only after socket acceptance. An unopened or closed socket
			// must not leave a pending transcript row, even after materialization.
			const placeholderText =
				typeof message === "string"
					? message
					: message
							.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : ""))
							.filter((t) => t.length > 0)
							.join(" ");
			appendPendingUserMessage(threadId, placeholderText);
			return true;
		} catch (error) {
			const errorMsg = error instanceof Error ? error.message : String(error);
			handleSetBanner(`Failed to send message: ${errorMsg}`, "error");
			return false;
		}
	};

	// An open elicitation prompt owns the keyboard: ChatView must not also
	// receive the answer keystrokes (Enter would send a chat message).
	const elicitationOpen = useElicitationCurrent(elicitations) !== null;
	const approvalOpen = useApprovalCurrent(approvals) !== null;
	// The prompts draw above ChatView, whose frame otherwise fills the terminal:
	// ChatView gives up the prompts' measured height so the whole Ink output
	// stays within the screen and nothing scrolls off the top.
	const { rows: termRows } = useTerminalSize();
	const promptRef = useRef<DOMElement>(null);
	const promptMetrics = useBoxMetrics(promptRef);
	const promptRows =
		(elicitationOpen || approvalOpen) && promptMetrics.hasMeasured ? promptMetrics.height : 0;
	const approvalMaxRows = Math.min(
		Math.max(1, termRows - 3),
		Math.max(APPROVAL_MIN_CARD_ROWS, termRows - 1 - CHAT_MIN_ROWS_BELOW_PROMPT),
	);
	// The first frame of a new or taller card is painted before the card is
	// measured. The cap makes ChatView give up the rows in that frame too, so the
	// output never outgrows the terminal and scrolls (#1013). A card that leaves
	// no room for the chat keeps scrolling, so its controls at the bottom show.
	const maxFrameRows =
		state.view === "chat" && promptRows + 2 < termRows ? Math.max(2, termRows - 1) : undefined;

	// View routing
	return (
		<Box flexDirection="column" maxHeight={maxFrameRows}>
			<Box ref={promptRef} flexDirection="column" flexShrink={0}>
				{approvals && (
					<ApprovalPrompt
						queue={approvals}
						isActive={state.view === "chat"}
						maxRows={approvalMaxRows}
						drawnRows={promptRows}
					/>
				)}
				{elicitations && <ElicitationPrompt queue={elicitations} isActive={!approvalOpen} />}
			</Box>
			<ChatView
				key={state.viewEpoch}
				client={client}
				threadId={viewThreadId}
				userDisplayName={userDisplayName}
				agentName={agentName}
				auxAgentName={auxAgentName}
				model={modelDisplay}
				connectionState={connectionState}
				cwd={cwd}
				localHostName={hostname}
				commitHash={commitHash}
				messages={annotatedMessages}
				inFlightTools={inFlightTools}
				streamingToolInputs={streamingToolInputs}
				mcpServerCount={mcpServerCount}
				bannerMessage={state.bannerMessage}
				bannerType={state.bannerType}
				ctrlCHint={ctrlCHint}
				isProcessing={isProcessing}
				onModelChange={(name) => void handleModelByName(name)}
				onEffort={(level) => void handleEffort(level)}
				statusExtras={{
					servingModel: servingDisplay,
					failoverHost: latestProvenance?.failoverHost ?? null,
					effort: statusEffort,
				}}
				onModelPicker={() => handleSetView("picker", "model")}
				onAttachThread={() => handleSetView("picker", "thread")}
				onMcpView={() => handleSetView("mcp")}
				onInspect={() => handleSetView("inspector")}
				onClear={handleClear}
				onBannerDismiss={handleDismissBanner}
				onSendMessage={handleSendMessage}
				active={state.view === "chat"}
				inputCaptured={elicitationOpen || approvalOpen}
				reservedRows={promptRows}
				sandbox={sandbox}
				sandboxOverrides={sandboxOverrides}
				sandboxAvailable={sandboxAvailable}
			/>
			{state.view === "mcp" && (
				<McpView
					mcpManager={mcpManager}
					mcpConfigs={mcpConfigs}
					onConfigChange={handleMcpConfigChange}
					onCancel={() => handleSetView("chat")}
				/>
			)}
			{state.view === "inspector" && (
				<InspectorView messages={messages} onClose={() => handleSetView("chat")} />
			)}
			{state.view === "picker" && state.pickerMode && (
				<PickerView
					mode={state.pickerMode}
					client={client}
					currentValue={state.pickerMode === "model" ? (state.model ?? undefined) : undefined}
					onSelect={(value) => {
						if (state.pickerMode === "thread") {
							handleSetThread(value);
						} else if (state.pickerMode === "model") {
							handleSetModel(value);
							handleSetView("chat");
							const warning = availabilityWarning(value);
							handleSetBanner(
								`Model switched to ${bannerModel(value)}${warning}`,
								warning ? "error" : "info",
							);
						}
					}}
					onCancel={() => handleSetView("chat")}
				/>
			)}
		</Box>
	);
}
