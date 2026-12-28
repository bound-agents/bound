import type { BoundClient, ChildThreadSummary, ConnectionState } from "@bound/client";
import type { ContentBlock } from "@bound/llm";
import { type Message, YARD_CLIENT_CALL_ID_PREFIX } from "@bound/shared";
import type { StreamingToolInput } from "@bound/shared/streaming-tool-input";
import {
	Box,
	type DOMElement,
	type Key,
	measureElement,
	Text,
	useBoxMetrics,
	useInput,
	useStdout,
} from "ink";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	applySandboxOverride,
	describeSandboxOverride,
	type SandboxOverride,
	SandboxOverrideStore,
} from "../../tools/sandbox-override";
import {
	computeWritableRoots,
	DISABLED_SANDBOX,
	type ResolvedSandboxConfig,
} from "../../tools/sandbox-policy";
import {
	ActionBar,
	Banner,
	computeStdoutRowBudget,
	MessageBlock,
	SessionHeader,
	Spinner,
	StatusBar,
	TextInput,
	YardExecutionCard,
	YardInspectorOverlay,
} from "../components";
import { useHighlighterReady } from "../components/HighlightedCode";
import { StreamingOutputBlock } from "../components/StreamingOutputBlock";
import {
	formatStreamingToolInputHeader,
	StreamingToolInputFields,
} from "../components/StreamingToolInputCard";
import {
	formatToolCardHeader,
	formatToolCardStdout,
	ToolCallStdoutBody,
} from "../components/ToolCallCard";
import { ToolResultInspectorOverlay } from "../components/ToolResultInspectorOverlay";
import { ViewportRows } from "../components/ViewportRow";
import { useAuxRuns } from "../hooks/useAuxRuns";
import { PENDING_USER_MESSAGE_ID } from "../hooks/useMessages";
import { useSessionHud } from "../hooks/useSessionHud";
import { useStreamingOutput } from "../hooks/useStreamingOutput";
import { useTerminalSize } from "../hooks/useTerminalSize";
import { useYardExecutions, type YardTreeSnapshot } from "../hooks/useYardExecutions";
import { tokens } from "../theme";
import { readClipboardImage } from "../util/clipboard-image";
import {
	applyScrollAction,
	classifyScrollKey,
	isFollowRowClick,
	isFullscreenReservedInput,
	isInspectorKey,
	isPlainClick,
	isResultInspectKey,
	isSearchKey,
	isYankKey,
	linkAtColumn,
	type MappedMouseEvent,
	onFullscreenMouse,
	parseSgrMouse,
	renderScrollbar,
	type SgrMouseEvent,
	wheelScrollDelta,
	writeSynchronized,
} from "../util/fullscreen";
import {
	createFullscreenImageManager,
	type FullscreenImageManager,
	type ImageCells,
	itermFrameOverlay,
	lookupFullscreenImage,
	prepareViewportLine,
	visibleImagePlacements,
} from "../util/fullscreen-images";
import {
	BASE_FOCUS,
	type FocusStack,
	focusOwner,
	popFocus,
	pushFocus,
} from "../util/fullscreen-layout";
import {
	cycleMatch,
	findSearchMatches,
	firstMatchAtOrAfter,
	formatMatchCount,
	groupMatchesByLine,
	searchHighlightRanges,
	viewportForMatch,
} from "../util/fullscreen-search";
import {
	applyHighlights,
	type CopyToClipboard,
	copyToClipboard,
	extractSelectionText,
	isSelectionEmpty,
	type Selection,
	selectionRangeOnLine,
	viewportCellToPoint,
} from "../util/fullscreen-selection";
import { setFullscreenFrameOverlay } from "../util/fullscreen-stdout";
import { buildFullscreenTranscriptItems } from "../util/fullscreen-transcript";
import { getImagePreview, stampImageDescription } from "../util/image-preview";
import {
	cacheImagePreview,
	inlineMediaSignature,
	loadInlineMediaImage,
	pendingInlineMediaImageIds,
} from "../util/inline-media";
import { extractFullText } from "../util/message-text";
import { detectGraphicsProtocol } from "../util/terminal-graphics";
import {
	loadOffloadedResult,
	readLocalOffload,
	thinkingInspectTarget,
	toolResultInspectTarget,
} from "../util/tool-result-inspect";
import {
	buildToolResultMetaMap,
	buildTranscriptMargins,
	buildTurnActivityMap,
	summarizeToolArgs,
} from "../util/transcript";
import {
	createSplitTranscriptBuilder,
	EMPTY_SPLIT_TRANSCRIPT,
	type SplitTranscript,
	type SplitTranscriptBuilder,
	type TranscriptLineSource,
} from "../util/transcript-lines";
import {
	PINNED_VIEWPORT,
	resolveViewportTop,
	scrollViewport,
	type TranscriptLine,
	type ViewportState,
	viewportWindow,
} from "../util/viewport";
import {
	attachHistoricalChildThreads,
	buildYardInspectorEntries,
	isYardStructure,
	mergeAuxRuns,
	mergeInspectableYards,
	reconstructPersistedAuxRuns,
	reconstructPersistedYards,
	yardProgramsByToolCall,
} from "../util/yard-inspector";

/**
 * Slash-command palette for the input's completion menu. Kept adjacent to
 * handleSubmit's dispatch (below) and the /help listing — the three MUST
 * agree; a command in one and not the others is either undiscoverable or a
 * lie. takesArgs controls whether Tab-completion appends a trailing space.
 */
/** How long a `/sandbox` confirmation stays on screen before clearing itself. */
const SANDBOX_NOTICE_MS = 8_000;
export const CHAT_SLASH_COMPLETIONS = [
	{ value: "/help", description: "Show available commands" },
	{
		value: "/model",
		usage: "/model [name]",
		description: "Switch model (picker without a name)",
		takesArgs: true,
	},
	{ value: "/attach", description: "Switch to a different thread" },
	{
		value: "/effort",
		usage: "/effort [level|clear]",
		description: "Show or set the model's reasoning effort",
		takesArgs: true,
	},
	{ value: "/mcp", description: "MCP server configuration" },
	{ value: "/inspect", description: "Browse the transcript at full fidelity" },
	{
		value: "/sandbox",
		usage: "/sandbox [off|on|allow <path>]",
		description: "Show or override this thread's filesystem sandbox",
		takesArgs: true,
	},
	{ value: "/clear", description: "Start a new thread" },
];

/** `/help` rows, derived from CHAT_SLASH_COMPLETIONS so the two cannot drift. */
export const CHAT_HELP_ROWS: ReadonlyArray<readonly [string, string]> = CHAT_SLASH_COMPLETIONS.map(
	(c) => [("usage" in c && c.usage) || c.value, c.description] as const,
);
/** Left-column width of the `/help` table: longest usage plus a 2-col gutter. */
export const CHAT_HELP_COLUMN_WIDTH = Math.max(...CHAT_HELP_ROWS.map(([cmd]) => cmd.length)) + 2;

function editDistance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		let prev = row[0];
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const tmp = row[j];
			row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
			prev = tmp;
		}
	}
	return row[b.length];
}

/** Closest known slash command to an unknown one (prefix first, then edit distance <= 2). */
export function suggestSlashCommand(command: string): string | null {
	const lower = command.toLowerCase();
	if (!lower) return null;
	const names = CHAT_SLASH_COMPLETIONS.map((c) => c.value.slice(1));
	const prefix = names.find((n) => n.startsWith(lower) || lower.startsWith(n));
	if (prefix) return `/${prefix}`;
	let best: string | null = null;
	let bestDist = 3;
	for (const n of names) {
		const d = editDistance(lower, n);
		if (d < bestDist) {
			bestDist = d;
			best = n;
		}
	}
	return best ? `/${best}` : null;
}

/**
 * Stable cache identity for the session header's transcript source: the
 * line cache reuses an item's wrapped lines while its reference holds.
 */
const SPLASH_ITEM = { kind: "splash" } as const;

/**
 * Tag every source with the cold-highlighter state (#668). Rows built before
 * shiki lands render code uncolored; the suffix changes their cache signature
 * so the line cache rebuilds them once the highlighter becomes ready. Warm
 * sessions return the array untouched.
 */
function withSyntaxState(
	sources: TranscriptLineSource[],
	syntaxReady: boolean,
): TranscriptLineSource[] {
	if (syntaxReady) return sources;
	return sources.map((source) => ({ ...source, signature: `${source.signature}\u0000plain` }));
}

/**
 * Split the message list into the committed history and the single
 * optimistic "sending…" placeholder, if present.
 *
 * #134: the placeholder renders as the trailing `live:pending` viewport item,
 * not inside the committed history, so the in-place reconciliation in
 * useMessages (placeholder → real message at the same array slot) replaces it
 * instead of leaving a stale grey copy behind. Only one send is ever in
 * flight in boundless, so there is at most one placeholder.
 */
export function partitionPendingMessage(messages: Message[]): {
	committed: Message[];
	pending: Message | null;
} {
	const pending = messages.find((m) => m.id === PENDING_USER_MESSAGE_ID) ?? null;
	const committed = pending ? messages.filter((m) => m.id !== PENDING_USER_MESSAGE_ID) : messages;
	return { committed, pending };
}

/**
 * Spinner label for a live Yard run: whole-invocation progress (`Yard ·
 * 3/12 effects`) instead of a per-segment "Thinking" that resets between
 * loop turns and reads as a stall during minutes-long runs.
 */
function yardSpinnerLabel(tree: YardTreeSnapshot): string {
	const leaves = tree.nodes.filter((node) => !isYardStructure(node));
	const done = leaves.filter((node) => node.phase !== "started").length;
	return `Yard · ${done}/${leaves.length} effects`;
}

/**
 * One-line-plus status readout for `/sandbox` (no args): the thread's effective
 * mode, the writable roots, and — when relevant — that the host is passthrough
 * (sandbox enabled in config but can't contain here) or disabled in config.
 * Written to read as a transcript notice, not a config dump.
 */
function describeSandboxStatus(
	effective: ResolvedSandboxConfig,
	override: SandboxOverride | undefined,
	base: ResolvedSandboxConfig,
	cwd: string,
	available: boolean | null,
): string {
	const overrideLabel = describeSandboxOverride(override) ?? "configured default";
	if (!effective.enabled) {
		return `/sandbox: OFF (${overrideLabel}) — commands run UNSANDBOXED; the whole filesystem is writable and .git protection is removed.`;
	}
	const passthrough = base.enabled && available === false;
	if (passthrough) {
		return `/sandbox: enabled in config but UNAVAILABLE on this host (passthrough: onUnavailable="${base.onUnavailable}"). Commands either run unsandboxed or are refused per that setting; /sandbox allow has no effect until the sandbox can contain here.`;
	}
	const roots = computeWritableRoots(cwd, effective);
	const rootList = roots.map((r) => `  - ${r}`).join("\n");
	const profile = effective.profile ?? "default";
	const denied = effective.denyRead ?? [];
	const readLine =
		denied.length > 0
			? `\nprofile: ${profile} — reads denied for ${denied.length} credential path${denied.length === 1 ? "" : "s"}:\n${denied.map((p) => `  - ${p}`).join("\n")}`
			: process.platform === "win32"
				? `\nprofile: ${profile} — commands read only the working directory, temp, toolchains, Git configs, and sandbox.readPaths.`
				: `\nprofile: ${profile} — the whole filesystem is readable.`;
	return `/sandbox: ON (${overrideLabel}) — writes confined to:\n${rootList}${readLine}`;
}

export interface ChatViewProps {
	client: BoundClient | null;
	threadId: string;
	/** The thread owner's `users.display_name` — labels user rows lacking a stamped `user_name` (#258). */
	userDisplayName?: string | null;
	/** The main agent's configured name (#339) — labels main-agent rows and main-thread assistant headers. */
	agentName?: string | null;
	/** In an aux thread, the aux identity's name — labels that thread's assistant headers. */
	auxAgentName?: string | null;
	model: string | null;
	connectionState: ConnectionState;
	cwd: string;
	/**
	 * This client's host name. Tool calls whose satellite target names it render
	 * their tool name in the local accent; every other target is muted.
	 */
	localHostName?: string | null;
	/**
	 * Short git SHA of the running build, shown in the session header at the
	 * top of the transcript. Plumbed from boundless.tsx → App → here.
	 */
	commitHash: string;
	messages: Message[];
	inFlightTools: Map<
		string,
		{
			toolName: string;
			startTime: number;
			stdout?: string;
			/** Bumps on every coalesced stdout flush (#535). */
			stdoutSeq?: number;
			args?: Record<string, unknown>;
			threadId?: string;
		}
	>;
	/** Tool calls whose arguments are still streaming from the model (#246). */
	streamingToolInputs?: readonly StreamingToolInput[];
	mcpServerCount: number;
	bannerMessage: string | null;
	bannerType: "error" | "info" | null;
	ctrlCHint: string | null;
	isProcessing: boolean;
	onModelChange: (model: string) => void;
	/** `/effort [level]` (#392): show (no level) or set the effective reasoning effort. */
	onEffort?: (level: string) => void;
	/** Extra StatusBar segments owned by App: serving model, failover host, effort (#392). */
	statusExtras?: {
		servingModel?: string | null;
		failoverHost?: string | null;
		effort?: string | null;
	};
	onModelPicker: () => void;
	onAttachThread: () => void;
	onMcpView: () => void;
	/** Open the full-fidelity transcript inspector (`/inspect`). */
	onInspect: () => void;
	onClear: () => void;
	onBannerDismiss: () => void;
	onSendMessage: (message: string | ContentBlock[]) => boolean | undefined | Promise<boolean>;
	/**
	 * When false, ChatView yields the screen to the picker / MCP / inspector
	 * view App renders below it, keeping its viewport state mounted for the
	 * return. Defaults to true.
	 */
	active?: boolean;
	/**
	 * True while an App-level prompt rendered above ChatView (the MCP
	 * elicitation prompt, #525) owns the keyboard. ChatView stays visible but
	 * its input, scroll, and search handlers ignore keystrokes. Defaults to false.
	 */
	inputCaptured?: boolean;
	/**
	 * Rows App draws above ChatView (an open approval or elicitation prompt).
	 * The fullscreen frame shrinks by this much so the whole output fits the
	 * terminal and the prompt is not scrolled off the top. Defaults to 0.
	 */
	reservedRows?: number;
	/**
	 * Base resolved filesystem sandbox config (from `config.sandbox`), before any
	 * per-thread `/sandbox` override. The status readout and the effective-config
	 * computation start from this.
	 */
	sandbox?: ResolvedSandboxConfig;
	/**
	 * Per-thread sandbox override store (the `/sandbox` command). Operator-only,
	 * session-scoped. `/sandbox` dispatch mutates it; the HUD reads it. The tool
	 * path never receives this object — only a read-only resolver (see App).
	 */
	sandboxOverrides?: SandboxOverrideStore;
	/**
	 * Whether the mxc/lowbox sandbox can actually contain on this host. Resolved
	 * once by the session and passed in so `/sandbox` can report a passthrough
	 * host and explain that `/sandbox allow` has no effect there. `null` while the
	 * one-time probe is still settling.
	 */
	sandboxAvailable?: boolean | null;
	/**
	 * Clipboard writer for fullscreen drag-to-copy and Alt+y (#395). Defaults
	 * to OSC 52 plus the native clipboard command; tests inject a fake.
	 */
	clipboard?: CopyToClipboard;
}

/** Rows reserved under the frame so Ink never takes its full-viewport clear path. */
const FULLSCREEN_FRAME_SLACK_ROWS = 1;
/** Chrome-height guess before the first layout measurement lands. */
const FULLSCREEN_CHROME_ESTIMATE_ROWS = 6;

const fullscreenIgnoreInput = (input: string, key: Key): boolean =>
	isFullscreenReservedInput(input, key);

const NO_STREAMING_TOOL_INPUTS: readonly StreamingToolInput[] = [];

/** How long a fullscreen copy confirmation stays in the activity row. */
const COPY_NOTICE_MS = 2_500;
/** Focus-stack id of the Yard/aux inspector pane (#417). */
const INSPECTOR_LAYER = "inspector";
/** Focus-stack id of the clipped/offloaded tool-result inspector pane (#625). */
const RESULT_INSPECTOR_LAYER = "result-inspector";

/** Text of the newest assistant message with any text, for Alt+y. */
function lastAssistantText(messages: readonly Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "assistant") continue;
		const text = extractFullText(m).trim();
		if (text.length > 0) return text;
	}
	return "";
}

type SearchState = { query: string; active: number };

/**
 * Top row (0-based) and height of `node` in the frame Ink just laid out. Null
 * when that frame is taller than the terminal: it scrolled, so layout rows are
 * no longer terminal rows.
 */
function visibleBox(
	node: DOMElement,
	terminalRows: number | undefined,
): { top: number; height: number } | null {
	let root = node;
	while (root.parentNode) root = root.parentNode;
	if (terminalRows !== undefined && measureElement(root).height > terminalRows) return null;
	const { y, height } = measureElement(node);
	return { top: y, height };
}

/**
 * Mouse reports with their terminal rows turned into rows of the transcript:
 * 1 is its first row, anything above it (an approval or elicitation card,
 * #1020) is 0 or less, and the first chrome row is one past its height. The
 * boxes are read from the layout, so they are the ones on screen, also in a
 * frame that clips the transcript. A frame taller than the terminal has
 * scrolled and its rows are unknown (NaN), but the reports still get through: a
 * release must end its drag wherever it lands (#1024). `layout` changes when a
 * card opens, grows or closes, or the terminal is resized under one; without a
 * card it stays the same.
 */
function toTranscriptRows(
	events: readonly SgrMouseEvent[],
	clip: DOMElement | null,
	body: DOMElement | null,
	terminalRows: number | undefined,
): readonly MappedMouseEvent[] {
	if (events.every((event) => event.kind === "wheel")) {
		return events.map((event) => ({ ...event, screenY: event.y, layout: "" }));
	}
	const box = clip && body ? visibleBox(clip, terminalRows) : null;
	if (!body || !box) {
		return events.map((event) => ({
			...event,
			y: Number.NaN,
			screenY: event.y,
			layout: "unknown",
		}));
	}
	const { y: bodyTop, height } = measureElement(body);
	const bottom = box.top + box.height;
	const layout = box.top > 0 ? `${box.top}/${terminalRows}` : "";
	return events.map((event) => {
		let y = event.y - bodyTop;
		if (event.y <= box.top) y = event.y - box.top;
		else if (event.y > bottom) y = height + event.y - bottom;
		return { ...event, y, screenY: event.y, layout };
	});
}

/**
 * ChatView: the conversation screen (#322). The transcript renders into an
 * app-owned viewport on the alternate screen, scrolled by the mouse wheel and
 * keybinds; banners, input, and status sit in the chrome below it.
 */
export function ChatView({
	client,
	threadId,
	userDisplayName,
	agentName,
	auxAgentName,
	model,
	connectionState,
	cwd,
	localHostName = null,
	commitHash,
	messages,
	inFlightTools,
	streamingToolInputs = NO_STREAMING_TOOL_INPUTS,
	mcpServerCount,
	bannerMessage,
	bannerType,
	ctrlCHint,
	isProcessing,
	onModelChange,
	onEffort,
	statusExtras,
	onModelPicker,
	onAttachThread,
	onMcpView,
	onInspect,
	onClear,
	onBannerDismiss,
	onSendMessage,
	active = true,
	inputCaptured = false,
	reservedRows = 0,
	sandbox = DISABLED_SANDBOX,
	sandboxOverrides: providedSandboxOverrides,
	sandboxAvailable = null,
	clipboard = copyToClipboard,
}: ChatViewProps): React.ReactElement {
	// Renders that don't wire the store (tests, embedded views) get a private one.
	const [fallbackSandboxOverrides] = useState(() => new SandboxOverrideStore());
	const sandboxOverrides = providedSandboxOverrides ?? fallbackSandboxOverrides;
	const [commandError, setCommandError] = useState<string | null>(null);
	const [showHelp, setShowHelp] = useState(false);
	// The current thread's live `/sandbox` override, mirrored into React state so
	// a change repaints the HUD indicator and the status readout. The store is the
	// source of truth (it also drives the tool path); this is a render shadow of it.
	const [sandboxOverride, setSandboxOverride] = useState<SandboxOverride | undefined>(() =>
		sandboxOverrides.get(threadId),
	);
	// Ephemeral, client-only `/sandbox` confirmation rendered in the dynamic area
	// (not persisted — invariant #19 forbids `role: "system"` in the messages
	// table, and these are session chrome, not turns). Transient: it clears on the
	// next submit, on a thread switch, or after SANDBOX_NOTICE_MS. The persistent
	// reminder of an active override is the status-bar ⚠ line, not this notice.
	const [sandboxNotice, setSandboxNotice] = useState<string | null>(null);
	useEffect(() => {
		if (sandboxNotice === null) return;
		const timer = setTimeout(() => setSandboxNotice(null), SANDBOX_NOTICE_MS);
		return () => clearTimeout(timer);
	}, [sandboxNotice]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: threadId is the trigger — a switch drops the prior thread's notice
	useEffect(() => {
		setSandboxNotice(null);
	}, [threadId]);
	// Staged image attachment (Ctrl+V). Bytes, hash, and half-block preview
	// are all prepared at paste time — the preview parks in the session cache
	// under the content hash stamped into the block's description, so the
	// committed message renders it synchronously (see util/image-preview.ts).
	const [stagedImages, setStagedImages] = useState<
		Array<{
			block: ContentBlock;
			label: string;
			preview: string[];
		}>
	>([]);
	const yardExecutions = useYardExecutions(client, threadId);
	const auxRuns = useAuxRuns(client, threadId);
	// Live assistant text + reasoning for the turn in progress (#409).
	const streamingOutput = useStreamingOutput(client, threadId);
	const { columns: termColumns, rows: termRows } = useTerminalSize();
	// The oldest live Yard run on this thread anchors the processing spinner:
	// a scatter-gather run works for minutes while the generic "Thinking"
	// counter kept resetting per loop segment, reading as a stall (thread
	// 2b372dca). Anchoring elapsed at the run's start makes the indicator
	// reflect the invocation as a whole.
	const liveYard = yardExecutions.live[0];
	// In-flight tools that actually render as streaming cards: yard-client
	// dispatches live on the Yard card, and other threads' (aux) tools belong
	// to their own transcripts. The spinner gate below must count DISPLAYED
	// cards, not raw map size — during a Yard run every in-flight tool is
	// filtered, and gating on the raw size left NO liveness indicator at all
	// ("not clear if the system is actually working").
	const visibleInFlight = useMemo(
		() =>
			Array.from(inFlightTools.entries()).filter(
				([callId, t]) =>
					!callId.startsWith(YARD_CLIENT_CALL_ID_PREFIX) &&
					(!t.threadId || t.threadId === threadId),
			),
		[inFlightTools, threadId],
	);
	// Streaming tool-input rows hand off to the in-flight card once `tool:call`
	// dispatches the same id, so the two never show the same call twice.
	const visibleStreamingInputs = useMemo(
		() => streamingToolInputs.filter((input) => !inFlightTools.has(input.id)),
		[streamingToolInputs, inFlightTools],
	);
	// Live HUD: context-window gauge (context:debug events) + cluster spend
	// (spoke-local /api/metrics over the synced turns table).
	const hud = useSessionHud(client, threadId);
	const { stdout } = useStdout();
	// Per-tool_result metadata (file_path for syntax highlighting +
	// isLastInGroup for parallel-call group margin collapsing). Memoized
	// over the messages array so we walk it only when new messages arrive,
	// keeping per-frame cost flat as scrollback grows.
	const toolResultMeta = useMemo(() => buildToolResultMetaMap(messages), [messages]);

	// Per-assistant-message activity summaries (`14 tools · 1m 40s`), rendered
	// dim after the `agent` header. Same memoization rationale as the meta map.
	const turnActivity = useMemo(() => buildTurnActivityMap(messages), [messages]);

	// Split off the optimistic "sending…" placeholder: it renders as the live
	// tail item. See partitionPendingMessage / #134.
	const { committed, pending } = useMemo(() => partitionPendingMessage(messages), [messages]);

	// Prior user submissions for ↑/↓ recall, oldest → newest. Includes the
	// optimistic pending placeholder's text (it IS a submission) via the raw
	// messages array; dedupes consecutive repeats the way readline does so
	// hammering ↑ doesn't step through five identical "continue"s.
	const inputHistory = useMemo(() => {
		const out: string[] = [];
		for (const m of messages) {
			if (m.role !== "user") continue;
			const text = extractFullText(m).trim();
			if (text.length === 0) continue;
			if (out[out.length - 1] !== text) out.push(text);
		}
		return out;
	}, [messages]);

	// Per-message layout margins (compact read/search grouping) plus whether
	// the transcript currently ends inside a compact run — the dynamic area
	// below supplies the separating gap in that case, since compact rows
	// carry no bottom margin of their own.
	const layout = useMemo(
		() => buildTranscriptMargins(committed, toolResultMeta),
		[committed, toolResultMeta],
	);

	// In-flight tool cards and streaming tool inputs render inside the
	// viewport (#396) through renderToString snapshots. Their spinner header
	// rows are `liveRow` formatters: the viewport row that shows one subscribes
	// to the shared spinner clock and repaints itself (components/ViewportRow),
	// so a tick re-renders that leaf row only, not ChatView or the transcript
	// (#761). The frame-independent bodies (stdout tail, argument rows) render
	// through Ink only when their content changes (#535). A ref tracks each
	// streaming input's start time so its elapsed counter advances across
	// snapshots.
	const streamingStartTimesRef = useRef(new Map<string, number>());
	const activeInputIds = new Set(visibleStreamingInputs.map((i) => i.id));
	for (const input of visibleStreamingInputs) {
		if (!streamingStartTimesRef.current.has(input.id)) {
			streamingStartTimesRef.current.set(input.id, Date.now());
		}
	}
	for (const id of streamingStartTimesRef.current.keys()) {
		if (!activeInputIds.has(id)) streamingStartTimesRef.current.delete(id);
	}
	// Args summaries per call: the args object is fixed for a call's lifetime,
	// so the per-frame header never re-summarizes a large argument payload.
	const argsSummaryCacheRef = useRef(new WeakMap<object, string>());

	// ── Viewport transcript (#322) ─────────────────────────────────────────
	// Ordered transcript with live AND completed Yard cards interleaved at
	// their run-start position (#314), flattened to wrapped lines for the
	// app-owned viewport.
	// The 1-column scrollbar (#398) narrows the transcript by one column while
	// it shows. It shows once the transcript (rendered at the current width)
	// outgrows the viewport; the flip is stable because narrowing only adds lines.
	const [scrollbarShown, setScrollbarShown] = useState(false);
	const transcriptColumns = Math.max(1, termColumns - (scrollbarShown ? 1 : 0));
	// Media the agent showed with a reply (#458): fetch each shown image once,
	// park its preview in the session caches, and bump `mediaVersion` so the
	// transcript re-renders the rows whose load state changed.
	// Partial clients (tests, embedded views) may not expose the base URL.
	const mediaBaseUrl =
		(typeof client?.getBaseUrl === "function" ? client.getBaseUrl() : "") || undefined;
	const [mediaVersion, setMediaVersion] = useState(0);
	// Shiki loads lazily (#668): rows rendered before it lands carry an
	// uncolored-code signature so the transcript cache repaints them once.
	const syntaxReady = useHighlighterReady();
	useEffect(() => {
		if (typeof client?.downloadFileById !== "function") return;
		const ids = pendingInlineMediaImageIds(committed);
		if (ids.length === 0) return;
		const protocol = detectGraphicsProtocol();
		for (const id of ids) {
			void loadInlineMediaImage(id, (fileId) => client.downloadFileById(fileId), {
				columns: termColumns,
				protocol,
			}).then(() => setMediaVersion((v) => v + 1));
		}
		setMediaVersion((v) => v + 1);
	}, [client, committed, termColumns]);
	const committedSources = useMemo<TranscriptLineSource[]>(() => {
		// Shown-media loads finish out of band; each bump re-derives the rows so
		// their signatures (which read the load state) pick up the change.
		void mediaVersion;
		const items = buildFullscreenTranscriptItems(
			committed,
			yardExecutions.live,
			yardExecutions.completed,
		);
		const sources = items.map((item): TranscriptLineSource => {
			if (item.kind === "splash") {
				return {
					key: item.key,
					cacheRef: SPLASH_ITEM,
					signature: `${commitHash}\u0000${cwd}`,
					marginTop: 0,
					marginBottom: 1,
					render: () => <SessionHeader commitHash={commitHash} cwd={cwd} />,
				};
			}
			if (item.kind === "yard") {
				return {
					key: item.key,
					cacheRef: item.snapshot,
					signature: item.running ? "running" : "done",
					marginTop: 0,
					marginBottom: 1,
					render: () => (
						<YardExecutionCard
							tree={item.snapshot}
							running={item.running}
							terminalColumns={transcriptColumns}
							inspectable
						/>
					),
				};
			}
			const msg = item.msg;
			const meta = toolResultMeta.get(msg.id);
			const activity = turnActivity.get(msg.id);
			const m = layout.margins.get(msg.id) ?? { top: 0, bottom: 1 };
			return {
				key: item.key,
				cacheRef: msg,
				signature: JSON.stringify([
					meta?.filePath,
					meta?.toolName,
					meta?.total,
					meta?.callCreatedAt,
					activity,
					userDisplayName,
					agentName,
					auxAgentName,
					inlineMediaSignature(msg),
				]),
				marginTop: m.top,
				marginBottom: m.bottom,
				render: () => (
					<MessageBlock
						message={msg}
						filePath={meta?.filePath}
						toolName={meta?.toolName}
						toolInput={meta?.input}
						showRequest={meta?.total != null && meta.total > 1}
						callCreatedAt={meta?.callCreatedAt}
						activitySummary={activity}
						terminalColumns={transcriptColumns}
						cwd={cwd}
						userDisplayName={userDisplayName}
						agentName={agentName}
						auxAgentName={auxAgentName}
						inlineImageMarkers
						mediaBaseUrl={mediaBaseUrl}
						localHostName={localHostName}
					/>
				),
			};
		});
		return withSyntaxState(sources, syntaxReady);
	}, [
		syntaxReady,
		mediaVersion,
		mediaBaseUrl,
		committed,
		yardExecutions.live,
		yardExecutions.completed,
		toolResultMeta,
		turnActivity,
		layout,
		transcriptColumns,
		commitHash,
		cwd,
		localHostName,
		userDisplayName,
		agentName,
		auxAgentName,
	]);
	// The live tail: re-derived on every frame while cards are live, but only
	// these few items are re-flattened — the committed history above is reused
	// as-is (createSplitTranscriptBuilder), so per-frame cost is O(live items).
	const liveSources = useMemo<TranscriptLineSource[]>(() => {
		const sources: TranscriptLineSource[] = [];
		// Live turn output flows as trailing transcript items (#396), not as
		// chrome: the viewport height stays fixed while a turn streams, a pinned
		// view follows the new lines, and a detached reader's anchor (an item
		// above) never moves.
		if (pending) {
			sources.push({
				key: "live:pending",
				cacheRef: pending,
				signature: JSON.stringify([userDisplayName, agentName, auxAgentName]),
				marginTop: 0,
				marginBottom: 1,
				render: () => (
					<MessageBlock
						message={pending}
						terminalColumns={transcriptColumns}
						cwd={cwd}
						userDisplayName={userDisplayName}
						agentName={agentName}
						auxAgentName={auxAgentName}
						inlineImageMarkers
						localHostName={localHostName}
					/>
				),
			});
		}
		if (streamingOutput.text.length > 0 || streamingOutput.reasoning.length > 0) {
			sources.push({
				key: "live:stream",
				cacheRef: streamingOutput,
				signature: `${streamingOutput.text.length}\u0000${streamingOutput.reasoning.length}\u0000${agentName}\u0000${auxAgentName}`,
				marginTop: 0,
				marginBottom: 1,
				render: () => (
					<StreamingOutputBlock
						output={streamingOutput}
						threadId={threadId}
						terminalColumns={transcriptColumns}
						cwd={cwd}
						agentName={agentName}
						auxAgentName={auxAgentName}
					/>
				),
			});
		}
		for (const input of visibleStreamingInputs) {
			const inputStartTime = streamingStartTimesRef.current.get(input.id) ?? Date.now();
			sources.push({
				key: `live:input:${input.id}`,
				cacheRef: input,
				signature: `${input.partialArgs.length}\u0000${input.done}`,
				marginTop: 0,
				marginBottom: 1,
				liveRow: (frame, columns) =>
					formatStreamingToolInputHeader({
						input,
						frame,
						startTime: inputStartTime,
						terminalColumns: columns,
						localHost: localHostName,
					}),
				render: () => (
					<StreamingToolInputFields input={input} terminalColumns={transcriptColumns} />
				),
			});
		}
		const stdoutBudget = computeStdoutRowBudget(termRows, visibleInFlight.length);
		for (const [callId, tool] of visibleInFlight) {
			let argsSummary: string | undefined;
			if (tool.args) {
				argsSummary = argsSummaryCacheRef.current.get(tool.args);
				if (argsSummary === undefined) {
					argsSummary = summarizeToolArgs(tool.toolName, tool.args);
					argsSummaryCacheRef.current.set(tool.args, argsSummary);
				}
			}
			sources.push({
				key: `live:tool:${callId}`,
				cacheRef: tool,
				// The stdout tail is bounded (useToolCalls), so its length plateaus;
				// the flush sequence is what changes with new output.
				signature: `${tool.stdoutSeq ?? 0}\u0000${tool.stdout?.length ?? 0}\u0000${stdoutBudget}`,
				marginTop: 0,
				marginBottom: 1,
				liveRow: (frame, columns) =>
					formatToolCardHeader({
						toolName: tool.toolName,
						startTime: tool.startTime,
						argsSummary,
						terminalColumns: columns,
						frame,
					}),
				render: () => {
					const display = formatToolCardStdout(tool.stdout, transcriptColumns, stdoutBudget);
					return display === undefined ? <Text /> : <ToolCallStdoutBody display={display} />;
				},
			});
		}
		return withSyntaxState(sources, syntaxReady);
	}, [
		syntaxReady,
		pending,
		visibleStreamingInputs,
		streamingOutput,
		threadId,
		visibleInFlight,
		transcriptColumns,
		termRows,
		cwd,
		localHostName,
		userDisplayName,
		agentName,
		auxAgentName,
	]);
	const transcriptBuilderRef = useRef<SplitTranscriptBuilder | null>(null);
	transcriptBuilderRef.current ??= createSplitTranscriptBuilder({ prepare: prepareViewportLine });
	const [transcript, setTranscript] = useState<SplitTranscript>(EMPTY_SPLIT_TRANSCRIPT);
	// Ink's renderToString re-enters the shared reconciler/Yoga runtime, which
	// crashes when called from inside this root's render or commit. Deferring
	// to a macrotask runs it outside both; the per-item cache keeps it to
	// changed items, and the split builder skips the committed history unless
	// it changed. Image markers come off the lines into `images` (#400) and any
	// stray graphics escape is dropped once per rendered item, at cache fill.
	useEffect(() => {
		const timer = setTimeout(() => {
			const builder = transcriptBuilderRef.current;
			if (builder) setTranscript(builder.build(committedSources, liveSources, transcriptColumns));
		}, 0);
		return () => clearTimeout(timer);
	}, [committedSources, liveSources, transcriptColumns]);
	const fullscreenLines = transcript.lines;
	const [viewport, setViewport] = useState<ViewportState>(PINNED_VIEWPORT);
	const chromeRef = useRef<DOMElement>(null);
	const chromeMetrics = useBoxMetrics(chromeRef);
	const frameRows = Math.max(2, termRows - FULLSCREEN_FRAME_SLACK_ROWS - Math.max(0, reservedRows));
	const chromeRows = chromeMetrics.hasMeasured
		? chromeMetrics.height
		: FULLSCREEN_CHROME_ESTIMATE_ROWS;
	const viewportHeight = Math.max(1, frameRows - chromeRows);
	const fullscreenLineCount = fullscreenLines.length;
	useEffect(() => {
		setScrollbarShown(fullscreenLineCount > viewportHeight);
	}, [fullscreenLineCount, viewportHeight]);
	const viewportTop = resolveViewportTop(viewport, fullscreenLines, viewportHeight);
	const fullscreenLinesRef = useRef(fullscreenLines);
	fullscreenLinesRef.current = fullscreenLines;
	const viewportHeightRef = useRef(viewportHeight);
	viewportHeightRef.current = viewportHeight;
	const viewportRef = useRef(viewport);
	viewportRef.current = viewport;
	const committedRawText = useMemo(() => {
		const map = new Map<string, string>();
		for (const msg of committed) {
			if (msg.role === "user" || msg.role === "assistant" || msg.role === "alert") {
				const raw = extractFullText(msg);
				if (raw.length > 0) map.set(msg.id, raw);
			}
		}
		return map;
	}, [committed]);
	const rawTextByItem = useMemo(() => {
		if (!pending) return committedRawText;
		const raw = extractFullText(pending);
		if (raw.length === 0) return committedRawText;
		return new Map(committedRawText).set("live:pending", raw);
	}, [committedRawText, pending]);
	const rawTextByItemRef = useRef(rawTextByItem);
	rawTextByItemRef.current = rawTextByItem;
	const committedRef = useRef(committed);
	committedRef.current = committed;

	// Drag-to-select (#395). The ref is the source of truth so a press, drags,
	// and a release delivered in one batch see each other's updates.
	const [selection, setSelectionState] = useState<Selection | null>(null);
	const selectionRef = useRef<Selection | null>(null);
	const draggingRef = useRef(false);
	const setSelection = useCallback((next: Selection | null) => {
		selectionRef.current = next;
		setSelectionState(next);
	}, []);
	const [copyNotice, setCopyNotice] = useState<string | null>(null);
	useEffect(() => {
		if (copyNotice === null) return;
		const timer = setTimeout(() => setCopyNotice(null), COPY_NOTICE_MS);
		return () => clearTimeout(timer);
	}, [copyNotice]);
	const copyText = useCallback(
		(text: string, successNotice?: string) => {
			if (text.length === 0) {
				setCopyNotice("Nothing to copy");
				return;
			}
			const count = [...text].length;
			void clipboard(text, {
				writeTerminal: stdout ? (data) => stdout.write(data) : undefined,
			}).then(
				(result) =>
					setCopyNotice(
						result.osc52 || result.native
							? (successNotice ?? `Copied ${count} char${count === 1 ? "" : "s"}`)
							: "Copy failed: no clipboard available",
					),
				() => setCopyNotice("Copy failed"),
			);
		},
		[clipboard, stdout],
	);

	// In-transcript search (#397). Same ref-mirroring as the selection.
	const [search, setSearchState] = useState<SearchState | null>(null);
	const searchRef = useRef<SearchState | null>(null);
	const setSearch = useCallback((next: SearchState | null) => {
		searchRef.current = next;
		setSearchState(next);
	}, []);
	const searchQuery = search?.query ?? "";
	// Committed matches are memoized on the committed prefix alone; a frame
	// tick rescans only the live lines after it (#535).
	const committedLineCount = transcript.committed.length;
	const committedMatches = useMemo(
		() => (searchQuery ? findSearchMatches(transcript.committed, searchQuery) : []),
		[transcript.committed, searchQuery],
	);
	const searchMatches = useMemo(() => {
		if (!searchQuery || fullscreenLines.length === committedLineCount) return committedMatches;
		return committedMatches.concat(
			findSearchMatches(fullscreenLines, searchQuery, committedLineCount),
		);
	}, [committedMatches, fullscreenLines, committedLineCount, searchQuery]);
	const matchesByLine = useMemo(() => groupMatchesByLine(searchMatches), [searchMatches]);
	const activeMatch =
		search && searchMatches.length > 0
			? Math.min(Math.max(search.active, 0), searchMatches.length - 1)
			: -1;

	// Yard/aux Inspector overlay (#406): Ctrl+O, or a click on a Yard card.
	// `initialKey` preselects an entry and opens straight into its detail.
	// The overlay is a floating pane on the focus stack (#417): while it is
	// the top layer it owns keyboard and wheel input and the transcript
	// handlers below stand down.
	const [focusStack, setFocusStack] = useState<FocusStack>(BASE_FOCUS);
	const [inspectorKey, setInspectorKey] = useState<string | null>(null);
	const inspectorOpen = focusOwner(focusStack) === INSPECTOR_LAYER;
	// Clipped/offloaded tool-result inspector (#625): a click on such a card,
	// or Alt+i for the newest one. Same focus-stack contract as the Yard pane.
	const [resultInspectId, setResultInspectId] = useState<string | null>(null);
	const resultInspectorOpen = focusOwner(focusStack) === RESULT_INSPECTOR_LAYER;
	const overlayOpen = inspectorOpen || resultInspectorOpen;
	// Inline images (#400): every Ink frame ends with the escapes that bring the
	// images to that frame's rows, through the stdout proxy's frame overlay
	// (fullscreen-stdout.ts). iTerm2 images are re-drawn each time; kitty images
	// are placed by id, only when they moved. Both show only while the transcript
	// is on screen, not behind a picker or the inspector pane. ChatView remounts
	// per thread (and `/clear` starts a new thread), so the unmount reset also
	// covers thread switches and exit.
	//
	// The frame painted before a chrome change is re-measured clips or shifts the
	// transcript (#1008), a card above ChatView moves its top row (#1013), and Ink
	// writes nothing when the re-measured frame has the same text. So the rows
	// come from the boxes Ink just laid out for the frame, not from `viewportHeight`.
	const transcriptClipRef = useRef<DOMElement>(null);
	const transcriptBodyRef = useRef<DOMElement>(null);
	const imageWindowRef = useRef<{ lines: readonly TranscriptLine[]; top: number } | null>(null);
	imageWindowRef.current =
		active && !overlayOpen ? { lines: fullscreenLines, top: viewportTop } : null;
	const imageManagerRef = useRef<FullscreenImageManager | null>(null);
	useEffect(() => {
		imageManagerRef.current ??= createFullscreenImageManager();
		const manager = imageManagerRef.current;
		setFullscreenFrameOverlay(() => {
			const shown = imageWindowRef.current;
			const clip = transcriptClipRef.current;
			const body = transcriptBodyRef.current;
			const terminalRows = (stdout as { rows?: number } | undefined)?.rows;
			const box = shown && clip && body ? visibleBox(clip, terminalRows) : null;
			if (!shown || !body || !box) {
				return { escapes: manager.sync([], lookupFullscreenImage), cells: [] };
			}
			const placements = visibleImagePlacements(
				shown.lines,
				shown.top + box.top - measureElement(body).y,
				box.height,
				lookupFullscreenImage,
			);
			const originRow = box.top + 1;
			const cells: ImageCells[] = [];
			const escapes =
				manager.sync(placements, lookupFullscreenImage, originRow) +
				itermFrameOverlay(placements, lookupFullscreenImage, originRow, cells);
			return { escapes, cells };
		});
		return () => setFullscreenFrameOverlay(null);
	}, [stdout]);
	useEffect(() => {
		if (!stdout) return;
		return () => {
			const manager = imageManagerRef.current;
			if (!manager) return;
			try {
				writeSynchronized(stdout, manager.reset());
			} catch {
				// Stream already closed during shutdown.
			}
		};
	}, [stdout]);
	const openInspector = useCallback((initialKey: string | null) => {
		setInspectorKey(initialKey);
		setFocusStack((stack) => pushFocus(stack, INSPECTOR_LAYER));
	}, []);
	const closeInspector = useCallback(() => setFocusStack((stack) => popFocus(stack)), []);
	const toolResultMetaRef = useRef(toolResultMeta);
	toolResultMetaRef.current = toolResultMeta;
	const transcriptColumnsRef = useRef(transcriptColumns);
	transcriptColumnsRef.current = transcriptColumns;
	/** Open the result inspector on `messageId` when that result clipped or offloaded. */
	const openResultInspector = useCallback((messageId: string): boolean => {
		const msg = committedRef.current.find((m) => m.id === messageId);
		if (!msg) return false;
		const toolName = toolResultMetaRef.current.get(msg.id)?.toolName;
		const target =
			toolResultInspectTarget(msg, transcriptColumnsRef.current, toolName) ??
			thinkingInspectTarget(msg, transcriptColumnsRef.current);
		if (!target) return false;
		setResultInspectId(messageId);
		setFocusStack((stack) => pushFocus(stack, RESULT_INSPECTOR_LAYER));
		return true;
	}, []);
	const openNewestResultInspector = useCallback((): boolean => {
		const list = committedRef.current;
		for (let i = list.length - 1; i >= 0; i--) {
			const role = list[i].role;
			const candidate = role === "tool_result" || role === "assistant" || role === "tool_call";
			if (candidate && openResultInspector(list[i].id)) return true;
		}
		return false;
	}, [openResultInspector]);
	const closeResultInspector = useCallback(() => setFocusStack((stack) => popFocus(stack)), []);
	// Offloads are read only when the pane opens: host tmpdir first (boundless
	// shell offloads), then the daemon's file store (server VFS offloads).
	const loadOffload = useCallback(
		(path: string) =>
			loadOffloadedResult(path, {
				readLocal: readLocalOffload,
				readDaemon:
					typeof client?.getFile === "function"
						? async (p) => {
								const file = await client.getFile(p);
								if (file.content == null) throw new Error("offload is binary or empty");
								return file.content;
							}
						: undefined,
			}),
		[client],
	);
	// Running durations in the overlay advance on this clock while it's open.
	const [inspectorTick, setInspectorTick] = useState(0);
	useEffect(() => {
		if (!inspectorOpen) return;
		const timer = setInterval(() => setInspectorTick((n) => n + 1), 1_000);
		return () => clearInterval(timer);
	}, [inspectorOpen]);
	// Persisted runs (#415): a freshly attached thread saw none of its Yard /
	// aux lifecycle events, so the inspector rebuilds them from the persisted
	// tool_call + tool_result rows and merges in the session's live state.
	const persistedRuns = useMemo(
		() =>
			inspectorOpen
				? {
						yards: reconstructPersistedYards(messages),
						auxRuns: reconstructPersistedAuxRuns(messages),
						programs: yardProgramsByToolCall(messages),
					}
				: null,
		[inspectorOpen, messages],
	);
	// Child threads (#418): Yard runs persisted before their results carried
	// `metadata.aux_threads` link to their aux threads only through the
	// thread's children. Fetched each time the inspector opens; an older
	// server (404) or a client without the method leaves the list empty.
	const [childThreads, setChildThreads] = useState<readonly ChildThreadSummary[]>([]);
	useEffect(() => {
		setChildThreads([]);
		// A draft session (#541, empty id) has no child threads yet.
		if (!inspectorOpen || !threadId || !client || typeof client.listChildThreads !== "function")
			return;
		let cancelled = false;
		client.listChildThreads(threadId).then(
			(children) => {
				if (!cancelled && Array.isArray(children)) setChildThreads(children);
			},
			() => {},
		);
		return () => {
			cancelled = true;
		};
	}, [inspectorOpen, client, threadId]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: inspectorTick refreshes live durations
	const inspectorEntries = useMemo(() => {
		if (!persistedRuns) return [];
		const linked = attachHistoricalChildThreads(
			mergeInspectableYards(yardExecutions, persistedRuns.yards),
			mergeAuxRuns(auxRuns, persistedRuns.auxRuns),
			childThreads,
		);
		return buildYardInspectorEntries(
			linked.yards,
			linked.auxRuns,
			Date.now(),
			persistedRuns.programs,
		);
	}, [persistedRuns, yardExecutions, auxRuns, childThreads, inspectorTick]);

	// The one place mouse rows are converted; everything below, and both
	// inspector panes, works in transcript rows (#1020).
	const mapMouse = useCallback(
		(events: readonly SgrMouseEvent[]) =>
			toTranscriptRows(
				events,
				transcriptClipRef.current,
				transcriptBodyRef.current,
				(stdout as { rows?: number } | undefined)?.rows,
			),
		[stdout],
	);
	// Plain-click targets (#398): the press cell and whether a drag left it.
	const pressRef = useRef<MappedMouseEvent | null>(null);
	const pressMovedRef = useRef(false);
	/** Handle a plain left-click at column x of transcript row y. True when consumed. */
	const handleClick = useCallback(
		(x: number, y: number, lines: readonly TranscriptLine[], height: number): boolean => {
			const win = viewportWindow(viewportRef.current, lines, height);
			if (isFollowRowClick(y, height, win.pinned)) {
				setViewport(PINNED_VIEWPORT);
				return true;
			}
			if (y < 1 || y > win.visible.length) return false;
			const clicked = win.visible[y - 1];
			const url = linkAtColumn(clicked.text, x - 1);
			if (!url) {
				// A click on a Yard card opens the inspector on that run (#406).
				if (clicked.itemKey.startsWith("yard:")) {
					openInspector(clicked.itemKey);
					return true;
				}
				// A click on a clipped or offloaded tool result opens it in the
				// result inspector pane (#625).
				if (openResultInspector(clicked.itemKey)) return true;
				return false;
			}
			const shown = url.length > 60 ? `${url.slice(0, 59)}…` : url;
			copyText(url, `Copied link ${shown}`);
			return true;
		},
		[copyText, openInspector, openResultInspector],
	);
	const handleMouseEvents = useCallback(
		(reports: readonly SgrMouseEvent[]) => {
			const events = mapMouse(reports);
			const lines = fullscreenLinesRef.current;
			const height = viewportHeightRef.current;
			const delta = wheelScrollDelta(events);
			if (delta !== 0) setViewport((v) => scrollViewport(v, lines, height, delta));
			for (const event of events) {
				if (event.kind === "wheel" || event.button !== 0) continue;
				if (event.kind === "button" && !event.release) {
					pressRef.current = event;
					pressMovedRef.current = false;
				} else {
					const press = pressRef.current;
					const sameLayout = press?.layout === event.layout;
					// Once a card moved the rows, only the terminal cell tells whether
					// the pointer moved (#1024).
					if (
						press &&
						(press.x !== event.x ||
							press.screenY !== event.screenY ||
							(sameLayout && press.y !== event.y))
					) {
						pressMovedRef.current = true;
					}
					const movedRows = press !== null && !sameLayout && !pressMovedRef.current;
					if (event.kind === "drag") {
						// Still on the pressed cell, or over rows nobody can name.
						if (movedRows || Number.isNaN(event.y)) continue;
					} else {
						pressRef.current = null;
						if (
							movedRows ||
							(isPlainClick(press, event, pressMovedRef.current) &&
								handleClick(event.x, event.y, lines, height))
						) {
							draggingRef.current = false;
							setSelection(null);
							continue;
						}
					}
				}
				if (Number.isNaN(event.y)) {
					// The row is unknown: a press starts nothing, and a release copies
					// what the drag had highlighted. Both drop the highlight (#1024).
					const held = draggingRef.current ? selectionRef.current : null;
					draggingRef.current = false;
					setSelection(null);
					if (event.kind === "button" && event.release && held && !isSelectionEmpty(held)) {
						copyText(extractSelectionText(lines, held, rawTextByItemRef.current));
					}
					continue;
				}
				const query = {
					top: resolveViewportTop(viewportRef.current, lines, height),
					height,
					totalLines: lines.length,
					x: event.x,
					y: event.y,
				};
				if (event.kind === "button" && !event.release) {
					const point = viewportCellToPoint(query);
					draggingRef.current = point !== null;
					setSelection(point ? { anchor: point, focus: point } : null);
					continue;
				}
				const current = selectionRef.current;
				if (!draggingRef.current || !current) continue;
				const point = viewportCellToPoint({ ...query, clamp: true });
				const next = point ? { anchor: current.anchor, focus: point } : current;
				setSelection(next);
				if (event.kind === "drag") {
					// Dragging into the chrome below extends the selection downward.
					if (event.y > height) setViewport((v) => scrollViewport(v, lines, height, 1));
					continue;
				}
				// Release: copy what the drag covered; a plain click clears.
				draggingRef.current = false;
				if (isSelectionEmpty(next)) {
					setSelection(null);
					continue;
				}
				copyText(extractSelectionText(lines, next, rawTextByItemRef.current));
			}
		},
		[copyText, handleClick, mapMouse, setSelection],
	);

	// Search-bar keys while search is open. Returns true when consumed; scroll
	// chords fall through so the reader can still page around the matches.
	const handleSearchKey = useCallback(
		(input: string, key: Key, lines: readonly TranscriptLine[], height: number): boolean => {
			const current = searchRef.current;
			if (!current) return false;
			if (key.escape) {
				setSearch(null);
				return true;
			}
			const plainArrow = (key.upArrow || key.downArrow) && !key.shift && !key.ctrl;
			if (key.return || plainArrow) {
				const matches = findSearchMatches(lines, current.query);
				const direction = key.return ? (key.shift ? -1 : 1) : key.upArrow ? -1 : 1;
				const active = cycleMatch(current.active, matches.length, direction);
				setSearch({ query: current.query, active });
				if (active >= 0) setViewport(viewportForMatch(lines, height, matches[active]));
				return true;
			}
			let query = current.query;
			if (key.backspace || key.delete) {
				query = [...query].slice(0, -1).join("");
			} else if (key.ctrl || key.meta || key.tab || input.length === 0 || input.startsWith("[<")) {
				return false;
			} else {
				query += input.replace(/[\r\n\t]/g, " ");
			}
			const matches = findSearchMatches(lines, query);
			const top = resolveViewportTop(viewportRef.current, lines, height);
			const active = firstMatchAtOrAfter(matches, top);
			setSearch({ query, active });
			if (active >= 0) setViewport(viewportForMatch(lines, height, matches[active]));
			return true;
		},
		[setSearch],
	);

	// Mouse (primary scroll + drag-to-select): reports arrive from the
	// fullscreen stdin proxy, never through useInput (Ink drops key-less CSI).
	useLayoutEffect(() => {
		if (active && !overlayOpen) return onFullscreenMouse(handleMouseEvents);
		// The view that took over gets the release, so the gesture ends here (#1027).
		// A half-made drag drops its highlight; a finished one keeps it.
		pressRef.current = null;
		if (!draggingRef.current) return;
		draggingRef.current = false;
		setSelection(null);
	}, [active, overlayOpen, handleMouseEvents, setSelection]);
	useInput(
		(input, key) => {
			const lines = fullscreenLinesRef.current;
			const height = viewportHeightRef.current;
			const mouse = parseSgrMouse(input);
			if (mouse) {
				handleMouseEvents(mouse);
				return;
			}
			if (handleSearchKey(input, key, lines, height)) return;
			if (isSearchKey(input, key)) {
				setSearch(searchRef.current ?? { query: "", active: -1 });
				return;
			}
			if (isResultInspectKey(input, key)) {
				setSearch(null);
				openNewestResultInspector();
				return;
			}
			if (isInspectorKey(input, key)) {
				setSearch(null);
				openInspector(null);
				return;
			}
			if (isYankKey(input, key)) {
				copyText(lastAssistantText(committedRef.current));
				return;
			}
			// Esc also drops a lingering selection highlight (TextInput still
			// receives it and clears the draft as usual).
			if (key.escape && selectionRef.current) setSelection(null);
			const action = classifyScrollKey(input, key);
			if (action) setViewport((v) => applyScrollAction(v, action, lines, height));
		},
		{ isActive: active && !overlayOpen && !inputCaptured },
	);
	// Account for the rounded input frame: 2 cols of border + 2 cols of
	// paddingX={1} + 2 cols of "❯ " prompt = 6 cols of chrome around the
	// input. Off-by-one here makes the explicit \n breaks emitted by
	// TextInput overflow the inner Box by 1 col, which the terminal then
	// soft-wraps — visible as stuttering 1-char overflow rows.
	const inputColumns = Math.max(10, termColumns - 6);
	// Frame color tracks connection health so the most-looked-at part of the
	// UI surfaces session state without the user having to scan the status bar.
	const frameColor =
		connectionState === "connected"
			? tokens.frameConnected
			: connectionState === "disconnected"
				? tokens.frameDisconnected
				: tokens.frameConnecting;

	// A dismissable banner captures 'x' to close (see Banner). While one is
	// mounted it must steal focus from the chat input — ink broadcasts every
	// keypress to all active handlers, so without this the dismiss 'x' lands in
	// the banner AND as a literal character in the input. Both the connection/
	// info/error banner and the slash-command error banner are dismissable. An
	// App-level prompt (MCP elicitation) captures input the same way.
	const overlayCapturingInput =
		inputCaptured || (bannerMessage != null && bannerType != null) || commandError != null;

	/**
	 * `/sandbox` dispatch (operator-only; reachable only from this TUI input).
	 *
	 * - no args → report the thread's effective mode and writable roots.
	 * - `off` → run this thread's commands unsandboxed.
	 * - `on` → clear any override, back to the configured default.
	 * - `allow <path>` → add an extra writable path for this thread (repeatable).
	 *
	 * Each mutation mirrors the store into `sandboxOverride` (HUD repaint) and
	 * appends a one-line transcript notice. Never touches a tool, tool param, or
	 * ACP method: the store's mutators live only here.
	 */
	const pushSandboxNotice = useCallback((line: string) => {
		setSandboxNotice(line);
	}, []);

	const handleSandboxCommand = useCallback(
		(rawArgs: string) => {
			const base = sandbox;
			const passthrough = base.enabled && sandboxAvailable === false;
			const [sub, ...rest] = rawArgs.length > 0 ? rawArgs.split(/\s+/) : [""];
			const pathArg = rest.join(" ").trim();

			// No args: status readout of the thread's effective config.
			if (sub === "") {
				const current = sandboxOverrides.get(threadId);
				const effective = applySandboxOverride(base, current);
				pushSandboxNotice(describeSandboxStatus(effective, current, base, cwd, sandboxAvailable));
				return;
			}

			if (sub === "off") {
				sandboxOverrides.set(threadId, { mode: "off" });
				setSandboxOverride({ mode: "off" });
				pushSandboxNotice(
					"/sandbox: OFF for this thread — commands now run UNSANDBOXED (no write confinement, .git protection removed). Takes effect on the next command.",
				);
				return;
			}

			if (sub === "on") {
				sandboxOverrides.clear(threadId);
				setSandboxOverride(undefined);
				pushSandboxNotice(
					"/sandbox: back to the configured default for this thread (override cleared).",
				);
				return;
			}

			if (sub === "allow") {
				if (pathArg.length === 0) {
					setCommandError("/sandbox allow needs a path: /sandbox allow <path>");
					return;
				}
				const result = sandboxOverrides.addWritablePath(threadId, pathArg, cwd);
				if (!result.ok) {
					setCommandError(`/sandbox allow: ${result.error}`);
					return;
				}
				setSandboxOverride(sandboxOverrides.get(threadId));
				if (passthrough) {
					pushSandboxNotice(
						`/sandbox: recorded writable path ${result.value}, but the sandbox is UNAVAILABLE on this host (passthrough) — it has no effect until the sandbox can contain here.`,
					);
				} else if (!base.enabled) {
					pushSandboxNotice(
						`/sandbox: recorded writable path ${result.value}, but the sandbox is DISABLED in config — it has no effect until the sandbox is enabled.`,
					);
				} else {
					pushSandboxNotice(
						`/sandbox: loosened — ${result.value} is now writable on this thread. Takes effect on the next command.`,
					);
				}
				return;
			}

			setCommandError(
				`/sandbox: unknown argument "${sub}". Use: (no args) | off | on | allow <path>`,
			);
		},
		[sandbox, sandboxAvailable, sandboxOverrides, threadId, cwd, pushSandboxNotice],
	);

	/**
	 * Parse and handle slash commands.
	 */
	const handleSubmit = (input: string) => {
		if (stagedImages.length === 0 && input.trim().length === 0) return;

		setCommandError(null);
		setShowHelp(false);
		setSandboxNotice(null);
		// Sending re-follows the bottom so the reply streams into view.
		setViewport(PINNED_VIEWPORT);
		setSelection(null);

		if (input.startsWith("/")) {
			const parts = input.slice(1).split(" ");
			const command = parts[0];
			const args = parts.slice(1).join(" ");

			if (command === "help") {
				setShowHelp(true);
				return;
			}

			if (command === "model") {
				if (args) {
					onModelChange(args);
				} else {
					onModelPicker();
				}
				return;
			}

			if (command === "effort") {
				if (onEffort) onEffort(args.trim());
				else setCommandError("/effort is not available in this session.");
				return;
			}

			if (command === "attach") {
				onAttachThread();
				return;
			}

			if (command === "mcp") {
				onMcpView();
				return;
			}

			if (command === "inspect") {
				onInspect();
				return;
			}

			if (command === "clear") {
				onClear();
				return;
			}

			if (command === "sandbox") {
				handleSandboxCommand(args.trim());
				return;
			}

			const suggestion = suggestSlashCommand(command);
			setCommandError(
				suggestion
					? `Unknown command: /${command}. Did you mean ${suggestion}?`
					: `Unknown command: /${command}. Type /help for commands.`,
			);
			return;
		}

		// The status is a fast path only; App reports whether the socket
		// actually accepted the message, including after thread creation.
		if (connectionState !== "connected") {
			setCommandError("Not connected. Draft kept; press Enter again once reconnected.");
			return false;
		}

		const submittedImages = stagedImages;
		const message =
			submittedImages.length > 0
				? [
						...(input.trim().length > 0 ? [{ type: "text" as const, text: input }] : []),
						...submittedImages.map((image) => image.block),
					]
				: input;
		const finish = (accepted: boolean | undefined): boolean => {
			if (accepted === false) return false;
			// Drop only the submitted attachments. Pastes made while this send
			// was in flight belong to the next draft.
			if (submittedImages.length > 0) {
				setStagedImages((images) => images.filter((image) => !submittedImages.includes(image)));
			}
			return true;
		};
		const result = onSendMessage(message);
		return result instanceof Promise ? result.then(finish) : finish(result);
	};

	/**
	 * Ctrl+V: read an image off the OS clipboard and stage it. Everything the
	 * committed render needs is prepared HERE, while the bytes are in hand —
	 * the previews park in the session cache under the content hash stamped
	 * into the block's description (which survives the server's base64→file_ref
	 * rewrite), so rendering never waits on a fetch.
	 */
	const handlePasteImage = useCallback(() => {
		void (async () => {
			const img = await readClipboardImage();
			if (!img) {
				setCommandError("No image on the clipboard");
				return;
			}
			// Preview + graphics payload park under the content hash (shared with
			// shown media, #458): the viewport prefers the graphics payload on a
			// kitty/iTerm2 terminal and falls back to half-block art elsewhere.
			const cached = cacheImagePreview(img.bytes, {
				columns: termColumns,
				protocol: detectGraphicsProtocol(),
			});
			const { hash, width, height } = cached;
			const decoded = cached.decoded;
			const preview = getImagePreview(hash) ?? [];
			const base64 = Buffer.from(img.bytes).toString("base64");
			const block: ContentBlock = {
				type: "image",
				source: {
					type: "base64",
					media_type: "image/png",
					data: base64,
				},
				description: stampImageDescription(width, height, hash),
			};
			setStagedImages((images) => [
				...images,
				{
					block,
					label: decoded ? `image ${width}×${height}` : "image (unrecognized PNG variant)",
					preview,
				},
			]);
		})();
	}, [termColumns]);

	// Chrome under the viewport: banners, help, notices, staged images,
	// input, status.
	const dynamicArea = (
		<>
			{/* Banners */}
			{bannerMessage && bannerType && (
				<Box marginBottom={1}>
					<Banner type={bannerType} message={bannerMessage} onDismiss={onBannerDismiss} />
				</Box>
			)}
			{showHelp && (
				<Box flexDirection="column" marginBottom={1}>
					<Text bold>Available commands:</Text>
					{CHAT_HELP_ROWS.map(([cmd, desc]) => (
						<Box key={cmd}>
							<Box width={CHAT_HELP_COLUMN_WIDTH} flexShrink={0}>
								<Text color={tokens.commandHighlight}>{cmd}</Text>
							</Box>
							<Text>{desc}</Text>
						</Box>
					))}
				</Box>
			)}
			{commandError && (
				<Box marginBottom={1}>
					<Banner type="error" message={commandError} onDismiss={() => setCommandError(null)} />
				</Box>
			)}

			{/* Transient `/sandbox` confirmation (chrome, not the messages
				    table). Clears on the next submit, a thread switch, or after
				    SANDBOX_NOTICE_MS. */}
			{sandboxNotice && (
				<Box marginBottom={1}>
					<Text color={tokens.systemStripe}>{sandboxNotice}</Text>
				</Box>
			)}

			{/* Ctrl-C hint */}
			{ctrlCHint && (
				<Box>
					<Text dimColor>{ctrlCHint}</Text>
				</Box>
			)}

			{/* Staged image chip (Ctrl+V): the half-block preview plus a
				    caption line. Every preview line is one real text row (pure
				    SGR half-block art), so the chrome height stays fully counted
				    by Ink and the viewport above it never shifts. */}
			{stagedImages.length > 0 && (
				<Box flexDirection="column" marginBottom={0}>
					{stagedImages.map((image, imageIndex) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: staged images can share a label; the index disambiguates an append-only list
						<Box key={`${image.label}-${imageIndex}`} flexDirection="column">
							{image.preview.map((line, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: preview lines are immutable once staged
								<Text key={i}>{line}</Text>
							))}
							<Text dimColor>⧉ {image.label} staged</Text>
						</Box>
					))}
					<Text dimColor>
						{stagedImages.length} image{stagedImages.length === 1 ? "" : "s"} staged · Enter sends ·
						Esc removes
					</Text>
				</Box>
			)}

			{/* Input area — frame color tracks connection health */}
			<Box borderStyle="round" borderColor={frameColor} paddingX={1} flexDirection="row">
				<Text color={frameColor}>{"❯ "}</Text>
				<Box flexGrow={1} flexShrink={1}>
					<TextInput
						placeholder="Enter message or /help"
						onSubmit={handleSubmit}
						columns={inputColumns}
						hasFocus={!overlayCapturingInput && search === null && !overlayOpen}
						history={inputHistory}
						completions={CHAT_SLASH_COMPLETIONS}
						onPasteImage={handlePasteImage}
						onEscapeEmpty={() => setStagedImages([])}
						shouldIgnoreInput={fullscreenIgnoreInput}
					/>
				</Box>
			</Box>

			{/* Status bar and action hints */}
			<StatusBar
				threadId={threadId}
				model={model}
				connectionState={connectionState}
				mcpServerCount={mcpServerCount}
				cwd={cwd}
				hud={hud}
				sandboxOverride={describeSandboxOverride(sandboxOverride)}
				{...statusExtras}
			/>
			<ActionBar
				actions={[
					{ keys: "/help", label: "more" },
					{ keys: "/model", label: "model" },
					{ keys: "/attach", label: "thread" },
					{ keys: "Ctrl-F", label: "find" },
					{ keys: "Ctrl-O", label: "inspect" },
					{ keys: "Esc", label: "clear input" },
					{ keys: "Ctrl-C", label: "exit" },
				]}
			/>
		</>
	);

	// Picker/MCP/inspector views render below ChatView in App; yield the
	// whole screen to them. The viewport state stays mounted for the return,
	// and so do the two transcript boxes, empty: Ink writes the returning frame
	// before React attaches new refs, so the iTerm2 overlay could not measure
	// freshly mounted boxes and would leave the images blank (#1008).
	if (!active) {
		return (
			<Box>
				<Box ref={transcriptClipRef}>
					<Box ref={transcriptBodyRef} />
				</Box>
			</Box>
		);
	}
	const renderResultInspector = (): React.ReactElement | null => {
		const msg = resultInspectId ? committed.find((m) => m.id === resultInspectId) : undefined;
		if (!msg) return null;
		const meta = toolResultMeta.get(msg.id);
		const target =
			toolResultInspectTarget(msg, transcriptColumns, meta?.toolName) ??
			thinkingInspectTarget(msg, transcriptColumns);
		if (!target) return null;
		return (
			<ToolResultInspectorOverlay
				key={msg.id}
				message={msg}
				target={target}
				toolName={meta?.toolName}
				toolInput={meta?.input}
				filePath={meta?.filePath}
				width={termColumns}
				height={viewportHeight}
				onClose={closeResultInspector}
				mapMouse={mapMouse}
				loadOffload={loadOffload}
				cwd={cwd}
				localHostName={localHostName}
			/>
		);
	};
	const win = viewportWindow(viewport, fullscreenLines, viewportHeight);
	const scrollbar = renderScrollbar(fullscreenLines.length, viewportHeight, win.top);
	const paint = (line: TranscriptLine, index: number): string => {
		const selected = selection ? selectionRangeOnLine(selection, index) : null;
		if (selected) return applyHighlights(line.text, [{ ...selected, style: "selection" }]);
		const lineMatches = matchesByLine.get(index);
		if (lineMatches) {
			return applyHighlights(line.text, searchHighlightRanges(lineMatches, activeMatch));
		}
		return line.text;
	};
	return (
		<Box flexDirection="column" height={frameRows} overflow="hidden">
			{/* The outer box gives up rows when the chrome grows (/help, a banner),
			    so the frame painted before the chrome is re-measured clips the
			    transcript, not the help list or the input box (#1008). The inner
			    box keeps its height, so rows clip instead of squashing; a full,
			    pinned transcript clips at the top so its newest lines stay. An open
			    pane clips at the bottom, keeping its title. */}
			<Box
				ref={transcriptClipRef}
				flexDirection="column"
				flexShrink={1}
				minHeight={1}
				overflow="hidden"
				justifyContent={
					!overlayOpen && win.pinned && fullscreenLineCount >= viewportHeight
						? "flex-end"
						: "flex-start"
				}
			>
				<Box
					ref={transcriptBodyRef}
					flexDirection="column"
					height={viewportHeight}
					flexShrink={0}
					overflow="hidden"
				>
					{inspectorOpen ? (
						// The transcript stays on screen behind the floating pane,
						// dimmed around its border (#417).
						<YardInspectorOverlay
							key={inspectorKey ?? "inspector"}
							entries={inspectorEntries}
							client={client}
							width={termColumns}
							height={viewportHeight}
							initialKey={inspectorKey}
							onClose={closeInspector}
							mapMouse={mapMouse}
							baseLines={win.visible.map((line) => line.text)}
							cwd={cwd}
							localHostName={localHostName}
							userDisplayName={userDisplayName ?? undefined}
						/>
					) : null}
					{resultInspectorOpen ? renderResultInspector() : null}
					{!overlayOpen && (
						<ViewportRows
							lines={win.visible}
							top={win.top}
							paint={paint}
							scrollbar={scrollbar}
							columns={transcriptColumns}
						/>
					)}
				</Box>
			</Box>
			<Box ref={chromeRef} flexDirection="column" flexShrink={0}>
				{!win.pinned && (
					<Text dimColor>
						↓ {win.linesBelow} more line{win.linesBelow === 1 ? "" : "s"} · Ctrl+G or End to follow
					</Text>
				)}
				{search && (
					<Box>
						<Text color={tokens.commandHighlight}>Find: </Text>
						<Text>{search.query}</Text>
						<Text inverse> </Text>
						<Text dimColor>
							{"  "}
							{formatMatchCount(activeMatch, searchMatches.length)} · Enter next · Shift+Enter prev
							· Esc close
						</Text>
					</Box>
				)}
				{/* Fixed one-row activity slot: a copy confirmation, else the
					    processing spinner, else blank. Always one row, so the
					    viewport height never changes as a turn starts or ends. */}
				<Box height={1}>
					{copyNotice ? (
						<Text color={tokens.systemStripe}>{copyNotice}</Text>
					) : isProcessing || liveYard ? (
						<Spinner
							label={liveYard ? yardSpinnerLabel(liveYard) : "Thinking"}
							startTime={liveYard?.startedAt ? Date.parse(liveYard.startedAt) : undefined}
						/>
					) : (
						<Text> </Text>
					)}
				</Box>
				{dynamicArea}
			</Box>
		</Box>
	);
}
