import type { BoundClient, ChildThreadSummary, ConnectionState } from "@bound/client";
import type { ContentBlock } from "@bound/llm";
import { type Message, YARD_CLIENT_CALL_ID_PREFIX } from "@bound/shared";
import type { StreamingToolInput } from "@bound/shared/streaming-tool-input";
import {
	Box,
	type DOMElement,
	type Key,
	Static,
	Text,
	useBoxMetrics,
	useInput,
	useStdout,
} from "ink";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
	computeYardRegionBudget,
	MessageBlock,
	partitionLiveYards,
	SessionHeader,
	Spinner,
	StatusBar,
	StreamingToolInputCard,
	TextInput,
	ToolCallCard,
	YardExecutionCard,
	YardInspectorOverlay,
} from "../components";
import { StreamingOutputBlock } from "../components/StreamingOutputBlock";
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
	type CellPoint,
	classifyScrollKey,
	isFollowRowClick,
	isFullscreenReservedInput,
	isInspectorKey,
	isPlainClick,
	isSearchKey,
	isYankKey,
	linkAtColumn,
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
	lookupFullscreenImage,
	prepareViewportLines,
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
import { buildFullscreenTranscriptItems } from "../util/fullscreen-transcript";
import { renderHalfBlocks } from "../util/half-blocks";
import {
	hashImageBytes,
	stampImageDescription,
	storeImageGraphics,
	storeImagePreview,
} from "../util/image-preview";
import { extractFullText } from "../util/message-text";
import { decodePng } from "../util/png";
import { createResizeRedrawHandler } from "../util/resizeRedraw";
import {
	detectGraphicsProtocol,
	encodeItermImage,
	encodeKittyImage,
	fitCellBox,
	graphicsCursorMode,
} from "../util/terminal-graphics";
import {
	buildToolResultMetaMap,
	buildTranscriptMargins,
	buildTurnActivityMap,
	summarizeToolArgs,
} from "../util/transcript";
import {
	buildTranscriptLines,
	createTranscriptLineCache,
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
 * Discriminated-union item for the session-log Static.
 *
 * Ink's <Static> officially supports only one instance per render tree, so we
 * can't render the splash header in a separate Static above the message log.
 * Instead, we prepend a stable splash sentinel to the messages array; the
 * children renderer discriminates on `kind` and dispatches to the right
 * component. Static tracks its high-water mark internally and only renders
 * items at indices >= that mark, so the sentinel commits exactly once at
 * session start and the messages append in order behind it.
 */
type SplashItem = { kind: "splash" };
type MessageItem = { kind: "message"; msg: Message };
type YardItem = { kind: "yard"; msgId: string; snapshot: YardTreeSnapshot };
type StaticItem = SplashItem | MessageItem | YardItem;

/**
 * Module-scoped sentinel so its identity is stable across renders. The Static
 * high-water-mark contract doesn't actually require this (items < mark aren't
 * re-rendered regardless of identity), but a stable reference is the cheapest
 * way to make the invariant obvious to anyone reading the file.
 */
const SPLASH_ITEM: SplashItem = { kind: "splash" };

/**
 * Split the message list into the committed history (everything Ink's <Static>
 * may safely render once and forget) and the single optimistic "sending…"
 * placeholder, if present.
 *
 * #134: the placeholder MUST NOT enter the <Static> stream. <Static> commits
 * each index exactly once and never repaints it, so the in-place reconciliation
 * in useMessages (placeholder → real message at the same array slot) updates the
 * data model but leaves the grey line frozen in the terminal's scrollback. By
 * keeping the placeholder out of `committed` and rendering it in the redrawn
 * dynamic area instead, the reconciliation removes it cleanly and the real user
 * message lands at a fresh Static index that renders correctly. Only one send is
 * ever in flight in boundless, so there is at most one placeholder.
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
	 * Short git SHA of the running build, surfaced in the session-log splash
	 * header. Plumbed from boundless.tsx → App → here so the header renders
	 * once at the top of <Static> and scrolls into the terminal's native
	 * scrollback alongside the rest of the session log.
	 */
	commitHash: string;
	messages: Message[];
	inFlightTools: Map<
		string,
		{
			toolName: string;
			startTime: number;
			stdout?: string;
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
	onSendMessage: (message: string | ContentBlock[]) => void;
	/**
	 * When false, the dynamic interactive area (input, status bar, action bar,
	 * banners) is suppressed while `<Static>` remains mounted. This preserves
	 * the Static high-water mark across view transitions (e.g. opening the
	 * model/thread picker) so the splash header does not re-render on return.
	 * Defaults to true.
	 */
	active?: boolean;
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
	 * Opt-in fullscreen mode (`boundless --fullscreen`, #322). Replaces
	 * `<Static>` scrollback with an app-owned viewport scrolled by mouse wheel
	 * and keybinds, and renders live Yard cards inline at their run-start
	 * position (#314). Defaults to false: the normal transcript is untouched.
	 */
	fullscreen?: boolean;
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
/**
 * Rows the default layout keeps free below the live streaming output (#409):
 * input box, status bar, action bar, spinner, and margins.
 */
const STREAMING_OUTPUT_CHROME_ROWS = 12;

/** Focus-stack id of the Yard/aux inspector pane (#417). */
const INSPECTOR_LAYER = "inspector";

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
 * ChatView: Main conversation view with message history, text input, and status bar.
 *
 * Uses Ink's <Static> component to render messages into the terminal's native
 * scrollback buffer. Messages are written once and never redrawn, so native
 * terminal scroll and text selection work naturally. The dynamic area below
 * (input, status, tool cards) is redrawn by Ink as needed.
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
	sandbox = DISABLED_SANDBOX,
	sandboxOverrides: providedSandboxOverrides,
	sandboxAvailable = null,
	fullscreen = false,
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
	// Repaint nonce: bumped on a width change to force <Static> to remount and
	// re-emit every committed item at the new width. See resizeRedraw.ts for the
	// full rationale (log-update erases the stale frame by logical line count, so
	// a narrower terminal strands the top of the old input box as junk).
	const [redrawNonce, setRedrawNonce] = useState(0);
	useEffect(() => {
		// Fullscreen owns its own viewport: no scrollback to wipe, no <Static> to
		// remount. The viewport re-wraps from React state on resize instead.
		if (!stdout || fullscreen) return;
		const handler = createResizeRedrawHandler({
			initialColumns: (stdout as { columns?: number }).columns ?? 80,
			write: (data) => stdout.write(data),
			redraw: () => setRedrawNonce((n) => n + 1),
		});
		const onResize = () => handler.onResize((stdout as { columns?: number }).columns ?? 80);
		stdout.on("resize", onResize);
		return () => {
			stdout.off("resize", onResize);
			handler.dispose();
		};
	}, [stdout, fullscreen]);
	// Per-tool_result metadata (file_path for syntax highlighting +
	// isLastInGroup for parallel-call group margin collapsing). Memoized
	// over the messages array so we walk it only when new messages arrive,
	// keeping per-frame cost flat as scrollback grows.
	const toolResultMeta = useMemo(() => buildToolResultMetaMap(messages), [messages]);

	// Per-assistant-message activity summaries (`14 tools · 1m 40s`), rendered
	// dim after the `agent` header. Same memoization rationale as the meta map.
	const turnActivity = useMemo(() => buildTurnActivityMap(messages), [messages]);

	// Split off the optimistic "sending…" placeholder: it renders in the
	// dynamic area below, NOT in <Static>. See partitionPendingMessage / #134.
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

	// Static items: discriminated union of [splash header sentinel, ...committed].
	// Ink's <Static> tracks rendered indices internally and only renders items at
	// indices >= its high-water mark on each update. Putting the splash sentinel
	// at index 0 lets it commit once at session start and scroll into the
	// terminal's native scrollback alongside the message log, exactly matching
	// the desired behavior. Committed messages always append at the tail, so the
	// appended-only invariant holds. The pending placeholder is deliberately
	// excluded — Static can never repaint an in-place reconciliation (#134).
	const staticItems = useMemo<StaticItem[]>(() => {
		const completedByCall = new Map(
			yardExecutions.completed
				.filter((tree): tree is YardTreeSnapshot & { toolCallId: string } =>
					Boolean(tree.toolCallId),
				)
				.map((tree) => [tree.toolCallId, tree]),
		);
		return [
			SPLASH_ITEM,
			...committed.map((msg): StaticItem => {
				const snapshot =
					msg.role === "tool_result" && msg.tool_name
						? completedByCall.get(msg.tool_name)
						: undefined;
				return snapshot ? { kind: "yard", msgId: msg.id, snapshot } : { kind: "message", msg };
			}),
		];
	}, [committed, yardExecutions.completed]);

	// Fullscreen renders in-flight tool cards and streaming tool inputs inside
	// the viewport (#396) through renderToString, which snapshots their elapsed
	// counters and spinner frames. An 80ms tick (matching Spinner's
	// FRAME_INTERVAL_MS) keeps their braille spinners animating at the same
	// cadence as the bottom activity spinner, and a ref tracks each streaming
	// input's start time so its elapsed counter advances across snapshots.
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
	const [liveTick, setLiveTick] = useState(0);
	const hasLiveTools =
		fullscreen && (visibleInFlight.length > 0 || visibleStreamingInputs.length > 0);
	useEffect(() => {
		if (!hasLiveTools) return;
		const timer = setInterval(() => setLiveTick((n) => n + 1), 80);
		return () => clearInterval(timer);
	}, [hasLiveTools]);

	// ── Fullscreen (#322) ────────────────────────────────────────────────
	// Ordered transcript with live AND completed Yard cards interleaved at
	// their run-start position (#314), flattened to wrapped lines for the
	// app-owned viewport. Empty (and free) in the default mode.
	// The 1-column scrollbar (#398) narrows the transcript by one column while
	// it shows. It shows once the transcript (rendered at the current width)
	// outgrows the viewport; the flip is stable because narrowing only adds lines.
	const [scrollbarShown, setScrollbarShown] = useState(false);
	const transcriptColumns = Math.max(1, termColumns - (fullscreen && scrollbarShown ? 1 : 0));
	const fullscreenSources = useMemo<TranscriptLineSource[]>(() => {
		if (!fullscreen) return [];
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
					/>
				),
			};
		});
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
			const inputStartTime = streamingStartTimesRef.current.get(input.id);
			sources.push({
				key: `live:input:${input.id}`,
				cacheRef: input,
				signature: `${input.name}\u0000${input.partialArgs.length}\u0000${input.done}\u0000${liveTick}`,
				marginTop: 0,
				marginBottom: 1,
				render: () => (
					<StreamingToolInputCard
						input={input}
						terminalColumns={transcriptColumns}
						startTime={inputStartTime}
						spinnerFrame={liveTick}
					/>
				),
			});
		}
		const stdoutBudget = computeStdoutRowBudget(termRows, visibleInFlight.length);
		for (const [callId, tool] of visibleInFlight) {
			sources.push({
				key: `live:tool:${callId}`,
				cacheRef: tool,
				signature: `${tool.stdout?.length ?? 0}\u0000${liveTick}\u0000${stdoutBudget}`,
				marginTop: 0,
				marginBottom: 1,
				render: () => (
					<ToolCallCard
						toolName={tool.toolName}
						startTime={tool.startTime}
						stdout={tool.stdout}
						argsSummary={tool.args ? summarizeToolArgs(tool.toolName, tool.args) : undefined}
						terminalColumns={transcriptColumns}
						maxStdoutRows={stdoutBudget}
						spinnerFrame={liveTick}
					/>
				),
			});
		}
		return sources;
	}, [
		fullscreen,
		committed,
		pending,
		visibleStreamingInputs,
		streamingOutput,
		threadId,
		visibleInFlight,
		liveTick,
		yardExecutions.live,
		yardExecutions.completed,
		toolResultMeta,
		turnActivity,
		layout,
		transcriptColumns,
		termRows,
		commitHash,
		cwd,
		userDisplayName,
		agentName,
		auxAgentName,
	]);
	const lineCacheRef = useRef(createTranscriptLineCache());
	const [fullscreenLines, setFullscreenLines] = useState<TranscriptLine[]>([]);
	// Ink's renderToString re-enters the shared reconciler/Yoga runtime, which
	// crashes when called from inside this root's render or commit. Deferring
	// to a macrotask runs it outside both; the cache keeps it to changed items.
	useEffect(() => {
		if (!fullscreen) return;
		const timer = setTimeout(() => {
			const lines = buildTranscriptLines(
				fullscreenSources,
				transcriptColumns,
				lineCacheRef.current,
			);
			// Image markers come off the lines into `images` (#400); any stray
			// graphics escape is dropped so a repaint never re-blits it.
			setFullscreenLines(prepareViewportLines(lines));
		}, 0);
		return () => clearTimeout(timer);
	}, [fullscreen, fullscreenSources, transcriptColumns]);
	const [viewport, setViewport] = useState<ViewportState>(PINNED_VIEWPORT);
	const chromeRef = useRef<DOMElement>(null);
	const chromeMetrics = useBoxMetrics(chromeRef);
	const frameRows = Math.max(2, termRows - FULLSCREEN_FRAME_SLACK_ROWS);
	const chromeRows = chromeMetrics.hasMeasured
		? chromeMetrics.height
		: FULLSCREEN_CHROME_ESTIMATE_ROWS;
	const viewportHeight = Math.max(1, frameRows - chromeRows);
	const fullscreenLineCount = fullscreenLines.length;
	useEffect(() => {
		if (!fullscreen) return;
		setScrollbarShown(fullscreenLineCount > viewportHeight);
	}, [fullscreen, fullscreenLineCount, viewportHeight]);
	const viewportTop = fullscreen
		? resolveViewportTop(viewport, fullscreenLines, viewportHeight)
		: 0;
	// Inline kitty images (#400): placed out of band at their line's current
	// viewport row, re-placed on scroll/re-wrap, deleted when they leave the
	// window or the viewport is hidden. ChatView remounts per thread (and
	// `/clear` starts a new thread), so the unmount reset also covers thread
	// switches and fullscreen exit.
	const imageManagerRef = useRef<FullscreenImageManager | null>(null);
	useEffect(() => {
		if (!fullscreen || !stdout) return;
		imageManagerRef.current ??= createFullscreenImageManager();
		const manager = imageManagerRef.current;
		const ops = active
			? manager.sync(
					visibleImagePlacements(
						fullscreenLines,
						viewportTop,
						viewportHeight,
						lookupFullscreenImage,
					),
					lookupFullscreenImage,
				)
			: manager.hide();
		writeSynchronized(stdout, ops);
	}, [fullscreen, stdout, active, fullscreenLines, viewportTop, viewportHeight]);
	useEffect(() => {
		if (!fullscreen || !stdout) return;
		return () => {
			const manager = imageManagerRef.current;
			if (!manager) return;
			try {
				writeSynchronized(stdout, manager.reset());
			} catch {
				// Stream already closed during shutdown.
			}
		};
	}, [fullscreen, stdout]);
	const fullscreenLinesRef = useRef(fullscreenLines);
	fullscreenLinesRef.current = fullscreenLines;
	const viewportHeightRef = useRef(viewportHeight);
	viewportHeightRef.current = viewportHeight;
	const viewportRef = useRef(viewport);
	viewportRef.current = viewport;
	const rawTextByItem = useMemo(() => {
		const map = new Map<string, string>();
		if (!fullscreen) return map;
		for (const msg of committed) {
			if (msg.role === "user" || msg.role === "assistant" || msg.role === "alert") {
				const raw = extractFullText(msg);
				if (raw.length > 0) map.set(msg.id, raw);
			}
		}
		if (pending) {
			const raw = extractFullText(pending);
			if (raw.length > 0) map.set("live:pending", raw);
		}
		return map;
	}, [fullscreen, committed, pending]);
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
	const searchMatches = useMemo(
		() => (fullscreen && searchQuery ? findSearchMatches(fullscreenLines, searchQuery) : []),
		[fullscreen, fullscreenLines, searchQuery],
	);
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
	const inspectorOpen = fullscreen && focusOwner(focusStack) === INSPECTOR_LAYER;
	const openInspector = useCallback((initialKey: string | null) => {
		setInspectorKey(initialKey);
		setFocusStack((stack) => pushFocus(stack, INSPECTOR_LAYER));
	}, []);
	const closeInspector = useCallback(() => setFocusStack((stack) => popFocus(stack)), []);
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
		if (!inspectorOpen || !client || typeof client.listChildThreads !== "function") return;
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

	// Plain-click targets (#398): the press cell and whether a drag left it.
	const pressRef = useRef<CellPoint | null>(null);
	const pressMovedRef = useRef(false);
	/** Handle a plain left-click at terminal cell (x, y). True when consumed. */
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
				return false;
			}
			const shown = url.length > 60 ? `${url.slice(0, 59)}…` : url;
			copyText(url, `Copied link ${shown}`);
			return true;
		},
		[copyText, openInspector],
	);
	const handleMouseEvents = useCallback(
		(events: readonly SgrMouseEvent[]) => {
			const lines = fullscreenLinesRef.current;
			const height = viewportHeightRef.current;
			const delta = wheelScrollDelta(events);
			if (delta !== 0) setViewport((v) => scrollViewport(v, lines, height, delta));
			for (const event of events) {
				if (event.kind === "wheel" || event.button !== 0) continue;
				if (event.kind === "button" && !event.release) {
					pressRef.current = { x: event.x, y: event.y };
					pressMovedRef.current = false;
				} else if (event.kind === "drag") {
					const press = pressRef.current;
					if (press && (press.x !== event.x || press.y !== event.y)) pressMovedRef.current = true;
				} else {
					const press = pressRef.current;
					pressRef.current = null;
					if (
						isPlainClick(press, event, pressMovedRef.current) &&
						handleClick(event.x, event.y, lines, height)
					) {
						draggingRef.current = false;
						setSelection(null);
						continue;
					}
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
		[copyText, handleClick, setSelection],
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
	useEffect(() => {
		if (!fullscreen || !active || inspectorOpen) return;
		return onFullscreenMouse(handleMouseEvents);
	}, [fullscreen, active, inspectorOpen, handleMouseEvents]);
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
		{ isActive: fullscreen && active && !inspectorOpen },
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
	// info/error banner and the slash-command error banner are dismissable.
	const overlayCapturingInput =
		(bannerMessage != null && bannerType != null) || commandError != null;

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
	const handleSubmit = async (input: string) => {
		// Reject blank text before mutating UI state or calling the app-level sender,
		// which otherwise creates an optimistic "sending…" placeholder before the
		// server rejects the empty message.
		if (stagedImages.length === 0 && input.trim().length === 0) return;

		setCommandError(null);
		setShowHelp(false);
		setSandboxNotice(null);
		// Sending re-follows the bottom so the reply streams into view.
		if (fullscreen) {
			setViewport(PINNED_VIEWPORT);
			setSelection(null);
		}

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

		// Keep the draft editable through reconnect flaps; just refuse the send.
		if (connectionState !== "connected") {
			setCommandError(
				"Not connected - message not sent. Your text is kept; press Enter again once reconnected.",
			);
			return;
		}

		// Attach the staged image (if any): text rides as a leading text block,
		// image after — caption order. Staging clears immediately so a slow
		// send can't double-attach on a second Enter.
		if (stagedImages.length > 0) {
			const blocks: ContentBlock[] = [
				...(input.trim().length > 0 ? [{ type: "text", text: input } as ContentBlock] : []),
				...stagedImages.map((image) => image.block),
			];
			setStagedImages([]);
			onSendMessage(blocks);
			return;
		}
		onSendMessage(input);
	};

	/**
	 * Ctrl+V: read an image off the OS clipboard and stage it. Everything the
	 * committed render needs is prepared HERE, while the bytes are in hand —
	 * the half-block preview parks in the session cache under the content
	 * hash stamped into the block's description (which survives the server's
	 * base64→file_ref rewrite), so no async work ever runs against <Static>.
	 */
	const handlePasteImage = useCallback(() => {
		void (async () => {
			const img = await readClipboardImage();
			if (!img) {
				setCommandError("No image on the clipboard");
				return;
			}
			const decoded = decodePng(img.bytes);
			const hash = hashImageBytes(img.bytes);
			// Preview sized for the chip + committed card: readable but never
			// viewport-dominating. Every line is one real text row (half-block
			// art is pure SGR), so the dynamic region's height stays counted.
			const preview = decoded
				? renderHalfBlocks(decoded, {
						maxCols: Math.min(64, Math.max(20, termColumns - 8)),
						maxRows: 9,
					})
				: [];
			storeImagePreview(hash, preview);
			const width = decoded?.width ?? 0;
			const height = decoded?.height ?? 0;
			const base64 = Buffer.from(img.bytes).toString("base64");
			// Progressive enhancement: if the terminal speaks a graphics protocol,
			// encode the real image ONCE, here, and park it beside the half-block
			// preview. The committed render prefers it; terminals without a
			// protocol never get a payload and fall back to half-blocks. Graphics
			// live ONLY in the <Static> transcript (see terminal-graphics.ts).
			const protocol = decoded ? detectGraphicsProtocol() : null;
			if (decoded && protocol) {
				const box = fitCellBox(width, height, Math.min(80, Math.max(20, termColumns - 4)), 24);
				const mode = graphicsCursorMode(protocol);
				const graphicsEscape =
					protocol === "kitty"
						? encodeKittyImage(base64, box, mode)
						: encodeItermImage(base64, box, img.bytes.byteLength, mode);
				storeImageGraphics(hash, {
					escape: graphicsEscape,
					rows: box.rows,
					cols: box.cols,
					mode,
					protocol,
					// Fullscreen (#400) re-places kitty images by id, so it needs the bytes.
					...(protocol === "kitty" ? { pngBase64: base64 } : {}),
				});
			}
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

	// The dynamic area: live Yard cards (default mode only), banners, in-flight
	// tools, spinner, input, status. Shared by both layouts.
	const dynamicArea = (
		<>
			{/* A compact read/search run carries no bottom margin (its rows
					    stack); supply the turn-separating gap before the dynamic area. */}
			{!fullscreen && layout.endsInCompactRun && <Box height={1} />}
			{/* Fullscreen renders live Yard cards inline in the transcript (#314). */}
			{!fullscreen &&
				(() => {
					// #263: N concurrent live Yard cards, each clamped only
					// individually, jointly exceeded termRows and Ink reflowed
					// the dynamic region every frame. Compute one shared row
					// budget for the whole dynamic Yard region (cards + the
					// thinking/aux indicator line that shares it) and collapse
					// the overflow: render the newest cards fully while they fit
					// (each still individually clamped by maxGraphRows) and fold
					// the remainder into one "+N more running" line. A single live
					// Yard is unchanged — it always fits and keeps its budget.
					const indicatorRows = liveYard && visibleInFlight.length === 0 ? 1 : 0;
					const { visible, collapsedCount, maxGraphRows } = partitionLiveYards(
						yardExecutions.live,
						indicatorRows,
						computeYardRegionBudget(termRows),
					);
					return (
						<>
							{visible.map((tree) => (
								<Box key={`yard-live:${tree.traceId}:${tree.runId}`} marginBottom={1}>
									<YardExecutionCard
										tree={tree}
										running
										terminalColumns={termColumns}
										maxGraphRows={maxGraphRows}
									/>
								</Box>
							))}
							{collapsedCount > 0 && (
								<Box marginBottom={1}>
									<Text dimColor>… +{collapsedCount} more running</Text>
								</Box>
							)}
						</>
					);
				})()}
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

			{/* Transient `/sandbox` confirmation (dynamic area, not <Static>, not
					    the messages table). Clears on the next submit, a thread switch,
					    or after SANDBOX_NOTICE_MS. */}
			{sandboxNotice && (
				<Box marginBottom={1}>
					<Text color={tokens.systemStripe}>{sandboxNotice}</Text>
				</Box>
			)}

			{/* Optimistic "sending…" placeholder. Rendered here in the redrawn
					    dynamic area — NOT in <Static> — so the reconciliation that
					    removes it once the real user message:created arrives actually
					    repaints. See partitionPendingMessage / #134. */}
			{/* Fullscreen flows the live turn through the viewport instead (#396). */}
			{!fullscreen && pending && (
				<Box marginBottom={1}>
					<MessageBlock
						message={pending}
						terminalColumns={termColumns}
						cwd={cwd}
						userDisplayName={userDisplayName}
						agentName={agentName}
						auxAgentName={auxAgentName}
					/>
				</Box>
			)}

			{/* Live streaming reasoning + assistant text (#409). Bounded to the
				    terminal height minus the chrome so a long answer never pushes the
				    dynamic area past the viewport and strands its top in scrollback.
				    Cleared when the persisted assistant row lands or the thread idles. */}
			{!fullscreen && (streamingOutput.text.length > 0 || streamingOutput.reasoning.length > 0) && (
				<Box marginBottom={1}>
					<StreamingOutputBlock
						output={streamingOutput}
						threadId={threadId}
						terminalColumns={termColumns}
						cwd={cwd}
						agentName={agentName}
						auxAgentName={auxAgentName}
						maxRows={Math.max(3, termRows - STREAMING_OUTPUT_CHROME_ROWS)}
					/>
				</Box>
			)}

			{/* Tool calls whose arguments are still streaming from the model.
					    Each row hands off to its in-flight card as soon as `tool:call`
					    dispatches the same id, and the hook clears the list when the
					    persisted tool_call row lands or the thread goes idle. */}
			{!fullscreen &&
				visibleStreamingInputs.map((input) => (
					<Box key={`streaming-${input.id}`} marginBottom={1}>
						<StreamingToolInputCard input={input} terminalColumns={termColumns} />
					</Box>
				))}

			{/* In-flight tool calls. The per-card stdout budget is derived from
					    the live terminal height and the number of concurrent tools so
					    the whole dynamic region stays under the viewport — otherwise
					    Ink's `outputHeight >= rows` branch strands the spinner card in
					    scrollback (see computeStdoutRowBudget). */}
			{!fullscreen &&
				visibleInFlight.map(([callId, { toolName, startTime, stdout, args }]) => (
					<Box key={callId} marginBottom={1}>
						<ToolCallCard
							toolName={toolName}
							startTime={startTime}
							stdout={stdout}
							argsSummary={args ? summarizeToolArgs(toolName, args) : undefined}
							terminalColumns={termColumns}
							maxStdoutRows={computeStdoutRowBudget(termRows, visibleInFlight.length)}
						/>
					</Box>
				))}

			{/* Processing indicator. Gated on DISPLAYED cards, not the raw
					    in-flight map — during a Yard run every in-flight tool is
					    filtered (yard-client / aux-thread), and gating on raw size
					    left no liveness signal at all. A live Yard run labels the
					    spinner with whole-invocation progress and anchors elapsed
					    at the run's start. */}
			{!fullscreen &&
				(isProcessing || liveYard) &&
				visibleInFlight.length === 0 &&
				visibleStreamingInputs.length === 0 && (
					<Box>
						<Spinner
							label={liveYard ? yardSpinnerLabel(liveYard) : "Thinking"}
							startTime={liveYard?.startedAt ? Date.parse(liveYard.startedAt) : undefined}
						/>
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
					    SGR half-block art), so the dynamic region's height stays
					    fully counted by Ink and log-update can repaint it cleanly on
					    every keystroke. Real graphics escapes CANNOT live here — see
					    GraphicsImage's doc: the whole dynamic frame re-emits per
					    keystroke, so each redraw blits a fresh image and stacks. Real
					    pixels stay in the committed card (<Static>, emit-once). */}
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
						onSubmit={(value) => {
							// Offline: refuse a message send synchronously so TextInput keeps
							// the draft. Slash commands still run.
							if (
								connectionState !== "connected" &&
								value.trim().length > 0 &&
								!value.trim().startsWith("/")
							) {
								setCommandError(
									"Not connected - message not sent. Your text is kept; press Enter again once reconnected.",
								);
								return false;
							}
							return handleSubmit(value);
						}}
						columns={inputColumns}
						hasFocus={!overlayCapturingInput && !(fullscreen && search !== null) && !inspectorOpen}
						history={inputHistory}
						completions={CHAT_SLASH_COMPLETIONS}
						onPasteImage={handlePasteImage}
						onEscapeEmpty={() => setStagedImages([])}
						shouldIgnoreInput={fullscreen ? fullscreenIgnoreInput : undefined}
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
					{ keys: "/model", label: "switch model" },
					{ keys: "/attach", label: "switch thread" },
					...(fullscreen
						? [
								{ keys: "Ctrl-F", label: "find" },
								{ keys: "Ctrl-O", label: "inspect yard/aux" },
							]
						: []),
					{ keys: "Esc", label: "clear input" },
					{ keys: "Ctrl-C", label: "exit" },
				]}
			/>
		</>
	);

	if (fullscreen) {
		// Picker/MCP/inspector views render below ChatView in App; yield the
		// whole screen to them. The viewport state stays mounted for the return.
		if (!active) return <Box />;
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
				<Box flexDirection="column" height={viewportHeight} flexShrink={0} overflow="hidden">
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
							baseLines={win.visible.map((line) => line.text)}
							cwd={cwd}
							userDisplayName={userDisplayName ?? undefined}
						/>
					) : null}
					{!inspectorOpen &&
						win.visible.map((line, i) => {
							const text = paint(line, win.top + i);
							if (!scrollbar) {
								return (
									// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional slots in the viewport window
									<Text key={win.top + i} wrap="truncate">
										{text.length > 0 ? text : " "}
									</Text>
								);
							}
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional slots in the viewport window
								<Box key={win.top + i} flexDirection="row">
									<Box width={transcriptColumns} flexShrink={0}>
										<Text wrap="truncate">{text.length > 0 ? text : " "}</Text>
									</Box>
									<Text dimColor>{scrollbar[i]}</Text>
								</Box>
							);
						})}
				</Box>
				<Box ref={chromeRef} flexDirection="column" flexShrink={0}>
					{!win.pinned && (
						<Text dimColor>
							↓ {win.linesBelow} more line{win.linesBelow === 1 ? "" : "s"} · Ctrl+G or End to
							follow
						</Text>
					)}
					{search && (
						<Box>
							<Text color={tokens.commandHighlight}>Find: </Text>
							<Text>{search.query}</Text>
							<Text inverse> </Text>
							<Text dimColor>
								{"  "}
								{formatMatchCount(activeMatch, searchMatches.length)} · Enter next · Shift+Enter
								prev · Esc close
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

	return (
		<Box flexDirection="column">
			{/* Wrap <Static> in a zero-height Box to prevent Ink's Yoga layout
			    bug where the absolute-positioned Static node's height leaks
			    into the root output grid, creating a blank gap between the
			    scrollback messages and the dynamic input area. */}
			<Box height={0}>
				<Static key={redrawNonce} items={staticItems}>
					{(item) => {
						if (item.kind === "splash") {
							return (
								<Box key="splash" marginBottom={1}>
									<SessionHeader commitHash={commitHash} cwd={cwd} />
								</Box>
							);
						}
						if (item.kind === "yard") {
							return (
								<Box key={`yard:${item.msgId}`} marginBottom={1}>
									<YardExecutionCard tree={item.snapshot} terminalColumns={termColumns} />
								</Box>
							);
						}
						const msg = item.msg;
						const meta = toolResultMeta.get(msg.id);
						// Margins come from buildTranscriptMargins: tool groups render
						// as one continuous cyan card, and compact read/search
						// invocations stack one line each with no gap between them
						// (see that function's contract for the Static-safety rationale).
						const m = layout.margins.get(msg.id) ?? { top: 0, bottom: 1 };
						return (
							<Box key={msg.id} marginTop={m.top} marginBottom={m.bottom}>
								<MessageBlock
									message={msg}
									filePath={meta?.filePath}
									toolName={meta?.toolName}
									toolInput={meta?.input}
									showRequest={meta?.total != null && meta.total > 1}
									callCreatedAt={meta?.callCreatedAt}
									activitySummary={turnActivity.get(msg.id)}
									terminalColumns={termColumns}
									cwd={cwd}
									userDisplayName={userDisplayName}
									agentName={agentName}
									auxAgentName={auxAgentName}
								/>
							</Box>
						);
					}}
				</Static>
			</Box>

			{/* Dynamic area — suppressed when active is false so <Static> stays mounted
			    and its high-water mark is preserved across picker/mcp view transitions,
			    preventing the splash header from re-rendering on return to ChatView. */}
			{active && dynamicArea}
		</Box>
	);
}
