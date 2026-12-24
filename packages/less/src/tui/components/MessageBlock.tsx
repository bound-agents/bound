import { readFileSync } from "node:fs";
import path from "node:path";
import type { ContentBlock } from "@bound/llm";
import { applyHashlineEdits, type Message } from "@bound/shared";
import { inlineMediaLabel, isInlineMediaReplyMarker } from "@bound/shared/inline-media";
import { resolveAssistantLabel, resolveUserMessageSender } from "@bound/shared/message-sender";
import { parseNotificationMessage } from "@bound/shared/notification-format";
import {
	parseShellOutput,
	shellLangForTool,
	splitToolDurationText,
} from "@bound/shared/shell-output";
import { parseToolGuard, toolGuardLabel } from "@bound/shared/tool-guard";
import { Box, Text } from "ink";
import type React from "react";
import { PENDING_USER_MESSAGE_ID } from "../hooks/useMessages";
import { tokens } from "../theme";
import { parseAuthChallengeNotice } from "../util/auth-challenge";
import { imageMarker } from "../util/fullscreen-images";
import { getImageGraphics, getImagePreview, parseImageDescription } from "../util/image-preview";
import { getInlineMediaLoad, inlineMediaForMessage, inlineMediaUrl } from "../util/inline-media";
import { parseConversationContent, parseMessageContent } from "../util/message-text";
import {
	classifyAlert,
	formatMessageProvenance,
	readMessageProvenance,
} from "../util/model-provenance";
import { linkifyPath, osc8Link } from "../util/osc8";
import { tildifyPath, tildifyText } from "../util/path";
import {
	formatProcessTable,
	PROCESS_SESSION_BADGE,
	parseProcessList,
	summarizeProcessList,
} from "../util/process-list";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { segmentThinking } from "../util/thinking";
import {
	classifyTool,
	displayToolName,
	isCompactToolName,
	toolTargetPath,
} from "../util/tool-names";
import {
	clipCells,
	formatQueryTable,
	formatToolParams,
	isStructuredResultTool,
	parseQueryTable,
	parseStructuredToolResult,
} from "../util/tool-result-format";
import {
	INSPECT_HINT,
	parseOffloadStub,
	QUERY_TABLE_MAX_ROWS,
	STRUCTURED_RESULT_MAX_ITEMS,
	TOOL_RESULT_HEAD_ROWS,
	TOOL_RESULT_MAX_LINES,
	TOOL_RESULT_TAIL_ROWS,
} from "../util/tool-result-inspect";
import {
	IMAGE_GALLERY_GAP,
	imageCaption,
	layoutImageRows,
	toolResultImages,
} from "../util/tool-result-media";
import {
	isLocalToolCall,
	readToolInputTarget,
	readToolTargetHost,
	toolNameStyle,
	toolTargetBadge,
} from "../util/tool-target";
import {
	analyzeToolCallContent,
	exitCodeHint,
	flattenSql,
	formatDuration,
	parseQuerySummary,
	parseSearchSummary,
	SLOW_TOOL_MS,
	summarizeToolArgs,
	textContentLines,
	withoutBoundlessProvenance,
} from "../util/transcript";
import { expandTabs, wrapLinesAtWidth } from "../util/wrap";
import { HighlightedWrappedLine, highlightCodeLines, langFromPath } from "./HighlightedCode";
import { Markdown } from "./Markdown";
import { ThinkingCard } from "./ThinkingCard";

// Body budgets (TOOL_RESULT_MAX_LINES and its 16+16 head/tail split) live in
// tool-result-inspect.ts so the inspector (#625) and this renderer agree on
// which results clipped. A full terminal-sized excerpt keeps ordinary commands
// readable (a five-row preview hid a deliberately bounded `tail -25`); build and
// test output puts its verdict on the LAST lines, so a clipped body keeps both
// ends instead of only the preamble.

function clipToolResultSourceLines(
	lines: string[],
	maxLines: number = TOOL_RESULT_MAX_LINES,
): { text: string; omitted: number } {
	if (lines.length <= maxLines) return { text: lines.join("\n"), omitted: 0 };
	const omitted = lines.length - TOOL_RESULT_HEAD_ROWS - TOOL_RESULT_TAIL_ROWS;
	const clipped = [
		...lines.slice(0, TOOL_RESULT_HEAD_ROWS),
		`… ${omitted} more ${omitted === 1 ? "line" : "lines"} · ${INSPECT_HINT}`,
		...lines.slice(lines.length - TOOL_RESULT_TAIL_ROWS),
	];
	const openFences = clipped.reduce((count, line) => (/^\s*```/.test(line) ? count + 1 : count), 0);
	if (openFences % 2 === 1) clipped.push("```");
	return { text: clipped.join("\n"), omitted };
}
/** Hard cap on rendered diff entries (after hunking) per edit call. */
const EDIT_DIFF_MAX_LINES = 24;
/** Preview lines shown under a `boundless_write` / `bms_write` call. */
const WRITE_PREVIEW_MAX_LINES = 8;

/** Pretty-printed JSON lines carrying only brackets and commas (#572: muted chrome). */
export function isJsonStructuralLine(line: string): boolean {
	return /^\s*[[\]{},]+\s*$/.test(line);
}

/**
 * Duration fragment with magnitude color-grading: dim under 10s, yellow to a
 * minute, red beyond. The thresholds are terminal-scale, not SLA-scale — the
 * point is that the ONE slow call pops out of a wall of green ✓ rows without
 * the reader parsing every number.
 */
function DurationFragment({ ms }: { ms: number }): React.ReactElement {
	const color =
		ms >= 60_000 ? tokens.durationCritical : ms >= 10_000 ? tokens.durationCaution : undefined;
	return color ? (
		<Text color={color}> · {formatDuration(ms)}</Text>
	) : (
		<Text dimColor> · {formatDuration(ms)}</Text>
	);
}

/** Shape of one hashline edit as carried in edit args. */
type HashlineEditArg = { start: string; end: string; content: string };

type DiffLine = { kind: "same" | "added" | "removed"; text: string };
type EditDiff = { lines: DiffLine[]; added: number; removed: number; measured: boolean };

/** Narrow an unknown `edits` arg into the hashline edit list (best-effort). */
function asHashlineEdits(raw: unknown): HashlineEditArg[] {
	if (!Array.isArray(raw)) return [];
	const out: HashlineEditArg[] = [];
	for (const e of raw) {
		if (
			typeof e === "object" &&
			e !== null &&
			typeof (e as Record<string, unknown>).start === "string" &&
			typeof (e as Record<string, unknown>).end === "string" &&
			typeof (e as Record<string, unknown>).content === "string"
		) {
			out.push(e as HashlineEditArg);
		}
	}
	return out;
}

function splitDiffLines(text: string): string[] {
	if (text === "") return [];
	return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

function lineDiff(before: string, after: string): DiffLine[] {
	// The preview compares logical lines, not whether the last one has an LF.
	const terminate = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);
	const lines: DiffLine[] = [];
	for (const change of Bun.diff.lines(terminate(before), terminate(after))) {
		const kind = change.added ? "added" : change.removed ? "removed" : "same";
		for (const text of splitDiffLines(change.value)) lines.push({ kind, text });
	}
	return lines;
}

function estimateEditDiff(edits: HashlineEditArg[]): EditDiff {
	let added = 0;
	let removed = 0;
	for (const edit of edits) {
		added += edit.content === "" ? 0 : edit.content.split("\n").length;
		const start = Number.parseInt(edit.start, 10);
		const end = Number.parseInt(edit.end, 10);
		if (Number.isFinite(start) && Number.isFinite(end)) removed += Math.max(0, end - start + 1);
	}
	return { lines: [], added, removed, measured: false };
}

function measureEditDiff(
	filePath: string | null | undefined,
	edits: HashlineEditArg[],
	cwd?: string,
	/** False for server VFS (`bms_*`) targets: this host's disk holds a different file. */
	measure = true,
): EditDiff {
	const fallback = estimateEditDiff(edits);
	if (!measure || !filePath || edits.length === 0) return fallback;
	try {
		const absolute = path.isAbsolute(filePath)
			? filePath
			: path.resolve(cwd ?? process.cwd(), filePath);
		const before = readFileSync(absolute, "utf-8");
		const applied = applyHashlineEdits(before, edits);
		if (!applied.ok) return fallback;
		const lines = lineDiff(before, applied.content);
		return {
			lines,
			added: lines.filter((line) => line.kind === "added").length,
			removed: lines.filter((line) => line.kind === "removed").length,
			measured: true,
		};
	} catch {
		return fallback;
	}
}

/** Render a measured local edit diff, or the anchor estimate when the file cannot be read. */
function HashlineEditsBody({
	edits,
	filePath,
	cwd,
	width,
	measure = true,
}: {
	edits: HashlineEditArg[];
	filePath?: string | null;
	cwd?: string;
	/** Content column budget INSIDE the paddingLeft={2} body box (#239). */
	width?: number;
	/** Measure the diff against the local file (host tools only). */
	measure?: boolean;
}): React.ReactElement | null {
	if (edits.length === 0) return null;
	// Code budget per row: body width minus the 2-col diff gutter.
	const codeWidth = width !== undefined ? Math.max(10, width - 2) : undefined;
	const lang = langFromPath(filePath);
	const diff = measureEditDiff(filePath, edits, cwd, measure);
	if (diff.measured) {
		const changed = diff.lines.filter((line) => line.kind !== "same");
		const visible = changed.slice(0, EDIT_DIFF_MAX_LINES);
		return (
			<Box flexDirection="column" paddingLeft={2}>
				{visible.map((line, idx) => (
					<HighlightedWrappedLine
						// biome-ignore lint/suspicious/noArrayIndexKey: diff lines are immutable per render
						key={idx}
						line={expandTabs(line.text)}
						lang={lang}
						width={codeWidth}
						dim={line.kind === "removed"}
						firstPrefix={
							<Text color={line.kind === "added" ? tokens.diffAdded : tokens.diffRemoved}>
								{line.kind === "added" ? "+ " : "− "}
							</Text>
						}
						contIndent="  "
					/>
				))}
				{changed.length > visible.length && (
					<Text dimColor>⋯ {changed.length - visible.length} more lines</Text>
				)}
			</Box>
		);
	}

	let budget = EDIT_DIFF_MAX_LINES;
	const rows: React.ReactElement[] = [];
	let truncatedLines = 0;
	for (let ei = 0; ei < edits.length; ei++) {
		const edit = edits[ei];
		const range = edit.start === edit.end ? edit.start : `${edit.start} → ${edit.end}`;
		const contentLines = edit.content === "" ? [] : expandTabs(edit.content).split("\n");
		if (budget <= 0) {
			truncatedLines += contentLines.length + 1;
			continue;
		}
		budget--;
		const startLine = Number.parseInt(edit.start, 10);
		const endLine = Number.parseInt(edit.end, 10);
		const removedCount =
			Number.isFinite(startLine) && Number.isFinite(endLine)
				? Math.max(0, endLine - startLine + 1)
				: null;
		rows.push(
			<Text key={`h${ei}`}>
				<Text color={tokens.diffRemoved}>− </Text>
				<Text dimColor>
					{range}
					{removedCount != null
						? ` · ~${removedCount} ${removedCount === 1 ? "line" : "lines"}`
						: ""}
				</Text>
			</Text>,
		);
		for (let li = 0; li < contentLines.length; li++) {
			if (budget <= 0) {
				truncatedLines += contentLines.length - li;
				break;
			}
			budget--;
			rows.push(
				<HighlightedWrappedLine
					key={`l${ei}-${li}`}
					line={contentLines[li]}
					lang={lang}
					width={codeWidth}
					firstPrefix={<Text color={tokens.diffAdded}>+ </Text>}
					contIndent="  "
				/>,
			);
		}
	}
	return (
		<Box flexDirection="column" paddingLeft={2}>
			{rows}
			{truncatedLines > 0 && <Text dimColor>⋯ {truncatedLines} more lines</Text>}
		</Box>
	);
}

/**
 * Render a content preview for a `boundless_write` tool call. Since write
 * replaces (or creates) a file's full contents, every line is conceptually
 * "added" — we show the first N lines with a green `+ ` prefix and let
 * shiki tokens carry the foreground colors so the code stays readable.
 * (Departing from strict diff semantics here on purpose: green prefix as
 * a visual cue, syntax colors on the content itself.)
 */
function WritePreviewBody({
	content,
	filePath,
	width,
}: {
	content: string;
	filePath?: string | null;
	/** Content column budget INSIDE the paddingLeft={2} body box (#239). */
	width?: number;
}): React.ReactElement | null {
	if (content.length === 0) {
		return null;
	}
	const codeWidth = width !== undefined ? Math.max(10, width - 2) : undefined;
	const lines = expandTabs(content).split("\n");
	const truncated = lines.length > WRITE_PREVIEW_MAX_LINES;
	const display = truncated ? lines.slice(0, WRITE_PREVIEW_MAX_LINES) : lines;
	const lang = langFromPath(filePath);
	return (
		<Box flexDirection="column" paddingLeft={2}>
			{display.map((line, idx) => (
				<HighlightedWrappedLine
					// biome-ignore lint/suspicious/noArrayIndexKey: preview lines are immutable per render
					key={idx}
					line={line}
					lang={lang}
					width={codeWidth}
					firstPrefix={<Text color={tokens.diffAdded}>+ </Text>}
					contIndent="  "
				/>
			))}
			{truncated && (
				<Text dimColor>
					⋯ {lines.length - WRITE_PREVIEW_MAX_LINES} more{" "}
					{lines.length - WRITE_PREVIEW_MAX_LINES === 1 ? "line" : "lines"}
				</Text>
			)}
		</Box>
	);
}

/** Muted target badge rendered before a tool name (`[bms]`, `[satellite]`), #627. */
function TargetBadge({
	badge,
	leading = false,
}: {
	badge: string | null;
	leading?: boolean;
}): React.ReactElement | null {
	if (!badge) return null;
	return <Text dimColor>{leading ? ` [${badge}]` : `[${badge}] `}</Text>;
}

/**
 * A tool name in its host-locality style: the request accent when the call ran
 * on this client's own host, muted for every other target. The one name style
 * for every tool row and status; status rides the ⏵/✓/✗ glyph.
 */
function ToolNameText({ name, local }: { name: string; local: boolean }): React.ReactElement {
	const style = toolNameStyle(local);
	return (
		<Text color={style.color} bold={style.bold} dimColor={style.dim}>
			{name}
		</Text>
	);
}

/**
 * Render a single tool_use block. Most tools collapse to a single
 * `⏵ name args` row; edit and write calls (`boundless_*` and `bms_*` alike,
 * #624) get a richer header + body rendering so the actual change content is
 * visible inline with the call (the tool result alone doesn't carry the
 * diff), and multi-argument calls list their parameters as aligned
 * key/value rows (#464 parity).
 */
function ToolCallRow({
	block,
	cwd,
	width,
	targetHost,
	localHost,
}: {
	block: { name: string; input: Record<string, unknown> };
	cwd?: string;
	/** Stripe content width; preview bodies subtract their own chrome (#239). */
	width?: number;
	/** Host that executed the call, when recorded (#627). */
	targetHost?: string | null;
	/** Attached host name; its calls carry no target badge. */
	localHost?: string | null;
}): React.ReactElement {
	// Bodies render inside a paddingLeft={2} box.
	const bodyWidth = width !== undefined ? Math.max(10, width - 2) : undefined;
	const callTarget = targetHost ?? readToolInputTarget(block.input);
	const badge = toolTargetBadge(block.name, { targetHost: callTarget, localHost });
	const local = isLocalToolCall(block.name, { targetHost: callTarget, localHost });
	// Server VFS paths are not this host's files: no tildify, no file:// link,
	// no local diff measurement.
	const sandboxed = block.name.startsWith("bms_");
	const kind = classifyTool(block.name);
	const name = displayToolName(block.name);
	const filePath = toolTargetPath(block.input) ?? null;
	// `displayPath` is the tildified version for header rendering; we keep the
	// original `filePath` for HashlineEditsBody / WritePreviewBody, which use it for
	// syntax-highlighting language detection. `linkedPath` wraps the display
	// label in an OSC 8 file:// hyperlink so it's clickable in supporting terminals.
	const displayPath = filePath ? (sandboxed ? filePath : tildifyPath(filePath)) : null;
	const linkedPath = displayPath
		? sandboxed
			? displayPath
			: linkifyPath(displayPath, filePath, cwd)
		: null;
	const requestLabel = (detail?: React.ReactNode) => (
		<Text>
			<Text color={tokens.toolRequestMarker}>⏵ </Text>
			<TargetBadge badge={badge} />
			<ToolNameText name={name} local={local} />
			{linkedPath || detail ? (
				<Text dimColor>
					{linkedPath ? " " : ""}
					{linkedPath}
					{detail}
				</Text>
			) : null}
		</Text>
	);

	// edit: header + per-edit anchor ranges with added-line previews
	if (kind === "edit" && filePath) {
		const edits = asHashlineEdits(block.input.edits);
		return (
			<Box flexDirection="column">
				{requestLabel()}
				<HashlineEditsBody
					edits={edits}
					filePath={filePath}
					cwd={cwd}
					width={bodyWidth}
					measure={!sandboxed}
				/>
			</Box>
		);
	}

	// write: header + first-N-lines content preview as adds
	if (kind === "write" && filePath) {
		const content = typeof block.input.content === "string" ? block.input.content : "";
		const lineCount = content.length === 0 ? 0 : content.split("\n").length;
		return (
			<Box flexDirection="column">
				{requestLabel(
					<>
						{" "}
						· {lineCount} {lineCount === 1 ? "line" : "lines"}
					</>,
				)}
				<WritePreviewBody content={content} filePath={filePath} width={bodyWidth} />
			</Box>
		);
	}
	const sqlArg =
		kind === "query" && typeof block.input.sql === "string" ? flattenSql(block.input.sql) : null;
	// Multi-argument calls: aligned key/value rows, muted keys (#464 parity).
	// Shell, SQL, and path-targeted calls keep their one-row summary.
	const params =
		sqlArg === null && kind === "other" ? formatToolParams(block.input, bodyWidth ?? 78) : null;
	if (params) {
		return (
			<Box flexDirection="column">
				{requestLabel()}
				<Box flexDirection="column" paddingLeft={2}>
					{params.rows.map((row, idx) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: param rows are immutable per render
						<Text key={idx} wrap="truncate-end">
							<Text dimColor>{row.key} </Text>
							<Text>{row.value}</Text>
						</Text>
					))}
					{params.hidden > 0 ? (
						<Text dimColor>
							… {params.hidden} more {params.hidden === 1 ? "parameter" : "parameters"}
						</Text>
					) : null}
				</Box>
			</Box>
		);
	}
	// Generic single-line rendering for everything else.
	const argSummary = summarizeToolArgs(block.name, block.input);
	return (
		<Text>
			<Text color={tokens.toolRequestMarker}>⏵ </Text>
			<TargetBadge badge={badge} />
			<ToolNameText name={name} local={local} />
			{sqlArg ? (
				<HighlightedWrappedLine line={sqlArg} lang="sql" firstPrefix=" " />
			) : argSummary ? (
				<Text dimColor> {argSummary}</Text>
			) : null}
		</Text>
	);
}

/**
 * Wraps content in a colored left-edge stripe to visually anchor a turn.
 * User messages get a green stripe; assistant messages and their tool
 * calls/results share a cyan stripe so the eye can follow a single turn
 * down the page even when it spans many child blocks.
 *
 * `width` is the explicit column budget for the stripe + content. Without
 * it, Ink/Yoga sizes the box to its intrinsic content width and the
 * terminal soft-wraps any overflow at terminal-edge (column 0), which
 * places the wrapped fragment OUTSIDE the colored stripe and breaks the
 * visual continuity of a turn. Constraining `width` here makes Ink wrap
 * the content INSIDE the stripe via `<Text>`'s default `wrap="wrap"`,
 * which is propagated to descendants (Markdown, HighlightedLine, etc.)
 * transitively through the parent-bounded layout.
 */
export function StripeBox({
	color,
	width,
	children,
}: {
	color: string;
	width: number;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<Box
			flexDirection="column"
			width={width}
			borderStyle="single"
			borderLeft
			borderRight={false}
			borderTop={false}
			borderBottom={false}
			borderColor={color}
			paddingLeft={1}
		>
			{children}
		</Box>
	);
}

function formatCompactCount(value: number): string {
	return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
}

export interface MessageBlockProps {
	message: Message;
	/**
	 * Optional file path resolved from the originating tool_call. Set by
	 * ChatView for tool_result messages whose tool_call carried a `file_path`
	 * input — used to detect the language for syntax highlighting on read
	 * results. (Edit/write get filePath from their own tool_call args, not
	 * from this prop.)
	 */
	filePath?: string;
	/**
	 * The originating tool_call's tool name (e.g. "boundless_read"), resolved by
	 * ChatView through the tool_use_id correlation map. Rendered on tool_result
	 * header lines. The result row's own `tool_name` column holds the opaque
	 * tool_use_id, not a name, so this prop is the only source of a human name
	 * for the result header.
	 */
	toolName?: string;
	/**
	 * The originating tool_use's `input` args, resolved by ChatView through the
	 * same correlation map as `toolName`. Compact read/search result lines pull
	 * their target (file path / search pattern) from here.
	 */
	toolInput?: Record<string, unknown>;
	/**
	 * Render a ⏵ request row above this result, reconstructed from
	 * `toolName` + `toolInput`. Set by ChatView for results whose originating
	 * call was a PARALLEL group: the call's own ⏵ rows are suppressed there
	 * (they render before any result exists, so pairing request with result
	 * means re-rendering the request on the result).
	 */
	showRequest?: boolean;
	/**
	 * `created_at` of the originating tool_call message, resolved by ChatView
	 * through the correlation map. Paired with this result's own `created_at`
	 * it yields the call's wall-clock duration — both timestamps are frozen by
	 * the time the row commits, so the rendered fragment is stable.
	 */
	callCreatedAt?: string;
	/**
	 * One-line summary of the tool activity that led to this assistant
	 * message (`14 tools · 1m 40s`), computed by ChatView's
	 * `buildTurnActivityMap`. Rendered dim after the `agent` header so the
	 * reader knows what the turn cost at the moment they start reading its
	 * conclusion. Only set for assistant messages that follow tool activity.
	 */
	activitySummary?: string;
	/**
	 * Live terminal column count from `useTerminalSize()`. Forwarded into
	 * `StripeBox`'s `width` so long lines wrap inside the colored stripe
	 * instead of soft-wrapping at the terminal edge.
	 */
	terminalColumns: number;
	/**
	 * Working directory of the boundless session, forwarded from ChatView.
	 * Used to resolve repo-relative tool paths into absolute `file://` URIs so
	 * file targets render as clickable OSC 8 hyperlinks. Optional: without it,
	 * only already-absolute paths linkify, and everything degrades to plain text.
	 */
	cwd?: string;
	/**
	 * The thread owner's `users.display_name`, labelling user rows that carry no
	 * stamped `user_name` (#258). Without it such rows keep the `you` header.
	 */
	userDisplayName?: string | null;
	/**
	 * The main agent's configured name (#339): labels main-agent user rows that
	 * carry no stamped name, and assistant headers in a main thread.
	 */
	agentName?: string | null;
	/** In an aux thread, the aux identity's name; labels that thread's assistant headers. */
	auxAgentName?: string | null;
	/**
	 * Viewport rendering (#400). Images never embed a graphics escape here: a
	 * graphics preview (kitty or iTerm2) reserves its rows behind a zero-width
	 * marker that fullscreen-images.ts lifts off the line and draws out of
	 * band; any other preview falls back to half-block art, then the caption.
	 * Off for embedded renders (inspector panes) that never place images.
	 */
	inlineImageMarkers?: boolean;
	/**
	 * Bound server base URL (#458). Shown media that cannot draw in the
	 * terminal (video, audio, non-PNG images) links to its download URL under
	 * this base; without it the label renders without a link.
	 */
	mediaBaseUrl?: string;
	/**
	 * Host name of the attached boundless session (#627). Tool rows stamped
	 * with a different `metadata.target_host` badge that host's name instead.
	 */
	localHostName?: string | null;
	/**
	 * Render tool_result bodies without the inline head/tail clip, row caps,
	 * or `inspect` hints — the floating inspector pane's full-fidelity view (#625).
	 */
	untruncated?: boolean;
}

/**
 * Renders a message based on its role and content.
 * - `"user"`: green left-stripe, sender header (stamped `user_name`, the thread
 *   owner's display name; for a main→aux message the stamped or configured
 *   main-agent name, else `agent`; otherwise "you"), content
 * - `"assistant"`: cyan left-stripe, agent header (aux identity in an aux thread,
 *   else the main-agent name, else "agent"), content (string or ContentBlock[])
 * - `"tool_call"`: cyan stripe (continues assistant turn), `⏵ name args` rows
 * - `"tool_result"`: cyan stripe, `✓/✗ name · summary` with truncated body
 * - Pending placeholder: dimmed "Waiting for tool result..." text
 */
export function MessageBlock({
	message,
	filePath,
	toolName: resolvedToolName,
	toolInput,
	showRequest,
	callCreatedAt,
	activitySummary,
	terminalColumns,
	cwd,
	userDisplayName,
	agentName,
	auxAgentName,
	inlineImageMarkers = false,
	mediaBaseUrl,
	localHostName,
	untruncated = false,
}: MessageBlockProps): React.ReactElement {
	const assistantLabel = resolveAssistantLabel({ auxAgentName, agentName }) ?? "agent";
	// Stripe width budget: leave 1 col of right-side gutter for terminals
	// that reserve a column for cursor/scrollbar artifacts, and floor at
	// 20 cols so absurdly-narrow terminals don't collapse the box.
	// Inner content renders at `stripeWidth - 2` (1 col stripe border +
	// 1 col paddingLeft) — that's the effective wrap column.
	const stripeWidth = Math.max(20, terminalColumns - 1);
	const contentWidth = Math.max(10, stripeWidth - 2);
	// One image's rows: a graphics marker when the terminal draws images in
	// the viewport, else half-block art, then the caption. Pasted images,
	// shown media, and image reads share it.
	const renderImage = (
		hash: string | null,
		label: React.ReactNode,
		key: string,
		captionTruncate = false,
	): React.ReactElement => {
		const graphics = hash ? getImageGraphics(hash) : undefined;
		const preview = hash ? getImagePreview(hash) : undefined;
		const placed = inlineImageMarkers && hash && graphics ? graphics : undefined;
		return (
			<Box key={key} flexDirection="column">
				{placed && hash ? (
					<Box flexDirection="column" height={placed.rows}>
						<Text>{imageMarker(hash)}</Text>
					</Box>
				) : (
					preview?.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: preview lines are immutable per render
						<Text key={i}>{line}</Text>
					))
				)}
				<Text dimColor wrap={captionTruncate ? "truncate-end" : "wrap"}>
					{label}
				</Text>
			</Box>
		);
	};
	// Cells one image occupies: its graphics box or half-block art, at least
	// as wide as its caption.
	const imageCellWidth = (hash: string | null, labelWidth: number): number => {
		const graphics = hash ? getImageGraphics(hash) : undefined;
		if (inlineImageMarkers && hash && graphics) return Math.max(graphics.cols, labelWidth);
		const preview = hash ? getImagePreview(hash) : undefined;
		const art = (preview ?? []).reduce((w, line) => Math.max(w, Bun.stringWidth(line)), 0);
		return Math.max(art, labelWidth);
	};
	type GalleryEntry = {
		hash: string | null;
		label: React.ReactNode;
		labelWidth: number;
		key: string;
	};
	// Several images in one message (#627): side by side while the row fits
	// the stripe, wrapping to the next row otherwise — a narrow terminal
	// stacks them one per row. Each graphics marker lands at its own column,
	// so kitty/iTerm2 placements (and #509 crops) work per image.
	const renderGallery = (entries: GalleryEntry[], key: string): React.ReactElement | null => {
		if (entries.length === 0) return null;
		if (entries.length === 1) {
			const only = entries[0];
			return renderImage(only.hash, only.label, only.key);
		}
		const widths = entries.map((e) =>
			Math.max(1, Math.min(contentWidth, imageCellWidth(e.hash, Math.min(e.labelWidth, 32)))),
		);
		const rows = layoutImageRows(widths, contentWidth);
		return (
			<Box key={key} flexDirection="column">
				{rows.map((row, ri) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: gallery rows are positional per render
					<Box key={ri} flexDirection="row">
						{row.map((index, pos) => (
							<Box
								key={entries[index].key}
								width={widths[index]}
								flexShrink={0}
								marginLeft={pos === 0 ? 0 : IMAGE_GALLERY_GAP}
								flexDirection="column"
							>
								{renderImage(
									entries[index].hash,
									entries[index].label,
									`${entries[index].key}-i`,
									true,
								)}
							</Box>
						))}
					</Box>
				))}
			</Box>
		);
	};
	// Media the agent showed with this reply (#458), after the reply text.
	// Images draw once ChatView has fetched them; everything else (and an image
	// still loading or not a PNG) is a label linked to its URL.
	const renderShownMedia = (): React.ReactElement | null => {
		const items = inlineMediaForMessage(message);
		if (items.length === 0) return null;
		return renderGallery(
			items.map((item, index) => {
				const load = item.file_id ? getInlineMediaLoad(item.file_id) : undefined;
				const href = inlineMediaUrl(item, mediaBaseUrl);
				const base = inlineMediaLabel(item);
				const suffix = item.kind === "image" && load?.status === "loading" ? " loading…" : "";
				const label = href ? osc8Link(href, base) : base;
				const hash = item.kind === "image" && load?.status === "ready" ? load.hash : null;
				return {
					hash,
					label: (
						<>
							{label}
							{suffix}
						</>
					),
					labelWidth: Bun.stringWidth(`${base}${suffix}`),
					key: `m-${index}`,
				};
			}),
			"shown-media",
		);
	};
	// Images an image read returned (#627): `file_ref` blocks in the result,
	// fetched out of band by ChatView like shown media.
	const renderResultImages = (): React.ReactElement | null => {
		const images = toolResultImages(message);
		if (images.length === 0) return null;
		return (
			<Box flexDirection="column" paddingLeft={2}>
				{renderGallery(
					images.map((image, index) => {
						const load = getInlineMediaLoad(image.file_id);
						const hash = load?.status === "ready" ? load.hash : null;
						const suffix =
							load === undefined || load.status === "loading"
								? " loading…"
								: load.status === "failed"
									? " unavailable"
									: "";
						const caption = `${imageCaption(stripTerminalControlSequences(image.label), index, images.length)}${suffix}`;
						return {
							hash,
							label: caption,
							labelWidth: Bun.stringWidth(caption),
							key: `r-${index}`,
						};
					}),
					"result-images",
				)}
			</Box>
		);
	};
	// Helper to render content with markdown support
	const renderContent = (content: string | ContentBlock[]): React.ReactElement => {
		if (typeof content === "string") {
			return <Markdown text={stripTerminalControlSequences(content)} width={contentWidth} />;
		}

		// ContentBlock array — render text and image blocks in order. Image
		// previews come from the session-local cache keyed by the pv: hash in
		// the block description (stamped at paste time; survives the server's
		// base64→file_ref rewrite). The preview lines are half-block art —
		// pure SGR color runs, one physical row per line, so they render as
		// ordinary Text rows (the ghost-card invariant holds by construction).
		// Foreign images (other sessions/hosts) miss the cache and render as
		// a dim placeholder instead — their bytes were never on this clipboard.
		// Adjacent images group into one gallery row (#627).
		const parts: React.ReactNode[] = [];
		let textRun: string[] = [];
		let imageRun: GalleryEntry[] = [];
		let key = 0;
		const flushText = () => {
			if (textRun.length === 0) return;
			parts.push(<Markdown key={`t-${key++}`} text={textRun.join("\n\n")} width={contentWidth} />);
			textRun = [];
		};
		const flushImages = () => {
			if (imageRun.length === 0) return;
			const run = imageRun;
			imageRun = [];
			parts.push(
				renderGallery(
					run.map((entry, index) => {
						const caption =
							run.length > 1
								? imageCaption(String(entry.label), index, run.length)
								: `[${String(entry.label)}]`;
						return { ...entry, label: caption, labelWidth: Bun.stringWidth(caption) };
					}),
					`g-${key++}`,
				),
			);
		};
		for (const block of content) {
			if (block.type === "text") {
				flushImages();
				textRun.push(stripTerminalControlSequences((block as { type: "text"; text: string }).text));
			} else if (block.type === "image") {
				flushText();
				const { label, hash } = parseImageDescription(
					(block as { type: "image"; description?: string }).description,
				);
				imageRun.push({ hash, label, labelWidth: 0, key: `i-${key++}` });
			}
		}
		flushText();
		flushImages();
		if (parts.length === 0) {
			return <Text dimColor>[Non-text content]</Text>;
		}
		return <Box flexDirection="column">{parts}</Box>;
	};
	// A media-only reply stores a `[showed: …]` marker for replay (#458);
	// renderShownMedia already shows those items, so the marker text is dropped.
	const renderAssistantBody = (
		content: string | ContentBlock[],
		shown: ReturnType<typeof inlineMediaForMessage>,
	): React.ReactElement | null => {
		if (shown.length === 0) return renderContent(content);
		if (typeof content === "string") {
			return isInlineMediaReplyMarker(content, shown) ? null : renderContent(content);
		}
		const visible = content.filter(
			(block) => !(block.type === "text" && isInlineMediaReplyMarker(block.text, shown)),
		);
		return visible.length === 0 ? null : renderContent(visible);
	};
	// Committed groups have no block IDs. Use the content plus its occurrence
	// among identical groups so repeated prose or reasoning still gets unique keys.
	const contentKeys = () => {
		const occurrences = new Map<string, number>();
		return (kind: string, content: string) => {
			const fingerprint = `${kind}-${Bun.hash(content)}`;
			const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
			occurrences.set(fingerprint, occurrence);
			return `${fingerprint}-${occurrence}`;
		};
	};
	const renderThinkingCards = (runs: string[], spaceAfter: boolean): React.ReactNode => {
		const keyFor = contentKeys();
		return runs.map((run, i) => (
			<Box
				key={keyFor("thinking", run)}
				flexDirection="column"
				marginBottom={spaceAfter || i < runs.length - 1 ? 1 : 0}
			>
				<ThinkingCard text={run} width={contentWidth} inspectable={!untruncated} />
			</Box>
		));
	};
	// Keep prose between contiguous reasoning runs in block order.
	const renderAssistantSegments = (content: string | ContentBlock[]): React.ReactNode => {
		const shown = inlineMediaForMessage(message);
		if (typeof content === "string") return renderAssistantBody(content, shown);
		const segments = segmentThinking(content);
		if (!segments.some((s) => s.kind === "thinking")) return renderAssistantBody(content, shown);
		const out: React.ReactNode[] = [];
		let run: ContentBlock[] = [];
		const groups: Array<
			{ kind: "thinking"; text: string } | { kind: "blocks"; blocks: ContentBlock[] }
		> = [];
		for (const s of segments) {
			if (s.kind === "block") {
				run.push(s.block);
				continue;
			}
			if (run.length > 0) groups.push({ kind: "blocks", blocks: run });
			run = [];
			groups.push({ kind: "thinking", text: s.text });
		}
		if (run.length > 0) groups.push({ kind: "blocks", blocks: run });
		const keyFor = contentKeys();
		groups.forEach((g, i) => {
			const last = i === groups.length - 1;
			if (g.kind === "thinking") {
				out.push(
					<Box key={keyFor(g.kind, g.text)} flexDirection="column" marginBottom={last ? 0 : 1}>
						<ThinkingCard text={g.text} width={contentWidth} inspectable={!untruncated} />
					</Box>,
				);
				return;
			}
			const body = renderAssistantBody(g.blocks, shown);
			if (body)
				out.push(
					<Box
						key={keyFor(g.kind, JSON.stringify(g.blocks))}
						flexDirection="column"
						marginBottom={last ? 0 : 1}
					>
						{body}
					</Box>,
				);
		});
		return out;
	};

	const parsedContent =
		message.role === "assistant" || message.role === "user"
			? parseConversationContent<ContentBlock>(message.content)
			: parseMessageContent<ContentBlock>(message.content);

	// Render based on role
	if (message.role === "user") {
		// Optimistic placeholder (#88): the user's message is echoed locally
		// before the server persists + broadcasts it. Render dimmed with a
		// "sending…" cue so it reads as in-flight, not yet committed.
		const isPending = message.id === PENDING_USER_MESSAGE_ID;
		const senderLabel =
			resolveUserMessageSender({ metadata: message.metadata, userDisplayName, agentName }).name ??
			"you";
		return (
			<StripeBox color={isPending ? tokens.pendingStripe : tokens.userStripe} width={stripeWidth}>
				<Text bold color={isPending ? tokens.pendingStripe : tokens.userStripe}>
					{senderLabel}
					{isPending ? <Text dimColor> · sending…</Text> : null}
				</Text>
				{isPending ? (
					<Text dimColor>
						{typeof parsedContent === "string" ? stripTerminalControlSequences(parsedContent) : ""}
					</Text>
				) : (
					renderContent(parsedContent)
				)}
			</StripeBox>
		);
	}

	if (message.role === "assistant") {
		let cacheUsage: { read: number; write: number } | null = null;
		try {
			const metadata = JSON.parse(message.metadata ?? "null") as {
				cache_usage?: { read?: unknown; write?: unknown };
			} | null;
			const read = metadata?.cache_usage?.read;
			const write = metadata?.cache_usage?.write;
			if (typeof read === "number" && typeof write === "number" && (read > 0 || write > 0)) {
				cacheUsage = { read, write };
			}
		} catch {
			// Malformed metadata is not card content.
		}
		const cacheFragment = cacheUsage
			? `cache ${formatCompactCount(cacheUsage.read)} r / ${formatCompactCount(cacheUsage.write)} w`
			: null;
		const provenance = readMessageProvenance(message.metadata);
		const provenanceText = provenance ? formatMessageProvenance(provenance) : null;
		return (
			<StripeBox color={tokens.agentStripe} width={stripeWidth}>
				<Text>
					<Text bold color={tokens.agentStripe}>
						{assistantLabel}
					</Text>
					{activitySummary ? <Text dimColor> · {activitySummary}</Text> : null}
					{cacheFragment ? <Text dimColor> · {cacheFragment}</Text> : null}
				</Text>
				{provenanceText ? (
					<Text color={tokens.warningNotice} wrap="truncate-end">
						↻ {provenanceText}
					</Text>
				) : null}
				{renderAssistantSegments(parsedContent)}
				{renderShownMedia()}
			</StripeBox>
		);
	}

	if (message.role === "tool_call") {
		// Parse tool_use blocks + inline assistant text via the shared analyzer
		// (ChatView uses the same one for margin layout, so suppression stays in
		// lockstep). Two kinds of use don't get ⏵ rows here: compact read/search
		// (one line on the result carries the invocation) and parallel groups
		// (each request row renders atop its own result so pairs read adjacently).
		const { toolUses, inlineText, thinking, suppressed } = analyzeToolCallContent(message.content);
		if (suppressed) {
			// Nothing to commit: all-compact or parallel with no inline text. The
			// dynamic in-flight card covers the running state; the result rows
			// carry the invocations.
			// biome-ignore lint/complexity/noUselessFragments: an empty element keeps the committed-block return type uniform
			return <></>;
		}
		const toolUseBlocks =
			toolUses.length > 1
				? []
				: toolUses.filter(
						(b) =>
							!isCompactToolName(b.name) && b.name !== "yard" && classifyTool(b.name) !== "shell",
					);

		if (toolUses.length > 0) {
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					{renderThinkingCards(thinking, inlineText !== "" || toolUseBlocks.length > 0)}
					{inlineText && (
						<Box flexDirection="column" marginBottom={toolUseBlocks.length > 0 ? 1 : 0}>
							<Text bold color={tokens.agentStripe}>
								{assistantLabel}
							</Text>
							<Markdown text={inlineText} width={contentWidth} />
						</Box>
					)}
					{toolUseBlocks.map((block, idx) => (
						<ToolCallRow
							// biome-ignore lint/suspicious/noArrayIndexKey: tool_use blocks are immutable per render
							key={idx}
							block={block}
							cwd={cwd}
							width={Math.max(10, stripeWidth - 2)}
							targetHost={readToolTargetHost(message.metadata)}
							localHost={localHostName}
						/>
					))}
				</StripeBox>
			);
		}

		return (
			<StripeBox color={tokens.agentStripe} width={stripeWidth}>
				<Text>
					<Text color={tokens.toolRequestMarker}>⏵ </Text>
					<ToolNameText name={displayToolName(message.tool_name || "tool")} local={false} />
					<Text dimColor>: {stripTerminalControlSequences(message.content)}</Text>
				</Text>
			</StripeBox>
		);
	}

	if (message.role === "tool_result") {
		const filteredContent = withoutBoundlessProvenance(parsedContent);
		// The dispatch layer appends `[duration: N.NNNs]` to every result (#534):
		// it feeds the duration fragment instead of leaking as a body line.
		const rawLines = textContentLines(filteredContent);
		const durationSplit = splitToolDurationText(rawLines.join("\n"));
		const markerMs = durationSplit.durationMs;
		const allLines = markerMs === null ? rawLines : textContentLines(durationSplit.text);
		const fullText = allLines.join("\n");
		// The inspector pane (#625) re-renders a result untruncated.
		const maxBodyRows = untruncated ? Number.POSITIVE_INFINITY : TOOL_RESULT_MAX_LINES;
		if (resolvedToolName === "aux") {
			const clipped = clipToolResultSourceLines(allLines, maxBodyRows);
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					<Box flexDirection="column" paddingLeft={2}>
						<Text>
							<Text color={tokens.successIndicator} bold>
								✓
							</Text>{" "}
							<ToolNameText name="aux" local={false} />
						</Text>
						<Markdown text={clipped.text} width={Math.max(10, contentWidth - 2)} />
					</Box>
				</StripeBox>
			);
		}

		// MCP OAuth consent notice (R-MO27a): a settled `auth_challenge_raised`
		// result renders as a distinct consent NOTICE — visually shaped like a
		// client-tool confirmation, but mechanically just a rendered tool result.
		// Nothing blocks: the call already settled (R-MO14), the thread stays
		// usable, and this block only surfaces the resolution affordances. The
		// notice keys off the formatter's text shape (parseAuthChallengeNotice).
		const authNotice = parseAuthChallengeNotice(fullText);
		if (authNotice) {
			return (
				<StripeBox color={tokens.systemStripe} width={stripeWidth}>
					<Box flexDirection="column" paddingLeft={2}>
						<Text bold color={tokens.systemStripe}>
							🔐 authorization required
						</Text>
						<Text>
							<Text dimColor>server: </Text>
							<Text bold>{authNotice.serverName}</Text>
						</Text>
						<Text>
							<Text dimColor>{authNotice.scopeLine}</Text>
						</Text>
						{authNotice.failureLine ? (
							<Text color={tokens.failureIndicator}>{authNotice.failureLine}</Text>
						) : null}
						<Text>
							<Text dimColor>challenge: </Text>
							<Text>{authNotice.challengeId}</Text>
						</Text>
						<Box marginTop={1} flexDirection="column">
							<Text>
								<Text color={tokens.toolRequestMarker}>{"  • "}</Text>
								<Text>{`bound login --challenge ${authNotice.challengeId}`}</Text>
							</Text>
							<Text>
								<Text color={tokens.toolRequestMarker}>{"  • "}</Text>
								<Text dimColor>or open the consent card in the web UI</Text>
							</Text>
							<Text dimColor>{"  This thread is woken when the challenge resolves."}</Text>
						</Box>
					</Box>
				</StripeBox>
			);
		}

		// Echo the tool name on the result line so the parent tool_call is
		// visually re-anchored (especially helpful when results scroll past
		// the call header in long output).
		const isError = message.exit_code != null && message.exit_code !== 0;
		const indicator = isError ? "✗" : "✓";
		const indicatorColor = isError ? tokens.failureIndicator : tokens.successIndicator;
		// Render the tool NAME resolved upstream (e.g. "read"), never
		// `message.tool_name` — on tool_result rows that column holds the opaque
		// tool_use_id, which is noise in the TUI. When the name can't be resolved
		// (orphan result), show no label rather than echo the id.
		const toolName = resolvedToolName ? displayToolName(resolvedToolName) : null;
		// #215/#627: collapsed one-line results are the invocation's whole
		// committed footprint when the ⏵ call row is suppressed (compact tools)
		// or reduced to a status line (edit/write), so they re-carry the explicit
		// target badge (`bms`, or a satellite host) — same resolver as ToolCallRow.
		const resultTargetHost =
			readToolTargetHost(message.metadata) ?? readToolInputTarget(toolInput ?? undefined);
		const resultBadge = toolTargetBadge(resolvedToolName, {
			targetHost: resultTargetHost,
			localHost: localHostName,
		});
		const resultLocal = isLocalToolCall(resolvedToolName, {
			targetHost: resultTargetHost,
			localHost: localHostName,
		});
		const nameNode = toolName ? (
			<>
				{" "}
				<ToolNameText name={toolName} local={resultLocal} />
			</>
		) : null;
		const resultSandboxed = resolvedToolName?.startsWith("bms_") ?? false;
		const badgeNode = <TargetBadge badge={resultBadge} leading />;
		const requestRow =
			showRequest && resolvedToolName ? (
				<ToolCallRow
					block={{ name: resolvedToolName, input: toolInput ?? {} }}
					cwd={cwd}
					width={Math.max(10, stripeWidth - 2)}
					targetHost={resultTargetHost}
					localHost={localHostName}
				/>
			) : null;
		// Offloaded/clipped results offer the inspector pane (#625).
		const inspectSuffix = untruncated ? "" : ` · ${INSPECT_HINT}`;

		// Tool-guard verdicts (#581): a guard (db-guard, shell complexity, …)
		// refused the call before it ran. Every guard renders through this one
		// block — a ⛔ header naming the guard and action, the summary, and dimmed
		// guidance — so a guard refusal never reads like a raw tool error.
		const guardVerdict = parseToolGuard(fullText);
		if (guardVerdict) {
			const guardColor =
				guardVerdict.action === "blocked" ? tokens.failureIndicator : tokens.warningNotice;
			return (
				<StripeBox color={guardColor} width={stripeWidth}>
					<Text wrap="wrap">
						<Text color={guardColor} bold>
							{guardVerdict.action === "blocked" ? "⛔" : "▲"}
						</Text>
						{nameNode}
						<Text color={guardColor}> guard: {toolGuardLabel(guardVerdict)}</Text>
					</Text>
					<Box flexDirection="column" paddingLeft={2}>
						<Text wrap="wrap">{tildifyText(guardVerdict.summary)}</Text>
						{(guardVerdict.detail ?? []).map((line, idx) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: guard detail lines are immutable per render
							<Text key={idx} dimColor wrap="wrap">
								{line}
							</Text>
						))}
					</Box>
				</StripeBox>
			);
		}

		// Wall-clock duration: result commit-time minus call commit-time. Both
		// ISO timestamps are frozen by the time this row renders, so the
		// fragment is stable. Only slow calls render it — the spinner
		// covers live elapsed; this carries "where the turn's time went" into
		// scrollback without annotating every fast call.
		const durationMs =
			markerMs ??
			(callCreatedAt ? Date.parse(message.created_at) - Date.parse(callCreatedAt) : Number.NaN);
		const slow = Number.isFinite(durationMs) && durationMs >= SLOW_TOOL_MS;
		// Exit codes carry diagnostic signal beyond the ✗ itself — 127 is
		// command-not-found, 124 a timeout, 2 usage error. The generic `exit 1`
		// stays quiet; it adds nothing over the indicator.
		const showExit = isError && message.exit_code != null && message.exit_code !== 1;

		// Shell results (#534): the ✗/✓, tool, highlighted command, exit code
		// and slow duration share the FIRST line (the ⏵ call row is suppressed
		// upstream, as for compact tools); the body shows stdout directly and
		// labels stderr only when the command wrote to it. Offloaded output (#579)
		// keeps the same header and swaps the body for the muted offload facts.
		const offloadStub = parseOffloadStub(fullText);
		if (resolvedToolName && classifyTool(resolvedToolName) === "shell") {
			const shell = offloadStub ? null : parseShellOutput(fullText);
			const shellLang = shellLangForTool(resolvedToolName);
			const command =
				typeof toolInput?.command === "string"
					? expandTabs(toolInput.command).replace(/\s+$/, "")
					: "";
			const safeCommand = stripTerminalControlSequences(command);
			const commandLines = safeCommand === "" ? [] : safeCommand.split("\n");
			// Tokenize the command as ONE block: heredoc bodies and here-strings
			// only highlight as strings when the grammar carries state across lines.
			const commandTokens = safeCommand === "" ? [] : highlightCodeLines(safeCommand, shellLang);
			// StripeBox border + padding (2) and the body's paddingLeft (2).
			const shellBodyWidth = Math.max(10, stripeWidth - 4);
			type ShellRow = { text: string; tone: "note" | "guard" | "out" | "label" | "err" };
			const toRows = (text: string, tone: ShellRow["tone"]): ShellRow[] =>
				text === ""
					? []
					: wrapLinesAtWidth(
							text.split("\n").map((l) => expandTabs(tildifyText(l))),
							shellBodyWidth,
						).map((row) => ({ text: row, tone }));
			const bodyRows: ShellRow[] =
				shell === null
					? [
							{
								text: `output offloaded · ${offloadStub?.chars ?? "?"} chars${offloadStub?.path ? inspectSuffix : ""}`,
								tone: "note",
							},
							...(offloadStub?.path ? toRows(`→ ${offloadStub.path}`, "note") : []),
						]
					: [
							...shell.guards.flatMap((g) =>
								toRows(`▲ guard: ${toolGuardLabel(g)} — ${g.summary}`, "guard"),
							),
							...toRows(shell.notes, "note"),
							...toRows(shell.stdout, "out"),
							...(shell.stderr ? [{ text: "stderr", tone: "label" as const }] : []),
							...toRows(shell.stderr, "err"),
						];
			const clipped = bodyRows.length > maxBodyRows;
			const omitted = bodyRows.length - TOOL_RESULT_HEAD_ROWS - TOOL_RESULT_TAIL_ROWS;
			const shownRows: (ShellRow | null)[] = clipped
				? [
						...bodyRows.slice(0, TOOL_RESULT_HEAD_ROWS),
						null,
						...bodyRows.slice(bodyRows.length - TOOL_RESULT_TAIL_ROWS),
					]
				: bodyRows;
			const renderShellRow = (row: ShellRow | null, idx: number): React.ReactElement => {
				if (row === null) {
					return (
						<Text key={idx} dimColor>
							… {omitted} more {omitted === 1 ? "line" : "lines"}
							{inspectSuffix}
						</Text>
					);
				}
				if (row.tone === "err" && isError) {
					return (
						<Text key={idx} color={tokens.failureIndicator}>
							{row.text}
						</Text>
					);
				}
				if (row.tone === "guard") {
					return (
						<Text key={idx} color={tokens.warningNotice}>
							{row.text}
						</Text>
					);
				}
				return (
					<Text key={idx} dimColor={row.tone !== "out"} bold={row.tone === "label"}>
						{row.text}
					</Text>
				);
			};
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					<Text wrap="wrap">
						<Text color={indicatorColor} bold>
							{indicator}
						</Text>
						{badgeNode}
						{/* #572: the tool name is chrome; the command is the content. */}
						{nameNode}
						{commandLines[0] ? (
							<HighlightedWrappedLine
								line={commandLines[0]}
								tokens={commandTokens[0]}
								lang={shellLang}
								firstPrefix=" "
							/>
						) : null}
						{showExit && message.exit_code != null ? (
							<Text color={tokens.failureIndicator}>
								{" "}
								· exit {message.exit_code}
								{exitCodeHint(message.exit_code) ? ` (${exitCodeHint(message.exit_code)})` : ""}
							</Text>
						) : null}
						{slow ? <DurationFragment ms={durationMs} /> : null}
					</Text>
					{commandLines.length > 1 || shownRows.length > 0 ? (
						<Box flexDirection="column" paddingLeft={2}>
							{commandLines.slice(1).map((line, idx) => (
								<HighlightedWrappedLine
									// biome-ignore lint/suspicious/noArrayIndexKey: command lines are immutable per render
									key={`c${idx}`}
									line={line}
									tokens={commandTokens[idx + 1]}
									lang={shellLang}
									width={shellBodyWidth}
									// #572: continuation lines (heredoc bodies, long pipelines) are
									// secondary to the header line that anchors the invocation.
									dim
								/>
							))}
							{shownRows.map(renderShellRow)}
						</Box>
					) : null}
				</StripeBox>
			);
		}

		// `boundless_processes` list (#571): an aligned PID / ELAPSED / command
		// table instead of the JSON body the agent reads. Session descendants
		// carry a badge; column chrome stays muted.
		const processList =
			resolvedToolName === "boundless_processes" && !isError ? parseProcessList(fullText) : null;
		if (processList) {
			const table = formatProcessTable(processList, Math.max(10, stripeWidth - 4));
			const shown = table.lines.slice(0, maxBodyRows);
			const hidden = table.lines.length - shown.length;
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					<Box flexDirection="column" paddingLeft={2}>
						<Text wrap="wrap">
							<Text color={indicatorColor} bold>
								{indicator}
							</Text>
							{nameNode}
							<Text dimColor> · </Text>
							<Text>{summarizeProcessList(processList)}</Text>
							{slow ? <DurationFragment ms={durationMs} /> : null}
						</Text>
						{shown.length > 0 ? (
							<Text dimColor>
								{table.header.pid} {table.header.elapsed} {"  "}
								{table.header.command}
							</Text>
						) : null}
						{shown.map((row, idx) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: rows are immutable per render
							<Text key={idx}>
								<Text dimColor>
									{row.pid} {row.elapsed}{" "}
								</Text>
								{row.descendant ? (
									<Text color={tokens.activeAnnotation}>{PROCESS_SESSION_BADGE} </Text>
								) : (
									<Text>{"  "}</Text>
								)}
								<Text>{row.command}</Text>
							</Text>
						))}
						{hidden > 0 ? (
							<Text dimColor>
								… {hidden} more {hidden === 1 ? "process" : "processes"}
							</Text>
						) : null}
					</Box>
				</StripeBox>
			);
		}

		// Built-in `memory` / `task` / `advisory` results (#624): a summary on
		// the header and one muted-chrome row per entry instead of the raw text.
		const structured =
			resolvedToolName && isStructuredResultTool(resolvedToolName) && !isError
				? parseStructuredToolResult(resolvedToolName, fullText)
				: null;
		if (structured) {
			const limit = untruncated ? structured.items.length : STRUCTURED_RESULT_MAX_ITEMS;
			const shownItems = structured.items.slice(0, limit);
			const hiddenItems = structured.items.length - shownItems.length;
			// StripeBox (2) + body paddingLeft (2) + row indent (2).
			const itemWidth = Math.max(10, stripeWidth - 6);
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					{requestRow}
					<Box flexDirection="column" paddingLeft={2}>
						<Text wrap="wrap">
							<Text color={indicatorColor} bold>
								{indicator}
							</Text>
							{badgeNode}
							{nameNode}
							<Text dimColor> · </Text>
							<Text>{tildifyText(structured.summary)}</Text>
							{slow ? <DurationFragment ms={durationMs} /> : null}
						</Text>
						{shownItems.map((item, idx) => {
							const indent = "  ".repeat(Math.min(3, item.depth ?? 0));
							const head = clipCells(`${indent}${item.primary}`, itemWidth);
							const room = itemWidth - Bun.stringWidth(head);
							const meta = item.meta && room > 4 ? clipCells(` · ${item.meta}`, room) : "";
							const detail = item.detail
								? clipCells(item.detail, Math.max(4, itemWidth - indent.length - 2))
								: "";
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: result items are immutable per render
								<Box key={idx} flexDirection="column">
									<Text wrap="truncate-end">
										{"  "}
										{head}
										<Text dimColor>{meta}</Text>
									</Text>
									{detail ? (
										<Text dimColor wrap="truncate-end">
											{"    "}
											{indent}
											{detail}
										</Text>
									) : null}
								</Box>
							);
						})}
						{hiddenItems > 0 ? (
							<Text dimColor>
								{"  "}… {hiddenItems} more
								{inspectSuffix}
							</Text>
						) : null}
					</Box>
				</StripeBox>
			);
		}

		// Compact read/search/query results render as ONE line per invocation: the
		// ⏵ call row was suppressed upstream, so this line is the invocation's
		// whole committed footprint — target plus a useful volume summary instead
		// of a body preview. Query results add an aligned table excerpt and image
		// reads their previews below it (#624, #627). Errors skip this branch and
		// keep the full rendering below so failures stay visible.
		if (resolvedToolName && isCompactToolName(resolvedToolName) && !isError) {
			const isSearch = classifyTool(resolvedToolName) === "search";
			const isQuery = classifyTool(resolvedToolName) === "query";
			const lineCount = `${allLines.length} ${allLines.length === 1 ? "line" : "lines"}`;
			const target = isSearch
				? typeof toolInput?.pattern === "string"
					? toolInput.pattern
					: tildifyText(allLines[0] ?? "")
				: isQuery
					? typeof toolInput?.sql === "string"
						? flattenSql(toolInput.sql)
						: "query"
					: filePath
						? resultSandboxed
							? filePath
							: tildifyPath(filePath)
						: tildifyText(allLines[0] ?? "");
			// Read targets are file paths → clickable file:// links (host files
			// only). Search patterns and SQL statements are plain text.
			const linkedTarget =
				!isSearch && !isQuery && filePath && !resultSandboxed
					? linkifyPath(target, filePath, cwd)
					: target;
			const summary = isSearch
				? (parseSearchSummary(allLines[allLines.length - 1] ?? "") ?? lineCount)
				: isQuery
					? parseQuerySummary(allLines)
					: lineCount;
			const queryTable = isQuery ? parseQueryTable(allLines) : null;
			const table =
				queryTable && queryTable.rows.length > 0
					? formatQueryTable(
							queryTable,
							Math.max(10, stripeWidth - 4),
							untruncated ? queryTable.rows.length : QUERY_TABLE_MAX_ROWS,
						)
					: null;
			const tableMore = table
				? [
						table.hidden > 0 ? `${table.hidden} more ${table.hidden === 1 ? "row" : "rows"}` : "",
						table.hiddenColumns > 0
							? `${table.hiddenColumns} more ${table.hiddenColumns === 1 ? "column" : "columns"}`
							: "",
					]
						.filter(Boolean)
						.join(" · ")
				: "";
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					{/* No paddingLeft: this line IS the invocation (the ⏵ call row
					    was suppressed), so it sits at ⏵-column depth — indenting it
					    like a result body made it read as an orphaned extra result
					    of whatever call rendered above it. */}
					<Box>
						<Text wrap="wrap">
							<Text color={indicatorColor} bold>
								{indicator}
							</Text>
							{badgeNode}
							{nameNode}
							{isQuery && typeof toolInput?.sql === "string" ? (
								// #463: the query tool's argument is always SQL — highlight it.
								<HighlightedWrappedLine line={target} lang="sql" firstPrefix=" " />
							) : (
								<Text> {linkedTarget}</Text>
							)}
							<Text dimColor> · {summary}</Text>
							{table ? <Text dimColor>{inspectSuffix}</Text> : null}
							{slow ? <DurationFragment ms={durationMs} /> : null}
						</Text>
					</Box>
					{table ? (
						<Box flexDirection="column" paddingLeft={2}>
							<Text dimColor bold wrap="truncate-end">
								{table.header}
							</Text>
							{table.rows.map((row, idx) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: table rows are immutable per render
								<Text key={idx} wrap="truncate-end">
									{row}
								</Text>
							))}
							{tableMore ? <Text dimColor>… {tableMore}</Text> : null}
						</Box>
					) : null}
					{renderResultImages()}
				</StripeBox>
			);
		}

		// Edit/write results collapse to one status line: the ⏵ call row
		// already rendered the full diff / content preview, so the result body
		// ("Edited path: applied N edits / New content …") repeats what's
		// already on screen. One line closes the request/result pair. Errors
		// skip this branch and keep the full rendering below.
		if (
			resolvedToolName &&
			(classifyTool(resolvedToolName) === "edit" || classifyTool(resolvedToolName) === "write") &&
			!isError
		) {
			const isEdit = classifyTool(resolvedToolName) === "edit";
			const editCount = Array.isArray(toolInput?.edits) ? toolInput.edits.length : null;
			const hashEdits = isEdit ? asHashlineEdits(toolInput?.edits) : [];
			const editPath = toolTargetPath(toolInput) ?? filePath;
			const diffStat =
				hashEdits.length > 0 ? measureEditDiff(editPath, hashEdits, cwd, !resultSandboxed) : null;
			const writeLines =
				typeof toolInput?.content === "string"
					? toolInput.content.length === 0
						? 0
						: toolInput.content.split("\n").length
					: null;
			const summary = isEdit
				? editCount != null
					? `${editCount} ${editCount === 1 ? "edit" : "edits"} applied`
					: "applied"
				: writeLines != null
					? `${writeLines} ${writeLines === 1 ? "line" : "lines"} written`
					: "written";
			const target = filePath
				? (filePath.split("/").pop() ?? tildifyPath(filePath))
				: tildifyText(allLines[0] ?? "");
			const linkedTarget =
				filePath && !resultSandboxed ? linkifyPath(target, filePath, cwd) : target;
			return (
				<StripeBox color={tokens.agentStripe} width={stripeWidth}>
					{/* Parallel groups: the call's listing is suppressed, so the
					    diff/preview rides here with the request row — without it the
					    change content would never commit at all. */}
					{requestRow}
					<Box paddingLeft={2}>
						<Text wrap="wrap">
							<Text color={indicatorColor} bold>
								{indicator}
							</Text>
							{badgeNode}
							{nameNode}
							<Text dimColor> · </Text>
							<Text>{linkedTarget}</Text>
							<Text dimColor> · {summary}</Text>
							{diffStat ? (
								<>
									<Text dimColor> · </Text>
									<Text color={tokens.diffAdded}>+{diffStat.added}</Text>
									<Text color={tokens.diffRemoved}>
										{" "}
										−{diffStat.measured ? "" : "~"}
										{diffStat.removed}
									</Text>
								</>
							) : null}
							{slow ? <DurationFragment ms={durationMs} /> : null}
						</Text>
					</Box>
				</StripeBox>
			);
		}

		// When this tool_result is for a tool that operated on a file (read,
		// most importantly), the file path is resolved upstream via the
		// tool_use_id correlation map. Use it to:
		//   1. Show a meaningful header label — basename, not the first line of
		//      content (which would otherwise smush the file body into the row
		//      that already carries the indicator + tool name).
		//   2. Detect language for per-line syntax highlighting via the shared
		//      shiki singleton.
		// Errors won't have line-numbered output, so the regex check below
		// gracefully degrades to plain text rendering.
		const lang = !isError ? langFromPath(filePath) : undefined;
		const baseName = filePath ? (filePath.split("/").pop() ?? null) : null;
		// Offloaded results: everything after the marker line is usage coaching
		// for the AGENT ("Use bash to read or filter it…"), not information for
		// the operator. Keep the three facts a human needs — offloaded, how
		// big, where — and drop the rest.
		let offload: { label: string; lines: string[] } | null = null;
		if (!baseName && !isError && offloadStub) {
			offload = {
				label: `output offloaded · ${offloadStub.chars} chars`,
				lines: offloadStub.path ? [`→ ${offloadStub.path}`] : [],
			};
		}
		// JSON-shaped results (MCP/remote tools usually return one JSON blob):
		// pretty-print so body truncation operates on meaningful lines instead
		// of soft-wrapped fragments of a single giant line, and summarize the
		// shape in the header instead of echoing the blob itself.
		let jsonShape: { label: string; lines: string[] } | null = null;
		if (!baseName && !offload && !isError) {
			const trimmed = fullText.trim();
			if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
				try {
					const parsed: unknown = JSON.parse(trimmed);
					if (parsed !== null && typeof parsed === "object") {
						const label = Array.isArray(parsed)
							? `JSON array · ${parsed.length} ${parsed.length === 1 ? "item" : "items"}`
							: `JSON object · ${Object.keys(parsed).length} ${
									Object.keys(parsed).length === 1 ? "key" : "keys"
								}`;
						jsonShape = { label, lines: JSON.stringify(parsed, null, 2).split("\n") };
					}
				} catch {
					// Not valid JSON — fall through to plain rendering.
				}
			}
		}
		const headerLabel =
			baseName ?? offload?.label ?? jsonShape?.label ?? tildifyText(allLines[0] ?? "");
		const rawBodyLines = (
			offload?.lines ??
			jsonShape?.lines ??
			(baseName ? allLines : allLines.slice(1))
		).map(tildifyText);

		// Pre-wrap body lines at the measured visual width when there is no
		// syntax highlighting active. Two regressions fall out of leaving Ink
		// to wrap arbitrarily-long body lines on its own:
		//   - Issue #74: a single 50,000-char line counts as one logical line
		//     and slips past the line-count truncation, blowing out the
		//     terminal at render time.
		//   - Issue #75: Ink Text inside a borderLeft Box drops the left
		//     stripe on the first wrapped continuation when an unbreakable
		//     string is one codepoint over the available width.
		// Pre-wrapping fixes both: every visual row is a separate Text of
		// known length, so Ink never wraps mid-string and truncation can
		// count visual rows. Width budget = stripeWidth − (StripeBox
		// borderLeft 1 + StripeBox paddingLeft 1) − inner Box paddingLeft 2
		// − per-line "  " prefix 2 = stripeWidth − 6, floored at 10 so a
		// pathologically narrow terminal still produces forward progress.
		// Syntax-highlighted lines are left untouched: the renderer keys off
		// a line-number regex that would not match past a wrap point, and
		// `read` output rarely contains the unbreakable lines that motivate
		// this fix.
		const bodyWrapWidth = Math.max(10, stripeWidth - 6);
		// Tabs expand to spaces on the plain-text path so measured width equals
		// rendered width (see expandTabs). The `lang` path keeps its tabs: the
		// hashline renderer's line-number regex keys on a literal \t separator.
		const expandedBodyLines = lang
			? rawBodyLines
			: wrapLinesAtWidth(
					rawBodyLines.map((l) => expandTabs(l)),
					bodyWrapWidth,
				);
		// Head+tail split (see TOOL_RESULT_HEAD_ROWS): build/test output puts
		// its verdict on the LAST lines, so head-only truncation kept the
		// preamble and cut the signal.
		const totalBodyRows = expandedBodyLines.length;
		const truncated = totalBodyRows > maxBodyRows;
		const headLines = truncated
			? expandedBodyLines.slice(0, TOOL_RESULT_HEAD_ROWS)
			: expandedBodyLines;
		const tailLines = truncated
			? expandedBodyLines.slice(totalBodyRows - TOOL_RESULT_TAIL_ROWS)
			: [];
		const truncatedRemainder = totalBodyRows - TOOL_RESULT_HEAD_ROWS - TOOL_RESULT_TAIL_ROWS;

		const lineNumPattern = /^(\s*\d+)\t(.*)$/;
		const renderResultLine = (line: string, idx: number): React.ReactElement => {
			if (lang) {
				const match = line.match(lineNumPattern);
				if (match) {
					const [, lineNum, code] = match;
					// #239: tokenize the WHOLE code portion and slice at the
					// remaining width — handing a long line to Ink re-wrapped it
					// mid-token and the continuation rows lost their colors.
					// Continuations indent to the code column.
					const prefixCols = 2 + lineNum.length + 1;
					return (
						<HighlightedWrappedLine
							key={idx}
							line={expandTabs(code)}
							lang={lang}
							width={Math.max(10, bodyWrapWidth - prefixCols)}
							firstPrefix={
								<>
									{"  "}
									<Text dimColor>{lineNum}</Text>
									{"\t"}
								</>
							}
							contIndent={" ".repeat(prefixCols)}
						/>
					);
				}
			}
			// #572: offload pointers and bare JSON punctuation are chrome, not content.
			const muted = offload !== null || (jsonShape !== null && isJsonStructuralLine(line));
			return (
				<Text key={idx} dimColor={muted}>
					{"  "}
					{line}
				</Text>
			);
		};

		return (
			<StripeBox color={tokens.agentStripe} width={stripeWidth}>
				{/* Parallel-group results re-render their ⏵ request row here so
				    each result immediately follows its request — the call row's
				    own listing is suppressed because it renders before any
				    result exists. */}
				{requestRow}
				<Box flexDirection="column" paddingLeft={2}>
					<Text>
						<Text color={indicatorColor} bold>
							{indicator}
						</Text>
						{toolName ? (
							<>
								{badgeNode}
								{nameNode}
								<Text dimColor> · </Text>
							</>
						) : (
							<Text> </Text>
						)}
						{/* Synthesized labels (offload / JSON shape) are metadata (#572). */}
						<Text dimColor={offload !== null || jsonShape !== null}>{headerLabel}</Text>
						{offload && offloadStub?.path && inspectSuffix ? (
							<Text dimColor>{inspectSuffix}</Text>
						) : null}
						{showExit && message.exit_code != null ? (
							<Text color={tokens.failureIndicator}>
								{" "}
								· exit {message.exit_code}
								{exitCodeHint(message.exit_code) ? ` (${exitCodeHint(message.exit_code)})` : ""}
							</Text>
						) : null}
						{slow ? <DurationFragment ms={durationMs} /> : null}
					</Text>
					{headLines.map((line, idx) => renderResultLine(line, idx))}
					{truncated && (
						<Text dimColor>
							{"  "}… {truncatedRemainder} more {truncatedRemainder === 1 ? "line" : "lines"}
							{inspectSuffix}
						</Text>
					)}
					{tailLines.map((line, idx) => renderResultLine(line, headLines.length + idx))}
				</Box>
				{renderResultImages()}
			</StripeBox>
		);
	}

	if (message.role === "alert") {
		// System-generated alerts. Fatal ones (failed inference, refusals) get a
		// red stripe + "alert" header so they read as a transcript turn (#139).
		// Informational fallback/substitution/failover notices (#392) get the
		// warning color and a "notice" header: the turn continued, nothing broke.
		const alertText = stripTerminalControlSequences(
			typeof parsedContent === "string" ? parsedContent : JSON.stringify(parsedContent),
		);
		const isNotice = classifyAlert(alertText, message.metadata) === "notice";
		const alertColor = isNotice ? tokens.warningNotice : tokens.alertStripe;
		return (
			<StripeBox color={alertColor} width={stripeWidth}>
				<Text bold color={alertColor}>
					{isNotice ? "notice" : "alert"}
				</Text>
				{isNotice ? <Text>{alertText}</Text> : <Text color={alertColor}>{alertText}</Text>}
			</StripeBox>
		);
	}

	// System notifications. Per invariant #19, `role: "system"` is forbidden in
	// the messages table — injected system context (notify/introspect wakeups,
	// interruption notices) lands as `role: "developer"`. Recognized notification
	// rows (#323) get their own stripe, a glyph header, and a body with the
	// provenance tag stripped (the agent still reads the full text). Everything
	// else renders with a yellow stripe + "system" header so it reads as a
	// transcript turn rather than raw dimmed text (#139).
	if (message.role === "developer") {
		const rawText =
			typeof parsedContent === "string"
				? parsedContent
				: parsedContent
						.flatMap((b) => (b.type === "text" ? [(b as { text: string }).text] : []))
						.join("\n\n");
		const notification = parseNotificationMessage(rawText);
		if (notification) {
			return (
				<StripeBox color={tokens.notificationStripe} width={stripeWidth}>
					<Text>
						<Text bold color={tokens.notificationStripe}>
							◆ {notification.title.toLowerCase()}
						</Text>
						{notification.subtitle ? (
							<Text dimColor> · {stripTerminalControlSequences(notification.subtitle)}</Text>
						) : null}
					</Text>
					{notification.body ? renderContent(notification.body) : null}
				</StripeBox>
			);
		}
	}
	if (message.role === "system" || message.role === "developer") {
		return (
			<StripeBox color={tokens.systemStripe} width={stripeWidth}>
				<Text bold color={tokens.systemStripe}>
					system
				</Text>
				<Text>
					{stripTerminalControlSequences(
						typeof parsedContent === "string" ? parsedContent : JSON.stringify(parsedContent),
					)}
				</Text>
			</StripeBox>
		);
	}

	// Fallback for other roles
	return (
		<Text dimColor>
			[{message.role}:{" "}
			{stripTerminalControlSequences(
				typeof parsedContent === "string" ? parsedContent : JSON.stringify(parsedContent),
			)}
			]
		</Text>
	);
}
