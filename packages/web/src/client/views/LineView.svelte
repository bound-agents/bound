<script lang="ts">
	import {
		describeCancelResult,
		type LlmFallbackEvent,
		type LlmRateLimitParkClearedEvent,
		type LlmRateLimitParkedEvent,
		type LlmRefusalEvent,
		type ThreadDetail,
		type TurnProvenanceInfo,
	} from "@bound/client";
	import type { YardExecutionEvent } from "@bound/shared";
	import { validateAttachment } from "@bound/shared/attachment-media";
	import {
		reduceStreamingToolInputs,
		type StreamingToolChunk,
		type StreamingToolInput,
	} from "@bound/shared/streaming-tool-input";
	import { ChevronLeft, EyeOff, Paperclip, Pencil, Search, X } from "lucide-svelte";
	import { onDestroy, onMount, tick, untrack } from "svelte";
	import Btn from "../components/Btn.svelte";
	import ContextDebugPanel from "../components/ContextDebugPanel.svelte";
	import EffortSelector from "../components/EffortSelector.svelte";
	import LineBadge from "../components/LineBadge.svelte";
	import McpAppPanel from "../components/McpAppPanel.svelte";
	import MessageList from "../components/MessageList.svelte";
	import ModelSelector from "../components/ModelSelector.svelte";
	import StatusChip from "../components/StatusChip.svelte";
	import ThreadModelChip from "../components/ThreadModelChip.svelte";
	import {
		type PendingAuxInvoke,
		prunePersistedAuxInvokes,
		reconcileActiveAuxInvokes,
		reducePendingAuxInvokes,
	} from "../lib/aux-invoke-cards";
	import { client, connectWebSocket, subscribeToThread, wsEvents } from "../lib/bound";
	import { fmtHhmm, formatRelativeTime } from "../lib/format-time";
	import {
		applyLiveMcpProgress,
		applyLiveToolOutput,
		EMPTY_LIVE_TOOLS,
		type LiveToolState,
		type McpProgressUpdate,
		settleLiveTools,
		startLiveTools,
	} from "../lib/live-tool-activity";
	import type { McpAppHost } from "../lib/mcp-app-host";
	import {
		coalesceDocumentViewers,
		instancesForThread,
		type McpAppInstanceMap,
		mcpAppHost,
		mcpAppInstances,
		reconstructInstancesFromMessages,
		unresolvedAppServers,
	} from "../lib/mcp-app-store";
	import { requestRefreshForUnknownServer } from "../lib/mcp-apps-refresh";
	import { contentPreviewText } from "../lib/message-grouping";
	import { getLineColor, getLineName } from "../lib/metro-lines";
	import { requestedModelForNextTurn } from "../lib/model-hint";
	import { buildModelLabels, type ModelLabels, parseRouteId } from "../lib/model-labels";
	import { modelStore } from "../lib/modelStore";
	import { applyRedaction } from "../lib/redaction";
	import { buildRouteFailover, type RouteFailoverInfo } from "../lib/route-failover";
	import { navigateTo } from "../lib/router";
	import {
		attachedSessionHosts,
		attachedSessionLabel,
		attachedSessionTitle,
	} from "../lib/session-badge";
	import { applyStreamPreviewChunk, createStreamPreview } from "../lib/stream-preview";
	import { handOffStreamingToolInput } from "../lib/streaming-handoff";
	import { fetchCached, peekCache, setCache } from "../lib/swr-cache";
	import {
		applyThreadTitleUpdate,
		MAX_THREAD_TITLE_LENGTH,
		needsTitleRefresh,
		resolveTitleEdit,
		type ThreadTitleUpdate,
	} from "../lib/thread-title";
	import { parseToolCallContent } from "../lib/tool-call-content";
	import { isSearchShortcut, wrapHitIndex } from "../lib/transcript-search";
	import {
		EMPTY_YARD_STATE,
		reconcileYardExecutions,
		reduceYardExecution,
		type YardExecutionState,
	} from "../lib/yard-execution";
	import { shouldClearWaiting } from "../utils/waiting";

	const { threadId, from } = $props<{ threadId: string; from?: string }>();

	interface LocalMessage {
		id: string;
		role: string;
		content: string;
		tool_name?: string | null;
		model_id?: string | null;
		created_at?: string;
		metadata?: string | Record<string, unknown> | null;
	}

	const cachedThread = untrack(() => peekCache<ThreadDetail>(`thread:${threadId}`));
	const cachedMessages = untrack(() => peekCache<LocalMessage[]>(`thread:${threadId}:messages`));
	let messages = $state<LocalMessage[]>(cachedMessages ?? []);
	let inputText = $state("");
	let sending = $state(false);
	let waiting = $state(false);
	let waitingSinceMessageCount = $state(0);
	let agentActive = $state(false);
	let agentState = $state<string | null>(null);
	let uploadStatus = $state<string | null>(null);
	let cancelNotice = $state<string | null>(null);
	let cancelling = $state(false);
	let pendingFiles = $state<File[]>([]);
	// Server `error` frame text (#402), shown in the composer until the next send.
	let sendError = $state<string | null>(null);
	// The draft + staged files of the last dispatched send, held until the
	// server echoes the user's message (or another send starts). A rejected
	// send restores it so the user can retry without retyping.
	let lastSend: { text: string; files: File[] } | null = null;
	// Aux invokes announced by `aux:started` but not yet persisted as a tool_call
	// row; MessageList renders each as a live card with an open-line link.
	let pendingAuxInvokes = $state<PendingAuxInvoke[]>([]);
	// Pending invokes belong to one parent thread: reset on thread switch.
	$effect(() => {
		void threadId;
		pendingAuxInvokes = [];
		streamingToolInputs = [];
		liveTools = EMPTY_LIVE_TOOLS;
		streamPreview.reset();
	});
	let thread = $state<ThreadDetail | null>(cachedThread ?? null);
	let panelMode = $state<"context" | "debugger">("context");

	// Streaming state: accumulates partial text, reasoning, and tool-call input
	// from the agent while it's generating. Cleared when the full persisted message
	// arrives via message:created, or when the agent goes idle.
	let streamingText = $state("");
	let streamingReasoning = $state("");
	// Text and reasoning deltas reveal through a rate-adapted smoother at
	// animation-frame cadence instead of in network bursts (#587).
	const streamPreview = createStreamPreview({
		onUpdate: (text, reasoning) => {
			streamingText = text;
			streamingReasoning = reasoning;
		},
	});
	// Raw: the reducer returns a fresh array per chunk, so deep proxying is waste.
	let streamingToolInputs = $state.raw<readonly StreamingToolInput[]>([]);
	// #628: persisted tool calls still running, with their latest MCP progress.
	let liveTools = $state.raw<LiveToolState>(EMPTY_LIVE_TOOLS);

	function trackToolLifecycle(msg: {
		role?: string;
		content?: string;
		tool_name?: string | null;
	}): void {
		if (msg.role === "tool_call" && typeof msg.content === "string") {
			const uses = parseToolCallContent(msg.content).toolUses;
			if (uses.length > 0) liveTools = startLiveTools(liveTools, uses, Date.now());
		} else if (msg.role === "tool_result" && msg.tool_name) {
			liveTools = settleLiveTools(liveTools, [msg.tool_name]);
		}
	}

	function handleMcpProgress(data: unknown): void {
		const update = data as McpProgressUpdate & { thread_id?: string };
		if (!update || update.thread_id !== threadId) return;
		liveTools = applyLiveMcpProgress(liveTools, update);
	}

	function handleToolOutput(data: import("@bound/shared/shell-output").ToolOutputEvent): void {
		if (data?.thread_id !== threadId || typeof data.chunk !== "string") return;
		liveTools = applyLiveToolOutput(liveTools, data.call_id, data.chunk);
	}

	// --- Transcript search (#631) ---
	let searchOpen = $state(false);
	let searchQuery = $state("");
	let searchIndex = $state(0);
	let searchCount = $state(0);
	let searchInput = $state<HTMLInputElement | undefined>();

	async function openSearch(): Promise<void> {
		searchOpen = true;
		await tick();
		searchInput?.focus();
		searchInput?.select();
	}

	function closeSearch(): void {
		searchOpen = false;
		searchQuery = "";
		searchIndex = 0;
	}

	function stepSearch(delta: number): void {
		if (searchCount === 0) return;
		searchIndex = wrapHitIndex(searchIndex + delta, searchCount);
	}

	function onSearchResults(count: number): void {
		searchCount = count;
		if (searchIndex >= count) searchIndex = 0;
	}

	function onSearchKeydown(event: KeyboardEvent): void {
		if (event.key === "Escape") {
			event.preventDefault();
			closeSearch();
		} else if (event.key === "Enter" && !event.isComposing) {
			event.preventDefault();
			stepSearch(event.shiftKey ? -1 : 1);
		}
	}

	function onWindowKeydown(event: KeyboardEvent): void {
		if (isSearchShortcut(event)) {
			event.preventDefault();
			if (searchOpen) closeSearch();
			else void openSearch();
			return;
		}
		if (event.target === searchInput) return;
		if (event.key === "Escape" && searchOpen) {
			closeSearch();
		}
	}

	// A selected-turn range emitted by the debugger's turn scrubber. When set, the
	// conversation dims other turns and scrolls the selected one into view.
	let turnRange = $state<{ from: string; to: string | null } | null>(null);
	// Context-panel turn click → scroll the conversation to that message. The nonce
	// bumps per click so clicking the same turn twice still re-fires the scroll.
	let scrollRequest = $state<{ messageId: string; nonce: number } | null>(null);
	let scrollNonce = 0;
	function scrollToTurn(messageId: string | undefined): void {
		if (!messageId) return;
		scrollNonce += 1;
		scrollRequest = { messageId, nonce: scrollNonce };
	}

	let yardState = $state<YardExecutionState>(EMPTY_YARD_STATE);
	const yardTrees = $derived([...yardState.live.values(), ...yardState.completed]);
	const onYardExecution = (event: YardExecutionEvent): void => {
		if (event.thread_id !== threadId) return;
		yardState = reduceYardExecution(yardState, event);
		// The live Yard panel now owns this call's preview (#478).
		streamingToolInputs = handOffStreamingToolInput(streamingToolInputs, threadId, {
			type: "yard:execution",
			event,
		});
	};

	// Per-turn routing provenance (2026-11-21-model-routing.md §9.1), fetched on
	// mount and refreshed each poll. Drives the per-message footer and the thread
	// header chip's off-preferred / pinned styling, plus the two §9.2 notices.
	let turnProvenance = $state<TurnProvenanceInfo[]>([]);
	// Logical model id → user-facing display name (spec §2.1), from the routing
	// catalog. The provenance footer and header chip show this, never the internal
	// grouping key. Falls back to the id itself when the catalog has no entry.
	let modelDisplayNames = $state<Map<string, string>>(new Map());

	let routeLabels = $state<ModelLabels>(buildModelLabels([]));
	let hostBySite = $state<Map<string, string>>(new Map());
	let liveModel = $state<string | null>(null);
	let pickedModel = $state<string | null>(null);
	let storeModel = $state(modelStore.getModel());
	const unsubscribeModelStore = modelStore.subscribe((m) => {
		storeModel = m;
	});
	onDestroy(unsubscribeModelStore);

	function describeRoute(routeId: string | null): { label: string; host: string | null } {
		const parsed = routeId ? parseRouteId(routeId) : null;
		return {
			label: routeLabels.routeLabel(routeId),
			host: parsed ? (hostBySite.get(parsed.siteId) ?? null) : null,
		};
	}

	function modelDisplay(modelId: string | null): string {
		if (!modelId) return "\u2014";
		return modelDisplayNames.get(modelId) ?? modelId;
	}

	async function loadProvenance(): Promise<void> {
		try {
			const data = await client.getThreadProvenance(threadId);
			turnProvenance = data.turns;
		} catch (error) {
			console.error("Failed to load thread provenance:", error);
		}
	}

	async function loadModelDisplayNames(force = false): Promise<void> {
		try {
			const data = await fetchCached("routing:models", () => client.getRoutingModels(), {
				staleTimeMs: 60_000,
				force,
			});
			// Key by the logical model AND every route's backend id: a turn's
			// model_id is the serving backend id (e.g. `zai-glm-5.3-flash`), which
			// never equals the logical model key. RouteId is
			// `${siteId}:${provider}:${backendId}`, and a backend id may itself
			// contain colons (Bedrock `...-v1:0`).
			const names = new Map<string, string>();
			for (const m of data.models) {
				if (!m.display_name) continue;
				names.set(m.logical_model, m.display_name);
				for (const r of m.routes) {
					const backendId = parseRouteId(r.route_id)?.backendId;
					if (backendId && !names.has(backendId)) names.set(backendId, m.display_name);
				}
			}
			modelDisplayNames = names;
			routeLabels = buildModelLabels(data.models);
			const hosts = new Map<string, string>();
			for (const m of data.models) for (const r of m.routes) hosts.set(r.site_id, r.host_name);
			hostBySite = hosts;
		} catch {
			// Best-effort: an older server leaves the footer/chip showing the id.
		}
	}

	let pollInterval: ReturnType<typeof setInterval> | null = null;
	let namesInterval: ReturnType<typeof setInterval> | null = null;

	// MCP App panels for this thread, rebuilt from persisted tool_result bindings.
	let appInstanceMap = $state<McpAppInstanceMap>({});
	const unsubscribeApps = mcpAppInstances.subscribe((map) => {
		appInstanceMap = map;
	});
	// A later show_document for an open document viewer retargets that panel (#554).
	const threadAppInstances = $derived(
		coalesceDocumentViewers(instancesForThread(appInstanceMap, threadId)),
	);

	// Reload + live render trigger: the in-memory instance store is empty on a
	// fresh page load, but the agent's UI-bearing tool_call rows survive in the
	// message history AND new ones stream in live over the WS. Whenever the MCP
	// host is connected (so we can resolve tool names — including the agent's
	// omnibus `<server>`-command shape, where the real tool is in
	// `input.subcommand` — back to UI-bearing registrations) and this thread has
	// messages, (re)scan them and register any UI-bearing instance not already
	// live. Host-ready and messages-loaded can land in either order, and live
	// messages arrive incrementally, so the scan runs from all of: the host
	// subscription, onMount, the poll, and each live message:created. It's
	// idempotent — the callId guard never clobbers or re-mounts an instance already
	// in the store — so re-running it per message is cheap.
	let appHost = $state<McpAppHost | null>(null);
	const unsubscribeHost = mcpAppHost.subscribe((h) => {
		appHost = h;
		scanForAppPanels();
	});

	function scanForAppPanels(): void {
		if (messages.length === 0) return;
		// A result bound to a server the browser has no connection to (installed,
		// authorized, or recovered after page load) asks discovery to look again;
		// the new host re-runs this scan through the subscription above (#1118).
		for (const server of unresolvedAppServers(messages, appHost)) {
			requestRefreshForUnknownServer(server);
		}
		if (!appHost) return;
		const live = appInstanceMap;
		for (const inst of reconstructInstancesFromMessages(messages, appHost, threadId)) {
			if (!(inst.callId in live)) mcpAppInstances.register(inst);
		}
	}

	// Subscribe to WebSocket events and append new messages
	const unsubscribeWs = wsEvents.subscribe((events) => {
		if (events.length === 0) return;
		const last = events[events.length - 1];
		if (last?.type === "aux:active" && typeof last.data === "object" && last.data !== null) {
			// Subscribe snapshot (#1063): running cards it does not name lost their
			// `aux:completed` to a reconnect gap or a daemon restart.
			const snapshot = last.data as {
				thread_id?: string;
				runs?: Array<{ thread_id: string; call_id?: string; agent_name?: string }>;
			};
			if (snapshot.thread_id === threadId && Array.isArray(snapshot.runs)) {
				pendingAuxInvokes = reconcileActiveAuxInvokes(pendingAuxInvokes, snapshot.runs);
			}
			return;
		}
		if (
			(last?.type === "aux:started" || last?.type === "aux:completed") &&
			typeof last.data === "object" &&
			last.data !== null
		) {
			const aux = last.data as {
				thread_id?: string;
				parent_thread_id?: string;
				agent_name?: string;
				call_id?: string;
			};
			if (last.type === "aux:started") {
				// The live aux card now owns this call's preview (#478).
				streamingToolInputs = handOffStreamingToolInput(streamingToolInputs, threadId, {
					type: "aux:started",
					parentThreadId: aux.parent_thread_id,
					callId: aux.call_id,
				});
			}
			if (aux.parent_thread_id === threadId && aux.thread_id) {
				pendingAuxInvokes = reducePendingAuxInvokes(pendingAuxInvokes, {
					type: last.type,
					thread_id: aux.thread_id,
					call_id: aux.call_id,
					agent_name: aux.agent_name,
				});
			}
			return;
		}
		if (
			last &&
			last.type === "message:created" &&
			typeof last.data === "object" &&
			last.data !== null
		) {
			const msg = last.data as { thread_id?: string; id?: string; role?: string };
			if (msg.thread_id === threadId) {
				trackToolLifecycle(last.data as { role?: string; content?: string; tool_name?: string });
				const exists = messages.some((m) => m.id === msg.id);
				if (!exists) {
					messages = [...messages, last.data as LocalMessage];
					yardState = reconcileYardExecutions(yardState, messages);
					// A UI-bearing tool_call/result just streamed in — (re)scan so its
					// app panel mounts live, not only on the next reload.
					scanForAppPanels();
				}
				if (msg.role === "user") lastSend = null;
				if (shouldClearWaiting(msg.role ?? "")) {
					waiting = false;
				}
				// Clear streaming text when any agent-side message lands (assistant,
				// tool_call, or tool_result). The first persisted message after
				// streaming means the turn progressed past the streaming phase.
				if (msg.role !== "user") {
					clearStreaming();
				}
			}
		}
	});

	let pollInFlight = false;
	let destroyed = false;
	let loadError = $state<string | null>(null);
	let lastProvenanceKey = "";

	/**
	 * Merge a polled snapshot with the live list by id: the poll is authoritative
	 * for the rows it returns, and any WS-appended row it does not yet include is
	 * kept so a slow poll never erases a newer live message.
	 */
	function mergeMessages(current: LocalMessage[], latest: LocalMessage[]): LocalMessage[] {
		const ids = new Set(latest.map((m) => m.id));
		const extras = current.filter((m) => !ids.has(m.id));
		return extras.length === 0 ? latest : [...latest, ...extras];
	}

	async function pollMessages(): Promise<void> {
		if (pollInFlight) return;
		pollInFlight = true;
		try {
			const latest = (await client.listMessages(threadId)) as unknown as LocalMessage[];
			if (destroyed) return;
			const known = new Set(messages.map((m) => m.id));
			const newMessages = latest.filter((m) => !known.has(m.id));
			for (const m of newMessages) trackToolLifecycle(m);
			// If poll discovers new non-user messages, clear streaming text —
			// the persisted content supersedes the streaming preview.
			if (hasStreaming() && newMessages.some((m) => m.role !== "user")) {
				clearStreaming();
			}
			messages = mergeMessages(messages, latest);
			setCache(`thread:${threadId}:messages`, messages);
			yardState = reconcileYardExecutions(yardState, messages);
			scanForAppPanels();
			if (
				waiting &&
				latest.length > waitingSinceMessageCount &&
				latest.slice(waitingSinceMessageCount).some((m) => shouldClearWaiting(m.role))
			) {
				waiting = false;
			}
			maybeLoadProvenance();
		} catch (error) {
			console.error("Failed to poll messages:", error);
		} finally {
			pollInFlight = false;
		}
	}

	/** Re-fetch provenance only when the message count or processing state moved. */
	function maybeLoadProvenance(): void {
		const key = `${messages.length}:${agentActive}:${agentState ?? ""}`;
		if (key === lastProvenanceKey) return;
		lastProvenanceKey = key;
		void loadProvenance();
	}

	// Re-poll the server-computed thread status on the same cadence as messages.
	// The status chip otherwise only updates from live `thread:status` WS events,
	// which the scheduler does not emit cross-host — so a thread woken by an event
	// on another host would stay "idle" in this view. The `/status` endpoint
	// derives `active` from the synced `tasks.status='running'` signal, which is
	// correct regardless of which host runs the task (#42).
	async function pollStatus(): Promise<void> {
		try {
			const data = await client.getThreadStatus(threadId);
			handleThreadStatus(data);
		} catch {
			// Transient — the next tick retries. Don't spam the console.
		}
	}

	function handleThreadStatus(data: unknown): void {
		const status = data as {
			thread_id?: string;
			active?: boolean;
			state?: string | null;
			model?: string | null;
		};
		// `thread:status` is a global event — filter to events for this thread only,
		// otherwise activity in any sibling thread flips this view's indicator on.
		if (status.thread_id && status.thread_id !== threadId) return;
		agentActive = status.active ?? false;
		agentState = status.state ?? null;
		liveModel = status.active ? (status.model ?? null) : null;
		if (waiting && !status.active) waiting = false;
		// Clear streaming text when the agent goes idle — defense-in-depth for
		// cases where message:created arrives late or is dropped entirely.
		if (!status.active && hasStreaming()) {
			clearStreaming();
		}
		// #628: an idle agent has no running calls; a cancelled call never gets a
		// result row, so its live card tears down here.
		if (!status.active && liveTools.size > 0) liveTools = EMPTY_LIVE_TOOLS;
	}

	function hasStreaming(): boolean {
		return (
			streamPreview.pending ||
			streamingText.length > 0 ||
			streamingReasoning.length > 0 ||
			streamingToolInputs.length > 0
		);
	}

	function clearStreaming(): void {
		streamPreview.reset();
		streamingText = "";
		streamingReasoning = "";
		streamingToolInputs = [];
	}

	function handleStreamChunk(data: unknown): void {
		const evt = data as {
			thread_id?: string;
			chunk?: StreamingToolChunk & { content?: string; redacted_data?: string };
		};
		if (evt.thread_id !== threadId) return;
		// Text/thinking deltas buffer for smoothed reveal; tool_use_* and done
		// end the prose phase and reveal everything buffered now (#587).
		applyStreamPreviewChunk(streamPreview, evt.chunk);
		const nextToolInputs = reduceStreamingToolInputs(streamingToolInputs, evt.chunk);
		if (nextToolInputs !== streamingToolInputs) streamingToolInputs = nextToolInputs;
	}

	// #540: a generated, renamed, or synced title lands live. Only `thread`
	// and its SWR entry change; an open inline edit keeps its own draft.
	function setThreadTitle(update: ThreadTitleUpdate): void {
		const next = applyThreadTitleUpdate(thread, update);
		if (!next || next === thread) return;
		thread = next;
		setCache(`thread:${threadId}`, next);
	}

	function handleThreadUpdated(data: unknown): void {
		setThreadTitle(data as ThreadTitleUpdate);
	}

	// Fallback while untitled: a missed `thread:updated` frame (reconnect gap,
	// older daemon) still surfaces the generated title on the next poll.
	let titleRefreshInFlight = false;
	async function refreshTitleIfMissing(): Promise<void> {
		if (titleRefreshInFlight || !needsTitleRefresh(thread)) return;
		titleRefreshInFlight = true;
		try {
			const fresh = await client.getThread(threadId);
			if (!destroyed) setThreadTitle({ thread_id: threadId, title: fresh.title ?? null });
		} catch {
			// The next poll retries.
		} finally {
			titleRefreshInFlight = false;
		}
	}

	async function loadInitial(): Promise<void> {
		try {
			const [loadedThread, loadedMessages] = await Promise.all([
				fetchCached(`thread:${threadId}`, () => client.getThread(threadId), { staleTimeMs: 5_000 }),
				fetchCached(
					`thread:${threadId}:messages`,
					() => client.listMessages(threadId) as unknown as Promise<LocalMessage[]>,
					{ staleTimeMs: 5_000 },
				),
			]);
			if (destroyed) return;
			thread = loadedThread;
			messages = mergeMessages(messages, loadedMessages);
			setCache(`thread:${threadId}:messages`, messages);
			loadError = null;
			yardState = reconcileYardExecutions(yardState, messages);
			scanForAppPanels();
			maybeLoadProvenance();
		} catch (error) {
			if (destroyed) return;
			if (!thread) {
				loadError = error instanceof Error ? error.message : "Failed to load thread";
			}
		}
	}

	onMount(async () => {
		client.on("yard:execution", onYardExecution);
		client.on("thread:status", handleThreadStatus);
		client.on("thread:updated", handleThreadUpdated);
		client.on("llm:refusal", onLlmRefusal);
		client.on("llm:fallback", onLlmFallback);
		client.on("llm:rate_limit_parked", onRateLimitParked);
		client.on("llm:rate_limit_park_cleared", onRateLimitParkCleared);
		client.on("stream:chunk", handleStreamChunk);
		client.on("mcp:progress", handleMcpProgress);
		client.on("tool:output", handleToolOutput);
		window.addEventListener("keydown", onWindowKeydown);
		client.on("error", handleServerError);
		connectWebSocket();
		subscribeToThread(threadId);
		void loadModelDisplayNames();

		await loadInitial();
		if (destroyed) return;

		pollInterval = setInterval(() => {
			// Release completed aux cards whose persisted row never arrived (#352).
			pendingAuxInvokes = prunePersistedAuxInvokes(pendingAuxInvokes, new Set());
			void pollMessages();
			void pollStatus();
			void refreshTitleIfMissing();
		}, 5000);
		// Display names change only when the catalog does; refresh slowly.
		namesInterval = setInterval(() => void loadModelDisplayNames(true), 60_000);

		try {
			const data = await client.getThreadStatus(threadId);
			if (!destroyed) handleThreadStatus(data);
		} catch (error) {
			console.error("Failed to load thread status:", error);
		}
	});

	onDestroy(() => {
		destroyed = true;
		streamPreview.dispose();
		client.off("yard:execution", onYardExecution);
		unsubscribeWs();
		unsubscribeApps();
		unsubscribeHost();
		// Drop only this thread's subscription. The WebSocket itself is shared
		// app-wide (SystemMap status chips, FilesView updates, MCP App tool
		// dispatch) — closing it here would silently kill those for the rest of
		// the tab's life. The unsubscribe also soft-deletes this connection's
		// client_sessions row server-side.
		client.unsubscribe(threadId);
		if (pollInterval !== null) clearInterval(pollInterval);
		if (namesInterval !== null) clearInterval(namesInterval);
		client.off("thread:status", handleThreadStatus);
		client.off("thread:updated", handleThreadUpdated);
		client.off("llm:refusal", onLlmRefusal);
		client.off("llm:fallback", onLlmFallback);
		client.off("llm:rate_limit_parked", onRateLimitParked);
		client.off("llm:rate_limit_park_cleared", onRateLimitParkCleared);
		client.off("stream:chunk", handleStreamChunk);
		client.off("mcp:progress", handleMcpProgress);
		client.off("tool:output", handleToolOutput);
		if (typeof window !== "undefined") window.removeEventListener("keydown", onWindowKeydown);
		client.off("error", handleServerError);
	});

	/**
	 * A server `error` frame (`{ type: "error", code, message }`) — e.g. a
	 * rejected `message:send` (#402). Socket-level `error` events carry no
	 * string `code`, so they are ignored here; the reconnect loop owns those.
	 */
	function handleServerError(data: unknown): void {
		if (typeof data !== "object" || data === null) return;
		const err = data as { code?: unknown; message?: unknown };
		if (typeof err.code !== "string" || typeof err.message !== "string") return;
		sendError = err.message;
		waiting = false;
		const snapshot = lastSend;
		lastSend = null;
		if (!snapshot) return;
		if (!inputText.trim()) inputText = snapshot.text;
		if (snapshot.files.length > 0) {
			pendingFiles = [...snapshot.files, ...pendingFiles];
			uploadStatus = `${pendingFiles.length} attachment${pendingFiles.length === 1 ? "" : "s"} staged`;
		}
	}

	async function handleSendMessage(): Promise<void> {
		if (!inputText.trim() && pendingFiles.length === 0) return;
		if (sending) return;
		sending = true;
		sendError = null;
		cancelNotice = null;
		lastSend = null;
		try {
			// #158: the attachment is held client-side until now and uploaded as
			// part of the send. If the upload fails, abort the whole send — keep the
			// text and the held file so the user can retry — rather than dispatching
			// a message that references a file that never landed.
			const fileIds: string[] = [];
			if (pendingFiles.length > 0) {
				uploadStatus = `Uploading ${pendingFiles.length} attachment${pendingFiles.length === 1 ? "" : "s"}…`;
				try {
					for (const file of pendingFiles) {
						const uploaded = await client.uploadFile(file, file.name);
						if (uploaded.id) fileIds.push(uploaded.id);
					}
				} catch (error) {
					console.error("Failed to upload attachment:", error);
					uploadStatus = "Upload failed — message not sent";
					return;
				}
			}
			const text = inputText.trim();
			const accepted = client.sendMessage(threadId, text, {
				modelId: modelStore.getModel() || undefined,
				fileIds,
			});
			if (!accepted) {
				showSendFailure("Not connected. Try again when the connection returns.");
				return;
			}
			lastSend = { text: inputText, files: pendingFiles };
			inputText = "";
			pendingFiles = [];
			uploadStatus = null;
			waitingSinceMessageCount = messages.length;
			waiting = true;
		} catch (error) {
			console.error("Failed to send message:", error);
			showSendFailure(error instanceof Error ? error.message : String(error));
		} finally {
			sending = false;
		}
	}

	function showSendFailure(message: string): void {
		sendError = message;
		uploadStatus =
			pendingFiles.length > 0
				? `${pendingFiles.length} attachment${pendingFiles.length === 1 ? "" : "s"} staged`
				: null;
	}

	async function handleCancel(): Promise<void> {
		// The host may wait up to 15 s for other hosts to answer (#1077): say the stop was sent,
		// and send no second one meanwhile.
		if (cancelling) return;
		cancelling = true;
		cancelNotice = "Stop sent. Waiting for the hosts to answer…";
		try {
			cancelNotice = describeCancelResult(await client.cancelThread(threadId));
		} catch (error) {
			cancelNotice = null;
			console.error("Failed to cancel agent:", error);
		} finally {
			cancelling = false;
		}
	}

	// #1122: redaction erases the stored text on every host. The transcript shows
	// the placeholder at once instead of waiting for the next poll.
	let redactError = $state<string | null>(null);
	let redactingThread = $state(false);

	function showRedacted(next: LocalMessage[]): void {
		messages = next;
		setCache(`thread:${threadId}:messages`, messages);
	}

	async function handleRedactMessage(messageId: string): Promise<void> {
		if (
			!confirm(
				"Redact this message? Its text, and anything Bound derived from it, is erased on every host. This cannot be undone.",
			)
		) {
			return;
		}
		redactError = null;
		try {
			await client.redactMessage(threadId, messageId);
			showRedacted(applyRedaction(messages, messageId));
		} catch (error) {
			redactError = error instanceof Error ? error.message : "Redaction failed";
		}
	}

	async function handleRedactThread(): Promise<void> {
		if (redactingThread) return;
		if (
			!confirm(
				"Redact this entire thread? Every message, the title, the summary, and the memories drawn from it are erased on every host. This cannot be undone.",
			)
		) {
			return;
		}
		redactingThread = true;
		redactError = null;
		try {
			await client.redactThread(threadId);
			showRedacted(applyRedaction(messages));
			if (thread) thread = { ...thread, title: null };
		} catch (error) {
			redactError = error instanceof Error ? error.message : "Redaction failed";
		} finally {
			redactingThread = false;
		}
	}

	let fileInputEl: HTMLInputElement | null = null;

	/**
	 * Stage picked/pasted files after the #486 attachment check: unsupported
	 * video containers and oversized videos are refused here with a status
	 * line instead of failing later at upload.
	 */
	function stageFiles(files: File[]): void {
		const accepted: File[] = [];
		const rejected: string[] = [];
		for (const file of files) {
			const check = validateAttachment(file);
			if (check.ok) accepted.push(file);
			else rejected.push(check.reason);
		}
		pendingFiles = [...pendingFiles, ...accepted];
		const staged = `${pendingFiles.length} attachment${pendingFiles.length === 1 ? "" : "s"} staged`;
		uploadStatus = rejected.length > 0 ? `${rejected.join("; ")} — ${staged}` : staged;
	}

	function handleFileChange(e: Event): void {
		const input = e.target as HTMLInputElement;
		if (!input.files || input.files.length === 0) return;
		// #158: hold files, don't upload yet — upload happens atomically on send.
		stageFiles(Array.from(input.files));
		input.value = "";
	}

	function handleBackClick(): void {
		navigateTo(from ?? "/");
	}

	function handlePaste(e: ClipboardEvent): void {
		const mediaFiles = Array.from(e.clipboardData?.files ?? []).filter(
			(file) => file.type.startsWith("image/") || file.type.startsWith("video/"),
		);
		if (mediaFiles.length === 0) return;
		// Let text paste retain the browser default; image/video clipboard items
		// become ordinary staged attachments and travel through the same upload path.
		e.preventDefault();
		stageFiles(mediaFiles);
	}

	function handleKeydown(e: KeyboardEvent): void {
		// isComposing: the Enter that commits an IME composition (CJK input) must
		// not dispatch the half-composed message.
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			handleSendMessage();
		}
	}

	function viewTitle(): string {
		if (thread?.title && thread.title.trim().length > 0) return thread.title.trim();
		if (messages.length === 0) return "New Conversation";
		return "Conversation";
	}

	// Inline header rename, same contract as ThreadList's: Enter or blur saves,
	// Escape cancels, and a blank or unchanged title closes without a request.
	let editingTitle = $state(false);
	let titleDraft = $state("");
	let titleInput = $state<HTMLInputElement | undefined>();
	let committingTitle = $state(false);
	let renameError = $state<string | null>(null);

	async function startRename(): Promise<void> {
		if (!thread) return;
		// Seed from the stored title, never the placeholder viewTitle() shows for
		// an untitled thread: a placeholder draft would compare as a change and a
		// stray blur would save it, which also blocks the generated title for good.
		titleDraft = thread.title?.trim() ?? "";
		renameError = null;
		editingTitle = true;
		await tick();
		titleInput?.focus();
		titleInput?.select();
	}

	function cancelRename(): void {
		editingTitle = false;
		titleDraft = "";
	}

	async function commitRename(): Promise<void> {
		if (!editingTitle || committingTitle || !thread) return;
		const title = resolveTitleEdit(titleDraft, thread.title);
		if (title === null) {
			cancelRename();
			return;
		}
		committingTitle = true;
		try {
			const updated = await client.renameThread(threadId, title);
			if (thread) thread = { ...thread, title: updated.title ?? title };
		} catch (error) {
			renameError = error instanceof Error ? error.message : "Rename failed";
		} finally {
			committingTitle = false;
			cancelRename();
		}
	}

	function onTitleKeydown(event: KeyboardEvent): void {
		if (event.key === "Escape") {
			event.preventDefault();
			cancelRename();
		} else if (event.key === "Enter" && !event.isComposing) {
			event.preventDefault();
			void commitRename();
		}
	}

	const lineColor = $derived(thread ? getLineColor(thread.color) : "#999");
	const lineName = $derived(thread ? getLineName(thread.color) : "");

	// Right-side Context pane info
	const allToolCalls = $derived(messages.filter((m) => m.role === "tool_call").length);
	const firstMessageAt = $derived(messages[0]?.created_at ?? null);

	// The latest message's serving model (a backend id); also the selector's
	// prefill when the thread has no model_hint.
	const latestMessageModel = $derived.by((): string | null => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const mid = messages[i].model_id;
			if (mid) return mid;
		}
		return null;
	});

	// Thread's active model. An explicit pick in ModelSelector, the thread's
	// model_hint, or a running turn's live model wins immediately; otherwise the
	// model the next turn will request (#390: a refusal substitute yields to the
	// original), then the picker's store value.
	const activeModel = $derived.by((): string => {
		if (pickedModel) return pickedModel;
		if (thread?.model_hint) return thread.model_hint;
		if (agentActive && liveModel) return liveModel;
		return requestedFallbackModel ?? (storeModel || "\u2014");
	});
	// Thread header chip + off-preferred / pin styling (§9.1). The latest turn's
	// route_id tells us the serving host/provider; when it differs from the
	// model's preferred route the chip shows a `· via host / provider` suffix.
	// `route_id` is `${siteId}:${provider}:${backendId}`; the chip renders
	// `provider` + host. We only surface the suffix when a substitution or a
	// non-default route is in play — approximated here by a turn carrying a
	// `substituted_from` (ran off its preferred model/route).
	const latestTurn = $derived.by((): TurnProvenanceInfo | null => {
		// An open turn has not finished (#1087): it carries no outcome, so the
		// chip and the next turn's requested model read the latest finished turn.
		const finished = turnProvenance.filter((t) => t.status !== "open");
		if (finished.length === 0) return null;
		return finished.reduce((a, b) => (a.created_at >= b.created_at ? a : b));
	});

	// The model a hint-less thread's next turn requests (#390): a temporary
	// refusal substitute must not hijack it, so the original wins.
	const requestedFallbackModel = $derived(
		requestedModelForNextTurn(latestTurn, latestMessageModel),
	);

	function routeParts(routeId: string | null): { host: string | null; provider: string | null } {
		const parsed = routeId ? parseRouteId(routeId) : null;
		if (!parsed) return { host: null, provider: null };
		return { host: hostBySite.get(parsed.siteId) ?? null, provider: parsed.provider };
	}

	// Substitution = the model itself was swapped (refusal); failover = same
	// model served by a later route after a route error. They read differently.
	const chipKind = $derived.by((): "substitution" | "failover" | null => {
		const t = latestTurn;
		if (!t) return null;
		if (t.substituted_from && t.substituted_from !== t.model_id) return "substitution";
		if (t.substituted_from || t.attempts?.some((a) => a.outcome === "route-error"))
			return "failover";
		return null;
	});

	const chipVia = $derived.by((): { host: string | null; provider: string | null } => {
		const t = latestTurn;
		if (!t || !chipKind) return { host: null, provider: null };
		return routeParts(t.route_id);
	});

	// The substitute's display name for the header chip (#391): the via suffix
	// belongs to the substitute, so the chip names it beside the requested model.
	const chipSubstitute = $derived(
		chipKind === "substitution" && latestTurn ? modelDisplay(latestTurn.model_id) : null,
	);

	// Live substitution from the `llm:fallback` WS frame (#391), shown until any
	// newer saved turn lands: the provenance refetch it triggers either carries
	// the substitution durably or, on a later normal turn, retires it.
	let liveSubstitution = $state<{
		original: string;
		substitute: string | null;
		category: string | null;
		noticeId: string;
		/** Latest saved turn when the frame arrived; a different one supersedes it. */
		afterTurnId: string | null;
	} | null>(null);
	let liveRefusalCategory: string | null = null;

	function onLlmRefusal(data: LlmRefusalEvent): void {
		if (data.thread_id !== threadId) return;
		liveRefusalCategory = data.category;
	}

	// #387: the turn is parked on a single-route usage limit until its reset.
	// Cleared when the resume runs, a new message supersedes it, or a cancel.
	let rateLimitPark = $state<LlmRateLimitParkedEvent | null>(null);

	function onRateLimitParked(data: LlmRateLimitParkedEvent): void {
		if (data.thread_id !== threadId) return;
		rateLimitPark = data;
	}

	function onRateLimitParkCleared(data: LlmRateLimitParkClearedEvent): void {
		if (data.thread_id !== threadId) return;
		rateLimitPark = null;
	}

	function onLlmFallback(data: LlmFallbackEvent): void {
		if (data.thread_id !== threadId) return;
		liveSubstitution = {
			original: data.refused_model,
			substitute: data.substitute_model,
			category: liveRefusalCategory,
			noticeId: `live:${data.refused_model}:${Date.now()}`,
			afterTurnId: latestTurn?.id ?? null,
		};
		liveRefusalCategory = null;
		void loadProvenance();
	}

	// A newer saved turn retires the live notice, so it cannot outlive its turn
	// and reappear over later normal, non-substituted turns.
	$effect(() => {
		const live = liveSubstitution;
		const t = latestTurn;
		if (live && t && t.id !== live.afterTurnId) liveSubstitution = null;
	});

	// Model-substitution notice (§9.2): surfaced when the latest turn ran a
	// different model than requested. `substituted_from` is the original. A live
	// WS substitution shows before the turn row lands.
	const modelSubstitution = $derived.by(
		(): {
			original: string;
			substitute: string | null;
			category: string | null;
			explanation: string | null;
			noticeId: string;
		} | null => {
			const t = latestTurn;
			if (t?.substituted_from && t.substituted_from !== t.model_id) {
				const refusal = t.attempts?.find((a) => a.outcome === "refusal");
				return {
					original: t.substituted_from,
					substitute: t.model_id,
					category: refusal?.refusal_category ?? null,
					explanation: null,
					noticeId: `substitution:${t.id}`,
				};
			}
			if (liveSubstitution) {
				const { afterTurnId: _after, ...live } = liveSubstitution;
				return { ...live, explanation: null };
			}
			return null;
		},
	);

	// Retry the original model (#391): the next send requests it. There is no
	// server-side substitution pin, so selecting the original is the whole retry.
	function retrySubstitution(): void {
		const original = modelSubstitution?.original;
		if (!original) return;
		pickedModel = original;
		modelStore.setModel(original);
		liveSubstitution = null;
	}

	// Route-failover notice (§9.2): the full notice once one route has failed
	// repeatedly across the recent turn window, and a compact one on the first
	// failover (#391) so a one-off is visible too.
	const routeFailover = $derived.by((): RouteFailoverInfo | null =>
		buildRouteFailover(turnProvenance, (routeId) => {
			const p = routeParts(routeId);
			return p.host && p.provider ? `${p.host} / ${p.provider}` : routeId;
		}),
	);

	// User-message turn stops for the mini-timeline in the Context pane. Each
	// user message is a "stop" on the line; the last is the current turn.
	const userTurns = $derived(messages.filter((m) => m.role === "user"));

	function turnPreview(content: string): string {
		const compact = contentPreviewText(content).replace(/\s+/g, " ").trim();
		if (compact.length <= 56) return compact;
		return `${compact.slice(0, 55)}…`;
	}
</script>

<div class="line-view" style="--line-color: {lineColor}">
	{#if loadError}
		<div class="load-error" role="alert">
			<span>Failed to load thread: {loadError}</span>
			<button type="button" onclick={() => void loadInitial()}>Retry</button>
		</div>
	{/if}
	<!-- Header -->
	<div class="line-header">
		<button class="back-btn" onclick={handleBackClick}>
			<ChevronLeft size={14} />
			Map
		</button>

		<div class="title-block">
			{#if thread}
				<LineBadge lineIndex={thread.color} size="large" />
			{/if}
			<div class="title-text">
				{#if thread}
					<div class="kicker">{lineName} Line</div>
				{/if}
				{#if editingTitle}
					<input
						class="title-input"
						bind:this={titleInput}
						bind:value={titleDraft}
						maxlength={MAX_THREAD_TITLE_LENGTH}
						disabled={committingTitle}
						placeholder={viewTitle()}
						aria-label="Thread title"
						onkeydown={onTitleKeydown}
						onblur={() => void commitRename()}
					/>
				{:else}
					<div class="title-row">
						<h1 class="title">{viewTitle()}</h1>
						{#if thread}
							<button
								type="button"
								class="rename-button"
								title="Rename thread"
								aria-label={`Rename ${viewTitle()}`}
								onclick={() => void startRename()}
							>
								<Pencil size={14} />
							</button>
						{/if}
					</div>
				{/if}
				{#if renameError}
					<p class="rename-error" role="alert">Rename failed: {renameError}</p>
				{/if}
				{#if redactError}
					<p class="redact-error" role="alert">Redaction failed: {redactError}</p>
				{/if}
			</div>
			{#if thread}
				<StatusChip status={agentActive ? "active" : "idle"} />
				<ThreadModelChip
					model={modelDisplay(activeModel)}
					substitute={chipSubstitute}
					viaHost={chipVia.host}
					viaProvider={chipVia.provider}
					kind={chipKind}
				/>
				{@const sessionHosts = attachedSessionHosts(thread)}
				{#if sessionHosts.length > 0}
					<span class="session-badge" title={attachedSessionTitle(sessionHosts)}>
						<span class="session-dot"></span>
						<span class="session-host">{attachedSessionLabel(sessionHosts)}</span>
					</span>
				{/if}
			{/if}
			{#if agentActive}
				<span class="agent-state">
					{agentState === "tool_call" ? "Using tool…" : "Thinking…"}
				</span>
				<Btn variant="danger" size="sm" disabled={cancelling} onclick={handleCancel}>
					{#snippet children()}Cancel{/snippet}
				</Btn>
			{/if}
			<button
				type="button"
				class="search-toggle"
				class:active={searchOpen}
				title="Search this thread (Ctrl/⌘+F or /)"
				aria-label="Search this thread"
				onclick={() => (searchOpen ? closeSearch() : void openSearch())}
			>
				<Search size={14} />
			</button>
			{#if thread}
				<button
					type="button"
					class="redact-thread"
					title="Redact this thread"
					aria-label="Redact this thread"
					disabled={redactingThread}
					onclick={() => void handleRedactThread()}
				>
					<EyeOff size={14} />
				</button>
			{/if}
		</div>
	</div>
	{#if searchOpen}
		<div class="thread-search" role="search">
			<Search size={13} />
			<input
				class="thread-search-input"
				type="search"
				placeholder="Search messages, reasoning, and tool calls…"
				aria-label="Search transcript"
				bind:this={searchInput}
				bind:value={searchQuery}
				oninput={() => (searchIndex = 0)}
				onkeydown={onSearchKeydown}
			/>
			<span class="thread-search-count" aria-live="polite">
				{#if searchQuery.trim()}
					{searchCount === 0
						? "No matches"
						: `${wrapHitIndex(searchIndex, searchCount) + 1} of ${searchCount}`}
				{/if}
			</span>
			<button
				type="button"
				class="thread-search-btn"
				aria-label="Previous match"
				disabled={searchCount === 0}
				onclick={() => stepSearch(-1)}>↑</button
			>
			<button
				type="button"
				class="thread-search-btn"
				aria-label="Next match"
				disabled={searchCount === 0}
				onclick={() => stepSearch(1)}>↓</button
			>
			<button
				type="button"
				class="thread-search-btn"
				aria-label="Close search"
				onclick={closeSearch}
			>
				<X size={13} />
			</button>
		</div>
	{/if}
	{#if rateLimitPark}
		<div class="rate-limit-park" role="status">
			Waiting for {modelDisplay(rateLimitPark.model)} quota reset at
			{new Date(rateLimitPark.resets_at).toLocaleString()} (send a message or switch model to override)
		</div>
	{/if}

	<!-- Body: conversation + right panel -->
	<div class="body">
		<div class="conversation">
			<MessageList
				{messages}
				{waiting}
				{streamingText}
				{streamingReasoning}
				{streamingToolInputs}
				turnRange={panelMode === "debugger" ? turnRange : null}
				scrollRequest={panelMode === "context" ? scrollRequest : null}
				threadColor={thread?.color ?? 0}
				userDisplayName={thread?.userDisplayName ?? null}
				agentName={thread?.agentName ?? null}
				auxAgentName={thread?.auxAgentName ?? null}
				{lineColor}
				isAgentActive={agentActive}
				appInstances={threadAppInstances}
				{yardTrees}
				{pendingAuxInvokes}
				{turnProvenance}
				{describeRoute}
				{modelDisplay}
				{routeFailover}
				{modelSubstitution}
				onRetrySubstitution={retrySubstitution}
				{threadId}
				onRedactMessage={(id) => void handleRedactMessage(id)}
				{liveTools}
				searchQuery={searchOpen ? searchQuery : ""}
				{searchIndex}
				{onSearchResults}
			/>

			<!-- Input bar -->
			<div class="input-wrap">
				<div class="input-row">
					<textarea
						bind:value={inputText}
						placeholder="Address the agent…"
						rows={2}
						disabled={sending}
						onkeydown={handleKeydown}
						onpaste={handlePaste}></textarea>
					<button
						class="dispatch"
						class:active={inputText.trim().length > 0}
						onclick={handleSendMessage}
						disabled={sending || (!inputText.trim() && pendingFiles.length === 0)}
					>
						{sending ? "Sending" : "Dispatch"}
					</button>
				</div>
				<div class="input-meta">
					<ModelSelector
						modelHint={thread?.model_hint}
						fallbackModel={requestedFallbackModel}
						onselect={(id) => {
							pickedModel = id;
						}}
					/>
					<EffortSelector model={activeModel} />
					<label class="attach">
						<Paperclip size={11} />
						Attach
						<input
							type="file"
							class="file-input"
							multiple
							onchange={handleFileChange}
							bind:this={fileInputEl}
						/>
					</label>
					{#if sendError}
						<span class="send-error" role="alert">Send failed: {sendError}</span>
					{/if}
					{#if uploadStatus}
						<span class="upload-status">{uploadStatus}</span>
					{/if}
					{#if cancelNotice}
						<span class="upload-status" role="status">{cancelNotice}</span>
					{/if}
					<div class="spacer"></div>
					<span class="hint">⏎ send · ⇧⏎ newline</span>
				</div>
			</div>
		</div>

		<aside class="right-panel">
			<div class="panel-toggle">
				<button
					class="mode-btn"
					class:active={panelMode === "context"}
					onclick={() => (panelMode = "context")}
				>
					Context
				</button>
				<button
					class="mode-btn"
					class:active={panelMode === "debugger"}
					onclick={() => (panelMode = "debugger")}
				>
					Debugger
				</button>
			</div>

			<div class="panel-body">
				{#if panelMode === "context"}
					<div class="context-pane">
						{#if thread}
							<div class="context-header">
								<LineBadge lineIndex={thread.color} size="compact" />
								<span class="line-title">{lineName} Line</span>
							</div>
							<div class="fields">
								<div class="field">
									<span class="kicker">Reference</span>
									<span class="mono">{thread.id.slice(0, 10)}</span>
								</div>
								<div class="field">
									<span class="kicker">Model</span>
									<span class="mono">{modelDisplay(activeModel)}</span>
								</div>
								<div class="field">
									<span class="kicker">Opened</span>
									<span class="mono">
										{firstMessageAt ? formatRelativeTime(firstMessageAt) : "—"}
									</span>
								</div>
								<div class="field">
									<span class="kicker">Messages</span>
									<span class="mono tnum">{messages.length}</span>
								</div>
								<div class="field">
									<span class="kicker">Tool calls</span>
									<span class="mono tnum">{allToolCalls}</span>
								</div>
								<div class="field">
									<span class="kicker">Status</span>
									<span class="mono" style="color: {agentActive ? 'var(--ok)' : 'var(--ink-3)'}">
										{agentActive ? "Live" : "Idle"}
									</span>
								</div>
							</div>

							{#if userTurns.length > 0}
								<div class="turns-section">
									<div class="turns-kicker">Turns · {userTurns.length}</div>
									<div class="turns-list">
										{#each userTurns as turn, i}
											{@const isLast = i === userTurns.length - 1}
											<button
												type="button"
												class="turn-stop"
												class:turn-stop-current={isLast}
												onclick={() => scrollToTurn(turn.id)}
												title="Jump to this message in the conversation"
											>
												<div class="turn-rail">
													{#if !isLast}
														<div class="turn-rail-line" style="background: {lineColor}"></div>
													{/if}
													<div
														class="turn-dot"
														class:turn-dot-current={isLast}
														style={isLast
															? `border-color: ${lineColor}; background: var(--paper)`
															: `background: ${lineColor}; border-color: ${lineColor}`}
													></div>
												</div>
												<div class="turn-body">
													<div class="turn-preview" class:turn-preview-current={isLast}>
														{turnPreview(turn.content)}
													</div>
													<div class="turn-time mono">{fmtHhmm(turn.created_at)}</div>
												</div>
											</button>
										{/each}
									</div>
								</div>
							{/if}
						{:else}
							<div class="empty">Loading thread…</div>
						{/if}
					</div>
				{:else}
					<ContextDebugPanel
						{threadId}
						{wsEvents}
						{modelDisplay}
						onTurnChange={(range) => (turnRange = range)}
					/>
				{/if}
			</div>
		</aside>
	</div>
</div>

<style>
	.line-view {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;
		overflow: hidden;
	}

	.line-header {
		display: flex;
		align-items: stretch;
		border-bottom: 1px solid var(--ink);
		background: var(--paper);
	}

	.back-btn {
		padding: 0 18px;
		background: var(--paper-3);
		border: none;
		border-right: 1px solid var(--rule-soft);
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 8px;
		color: var(--ink-2);
		font-family: var(--font-display);
		font-size: 12.5px;
		font-weight: 500;
	}

	.back-btn:hover {
		background: var(--paper-2);
	}

	.title-block {
		flex: 1;
		padding: 16px 22px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 14px;
		min-width: 0;
	}

	.title-text {
		flex: 1;
		min-width: 0;
	}

	.kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	.title {
		margin: 2px 0 0;
		font-family: var(--font-header);
		font-size: 26px;
		font-weight: 700;
		letter-spacing: -0.018em;
		/* 1.08 sheared descenders (g/y/p/j) at the bottom: overflow:hidden (needed
		   for the ellipsis) clips a line box tighter than the glyph box. #162 */
		line-height: 1.25;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		color: var(--ink);
	}

	.title-row {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
	}

	.rename-button {
		flex: none;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 4px;
		border: 0;
		background: transparent;
		color: var(--ink-3);
		cursor: pointer;
	}

	.rename-button:hover,
	.rename-button:focus-visible {
		color: var(--accent);
	}

	.title-input {
		width: 100%;
		box-sizing: border-box;
		margin: 2px 0 0;
		padding: 2px 6px;
		border: 1px solid var(--accent);
		border-radius: 3px;
		background: var(--paper);
		color: var(--ink);
		font-family: var(--font-header);
		font-size: 26px;
		font-weight: 700;
		letter-spacing: -0.018em;
		line-height: 1.25;
	}

	.rename-error,
	.redact-error {
		margin: 4px 0 0;
		font-size: var(--fs-small, 12px);
		color: var(--err);
	}

	.agent-state {
		font-family: var(--font-body);
		font-size: 11.5px;
		color: var(--ok);
	}

	.session-badge {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		max-width: 160px;
		padding: 3px 7px;
		border: 1px solid color-mix(in srgb, var(--accent-blue) 38%, transparent);
		border-radius: 999px;
		background: color-mix(in srgb, var(--accent-blue) 10%, transparent);
		color: var(--accent-blue);
		font-family: var(--font-body);
		font-size: 10px;
		font-weight: 600;
		white-space: nowrap;
	}

	.session-host {
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.session-dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: currentColor;
		box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 14%, transparent);
		flex-shrink: 0;
	}

	.body {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: 1fr 380px;
		border-top: 1px solid var(--rule-soft);
	}

	.conversation {
		display: flex;
		flex-direction: column;
		overflow: hidden;
		background: var(--paper);
		min-width: 0;
	}

	.input-wrap {
		border-top: 1px solid var(--rule-soft);
		background: var(--paper-2);
		padding: 14px 36px 18px;
		flex-shrink: 0;
	}

	.input-row {
		display: flex;
		gap: 0;
		align-items: stretch;
		border: 1px solid var(--ink);
		background: var(--paper);
	}

	textarea {
		flex: 1;
		padding: 12px 14px;
		border: none;
		outline: none;
		background: transparent;
		resize: none;
		font-family: var(--font-display);
		font-size: 14px;
		line-height: 1.5;
		color: var(--ink);
		min-height: 44px;
	}

	textarea::placeholder {
		color: var(--ink-4);
	}

	textarea:disabled {
		opacity: 0.5;
	}

	.dispatch {
		background: var(--paper-3);
		color: var(--ink-4);
		border: none;
		padding: 0 24px;
		font-family: var(--font-body);
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.2em;
		text-transform: uppercase;
		cursor: not-allowed;
	}

	.dispatch.active {
		background: var(--accent);
		color: #fff;
		cursor: pointer;
	}

	.dispatch.active:hover:not(:disabled) {
		background: var(--accent-2);
	}

	.input-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px;
		margin-top: 10px;
	}

	.attach {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 5px 10px;
		border: 1px dashed var(--rule-soft);
		background: transparent;
		cursor: pointer;
		font-size: 11.5px;
		color: var(--ink-3);
		font-family: var(--font-display);
		font-weight: 500;
		user-select: none;
	}

	.attach:hover {
		color: var(--ink-2);
		border-color: var(--ink-4);
	}

	.file-input {
		display: none;
	}

	.upload-status {
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--ok);
	}

	.send-error {
		font-family: var(--font-body);
		font-size: 11px;
		color: var(--err);
	}

	.spacer {
		flex: 1;
	}

	.hint {
		font-size: 11px;
		color: var(--ink-4);
	}

	.right-panel {
		background: var(--paper-2);
		border-left: 1px solid var(--rule-soft);
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.panel-toggle {
		display: flex;
		padding: 12px 14px;
		border-bottom: 1px solid var(--rule-soft);
		background: var(--paper);
		gap: 0;
		flex-shrink: 0;
	}

	.mode-btn {
		flex: 1;
		padding: 7px 10px;
		background: transparent;
		color: var(--ink-2);
		border: 1px solid var(--rule-soft);
		cursor: pointer;
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 500;
	}

	.mode-btn:first-child {
		border-right: none;
	}

	.mode-btn.active {
		background: var(--ink);
		color: var(--paper);
		border-color: var(--ink);
	}

	.panel-body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 20px 22px;
	}

	.context-pane .context-header {
		display: flex;
		align-items: center;
		gap: 10px;
		margin-bottom: 12px;
	}

	.line-title {
		font-family: var(--font-display);
		font-weight: 600;
		font-size: 14px;
		color: var(--ink);
	}

	.fields {
		display: grid;
		row-gap: 8px;
		border-top: 1px solid var(--rule-faint);
		padding-top: 12px;
	}

	.field {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 12px;
	}

	.field .kicker {
		color: var(--ink-4);
	}

	.field .mono {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
		font-size: 12px;
		color: var(--ink);
	}

	.empty {
		color: var(--ink-4);
		font-style: italic;
		font-size: 13px;
		text-align: center;
		padding: 32px 0;
	}

	.turns-section {
		margin-top: 20px;
	}

	.turns-kicker {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		color: var(--ink-3);
		margin-bottom: 10px;
	}

	.turns-list {
		display: flex;
		flex-direction: column;
	}

	.turn-stop {
		display: grid;
		grid-template-columns: 24px 1fr;
		align-items: flex-start;
		min-height: 32px;
		width: 100%;
		box-sizing: border-box;
		border: none;
		background: none;
		padding: 0;
		margin: 0;
		font: inherit;
		color: inherit;
		text-align: left;
		cursor: pointer;
		border-radius: 4px;
		transition: background 0.12s ease;
	}

	.turn-stop:hover {
		background: var(--rule-soft);
	}

	.turn-stop:focus-visible {
		outline: 2px solid var(--ink-3);
		outline-offset: -1px;
	}

	.turn-rail {
		position: relative;
		height: 100%;
		display: flex;
		justify-content: center;
	}

	.turn-rail-line {
		position: absolute;
		top: 14px;
		bottom: -14px;
		width: 3px;
	}

	.turn-dot {
		margin-top: 6px;
		width: 9px;
		height: 9px;
		border-radius: 50%;
		border: 2px solid;
		z-index: 1;
	}

	.turn-dot-current {
		width: 12px;
		height: 12px;
	}

	.turn-body {
		padding: 4px 0;
		min-width: 0;
	}

	.turn-preview {
		font-size: 12.5px;
		color: var(--ink-2);
		font-weight: 400;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.turn-preview-current {
		color: var(--ink);
		font-weight: 600;
	}

	.turn-time {
		font-size: 10.5px;
		color: var(--ink-4);
		letter-spacing: 0.06em;
		margin-top: 1px;
	}

	@media (max-width: 960px) {
		.body {
			grid-template-columns: 1fr;
		}
		.right-panel {
			border-left: none;
			border-top: 1px solid var(--rule-soft);
			max-height: 40vh;
		}
	}

	@media (max-width: 640px) {
		.back-btn {
			padding: 0 12px;
		}
		.title-block {
			padding: 12px 14px;
			gap: 10px;
			flex-wrap: wrap;
		}
		.title,
		.title-input {
			font-size: 19px;
		}
		.input-wrap {
			padding: 10px 14px 14px;
		}
		.dispatch {
			padding: 0 16px;
		}
		.right-panel {
			max-height: 50vh;
		}
		.panel-body {
			padding: 16px 14px;
		}
	}

	.rate-limit-park {
		padding: 6px 16px;
		font-size: 12px;
		color: var(--text-secondary, inherit);
		border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.3));
	}

	/* #631: transcript search. */
	.search-toggle {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 28px;
		height: 28px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		color: var(--ink-3);
		cursor: pointer;
	}

	.search-toggle:hover,
	.search-toggle.active {
		color: var(--ink);
		border-color: var(--ink-3);
	}

	.redact-thread {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 28px;
		height: 28px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		color: var(--ink-3);
		cursor: pointer;
	}

	.redact-thread:hover:not(:disabled) {
		color: var(--err);
		border-color: var(--err);
	}

	.redact-thread:disabled {
		cursor: default;
		opacity: 0.5;
	}

	.thread-search {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 36px;
		background: var(--paper-2);
		border-bottom: 1px solid var(--rule-soft);
		color: var(--ink-3);
	}

	.thread-search-input {
		flex: 1;
		min-width: 0;
		padding: 4px 8px;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		font: 13px var(--font-body);
		color: var(--ink);
	}

	.thread-search-input:focus {
		outline: 2px solid var(--accent);
		outline-offset: -1px;
	}

	.thread-search-count {
		min-width: 6em;
		font: 11px var(--font-body);
		font-variant-numeric: tabular-nums;
		color: var(--ink-4);
		text-align: right;
	}

	.thread-search-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 24px;
		height: 24px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		color: var(--ink-2);
		cursor: pointer;
	}

	.thread-search-btn:disabled {
		opacity: 0.4;
		cursor: default;
	}

	.load-error {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 8px 16px;
		color: var(--err);
		font-size: 13px;
	}
</style>
