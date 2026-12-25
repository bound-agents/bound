import { Box, type DOMElement, Text, useBoxMetrics, useInput, useStdout } from "ink";
import type React from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ApprovalQueue, QueuedApproval } from "../../mcp/approval";
import { tokens } from "../theme";

/** Input must stop for this long after the card is drawn before it accepts an answer. */
const APPROVAL_ARM_QUIET_MS = 600;
/** Argument lines shown at once; the rest scroll. */
const APPROVAL_MAX_ARGUMENT_LINES = 12;
/** Rows the full "server/tool" header may wrap to before it is cut to one row. */
const APPROVAL_HEADER_MAX_ROWS = 3;
const HEADER_LABEL = "Approve MCP tool call: ";
/** Shorter label for cards too narrow for {@link HEADER_LABEL} plus both names. */
const SHORT_HEADER_LABEL = "Approve: ";
/** Marks a cut name; the full text scrolls above the arguments. */
const CUT_MARK = "…";
/** Inner widths below this use the two-row controls. */
const COMPACT_CONTROLS_WIDTH = 54;
/** Inner widths below this use the short truncation notice. */
const COMPACT_NOTICE_WIDTH = 40;
/** Narrowest inner width that still shows the start of both names. */
const APPROVAL_MIN_WIDTH = 8;

/**
 * Renders the head of the {@link ApprovalQueue} (#839): the server, tool,
 * requester, and exact arguments of one MCP call listed in `confirm`.
 *
 * Approval is Ctrl+Y, which ordinary typing and pasted text do not produce,
 * and only once the card is armed: it arms after it has been drawn and no key
 * has arrived for {@link APPROVAL_ARM_QUIET_MS}. Any other key, or a burst
 * (paste), disarms it and restarts the wait, so held keys, key repeat and
 * typing that was in progress when the card appeared never answer it. Each
 * queued card mounts fresh and waits again. `n` / Esc refuse under the same
 * arming rule, except in the too-small fallback, where they refuse immediately.
 * Arrow and page keys scroll the arguments at any time. While `isActive` is
 * false (another view is open) the card takes no keys.
 */
export function ApprovalPrompt({
	queue,
	isActive = true,
	armDelayMs = APPROVAL_ARM_QUIET_MS,
	maxRows,
	drawnRows,
}: {
	queue: ApprovalQueue;
	isActive?: boolean;
	armDelayMs?: number;
	/** Rows the whole card may take; defaults to the terminal height. */
	maxRows?: number;
	/**
	 * Rows the surrounding layout has given the card. The card does not start
	 * its quiet wait until this covers its measured height (App passes the
	 * prompt area's measured height, which is 0 on the first frame).
	 */
	drawnRows?: number;
}): React.ReactElement | null {
	const current = useApprovalCurrent(queue);
	if (!current) return null;
	return (
		<ApprovalCard
			key={current.id}
			queue={queue}
			approval={current}
			isActive={isActive}
			armDelayMs={armDelayMs}
			maxRows={maxRows}
			drawnRows={drawnRows}
		/>
	);
}

/** The head of the queue, or null. App uses it to take focus from ChatView. */
export function useApprovalCurrent(queue: ApprovalQueue | undefined): QueuedApproval | null {
	return useSyncExternalStore(
		(listener) => (queue ? queue.subscribe(listener) : () => {}),
		() => queue?.current() ?? null,
	);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Hard-wrap to `width` terminal columns so the rendered height is exactly the
 * line count and no row is wider than the card. Wraps by display width per
 * grapheme cluster (full-width characters take two columns, combining marks
 * and emoji sequences stay with their base), so nothing is cut off unseen.
 */
export function wrapApprovalLines(text: string, width: number): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		let row = "";
		let rowWidth = 0;
		for (const { segment } of graphemes.segment(line)) {
			const w = Bun.stringWidth(segment);
			if (rowWidth > 0 && rowWidth + w > width) {
				out.push(row);
				row = "";
				rowWidth = 0;
			}
			row += segment;
			rowWidth += w;
		}
		out.push(row);
	}
	return out;
}

/**
 * Fit `text` (one line) into `width` columns, keeping its start. A cut line
 * ends in {@link CUT_MARK}, inside the width.
 */
function fitApprovalStart(text: string, width: number): { text: string; cut: boolean } {
	if (Bun.stringWidth(text) <= width) return { text, cut: false };
	let out = "";
	let used = 0;
	for (const { segment } of graphemes.segment(text)) {
		const w = Bun.stringWidth(segment);
		if (used + w > width - 1) break;
		out += segment;
		used += w;
	}
	return { text: out + CUT_MARK, cut: true };
}

/** Start of `server` and `tool` as `server/tool` in `avail + 1` columns. */
function splitNames(serverName: string, toolName: string, avail: number): string {
	const serverWidth = Bun.stringWidth(serverName);
	const toolWidth = Bun.stringWidth(toolName);
	const serverBudget = Math.min(serverWidth, Math.max(Math.floor(avail / 2), avail - toolWidth));
	const server = fitApprovalStart(serverName, serverBudget).text;
	const tool = fitApprovalStart(toolName, avail - serverBudget).text;
	return `${server}/${tool}`;
}

/**
 * The cut header: one row that keeps the start of both the server and the
 * tool name, with a shorter label on narrow cards and the label on its own
 * row on the narrowest.
 */
function cutHeaderLines(serverName: string, toolName: string, width: number): string[] {
	const avail = width - Bun.stringWidth(HEADER_LABEL) - 1;
	if (avail >= 8) return [`${HEADER_LABEL}${splitNames(serverName, toolName, avail)}`];
	const shortAvail = width - Bun.stringWidth(SHORT_HEADER_LABEL) - 1;
	if (shortAvail >= 4)
		return [`${SHORT_HEADER_LABEL}${splitNames(serverName, toolName, shortAvail)}`];
	return [
		fitApprovalStart(SHORT_HEADER_LABEL.trimEnd(), width).text,
		splitNames(serverName, toolName, width - 1),
	];
}

const padTo = (lines: string[], rows: number) =>
	lines.length >= rows ? lines : [...lines, ...Array<string>(rows - lines.length).fill("")];

const ENLARGE_TERMINAL = "Enlarge the terminal";
const REFUSE_HINT = "n / Esc: refuse";
const RETURN_TO_CHAT = "Return to the chat view to answer this approval.";

/** Fit the fallback itself inside the row budget, giving refusal keys priority. */
function approvalFallback(columns: number, limit: number, isActive: boolean) {
	const message = isActive ? `${ENLARGE_TERMINAL} to approve` : RETURN_TO_CHAT;
	const innerWidth = columns - 4;
	if (innerWidth >= Bun.stringWidth(REFUSE_HINT)) {
		const lines = wrapApprovalLines(isActive ? `${message}\n${REFUSE_HINT}` : message, innerWidth);
		if (lines.length + 2 <= limit) return { bordered: true, lines };
	}

	if (!isActive) {
		return { bordered: false, lines: wrapApprovalLines(message, columns).slice(0, limit) };
	}

	const fits = (lines: string[]) =>
		lines.length <= limit && lines.every((line) => Bun.stringWidth(line) <= columns);
	const hints = [
		[REFUSE_HINT],
		["n/Esc: refuse"],
		["n / Esc:", "refuse"],
		["n/Esc", "refuse"],
		["n/Esc"],
		["Esc"],
		["n"],
	];
	const hint = hints.find(fits) ?? [];
	const lines = [
		[message, ...hint],
		[ENLARGE_TERMINAL, ...hint],
		["Enlarge", "terminal", ...hint],
		["Enlarge", ...hint],
	];
	// With one row, keep both messages only if they fit side by side.
	if (hint.length === 1) lines.push([`Enlarge · ${hint[0]}`]);
	return { bordered: false, lines: lines.find(fits) ?? hint };
}

function ApprovalCard({
	queue,
	approval,
	isActive,
	armDelayMs,
	maxRows,
	drawnRows,
}: {
	queue: ApprovalQueue;
	approval: QueuedApproval;
	isActive: boolean;
	armDelayMs: number;
	maxRows?: number;
	drawnRows?: number;
}): React.ReactElement {
	const { stdout } = useStdout();
	const columns = (stdout as { columns?: number } | undefined)?.columns;
	const rows = (stdout as { rows?: number } | undefined)?.rows;
	const [offset, setOffset] = useState(0);
	const [armed, setArmed] = useState(false);
	// The terminal size the card armed at, or null while it is not armed.
	const armedRef = useRef<string | null>(null);
	const readyRef = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cardRef = useRef<DOMElement>(null);
	const metrics = useBoxMetrics(cardRef);
	const liveSize = useCallback(() => {
		const s = stdout as { columns?: number; rows?: number } | undefined;
		return `${s?.columns}x${s?.rows}`;
	}, [stdout]);

	// Border and padding take 4 columns. Every row is pre-wrapped to the inner
	// width, so nothing is cut unseen and the card's height is its line count.
	const width = Math.max(1, (columns ?? 80) - 4);
	const limit = maxRows ?? rows ?? Number.POSITIVE_INFINITY;
	const compactControls = width < COMPACT_CONTROLS_WIDTH;
	const waitingText = compactControls
		? "Wait… Ctrl+Y\nn / Esc: refuse"
		: "Wait for typing to stop, then Ctrl+Y · n / Esc: refuse";
	const armedText = compactControls
		? "Ctrl+Y: run once\nn / Esc: refuse"
		: "Ctrl+Y: run this call once · n / Esc: refuse";
	// Arming must not change the card's height, or it would restart its own wait.
	const controlRows = Math.max(
		wrapApprovalLines(waitingText, width).length,
		wrapApprovalLines(armedText, width).length,
	);
	const notice = (from: number, to: number, total: number) =>
		width < COMPACT_NOTICE_WIDTH
			? `${from}–${to}/${total} ↑↓`
			: `Arguments truncated: ${from}–${to} of ${total} · ↑/↓ PgUp/PgDn`;
	const requesterText = approval.requester ? `Requested by ${approval.requester}` : null;
	const bodyFor = (extras: string[]) =>
		wrapApprovalLines(
			extras.length
				? `${extras.join("\n")}\nArguments:\n${approval.argumentsText}`
				: approval.argumentsText,
			width,
		);
	// The notice for the longest body this card can have bounds its rows.
	const maxBody = bodyFor([
		`Server: ${approval.serverName}`,
		`Tool: ${approval.toolName}`,
		...(requesterText ? [requesterText] : []),
	]).length;
	const noticeBudget = wrapApprovalLines(notice(maxBody, maxBody, maxBody), width).length;
	// Rows left for header, requester and notice once the borders, controls and
	// one argument line are placed. Small terminals cut the header to one row
	// and move the requester into the scrolling area before giving up.
	const room = limit - 2 - controlRows - 1;
	const fullHeader = wrapApprovalLines(
		`${HEADER_LABEL}${approval.serverName}/${approval.toolName}`,
		width,
	);
	const headerCut = fullHeader.length > Math.min(APPROVAL_HEADER_MAX_ROWS, room - noticeBudget);
	const header = headerCut
		? cutHeaderLines(approval.serverName, approval.toolName, width)
		: fullHeader;
	// Too small to show the start of both names and the controls: refuse to arm.
	const tooSmall = width < APPROVAL_MIN_WIDTH || header.length + noticeBudget > room;
	const requesterRow = requesterText !== null && header.length + noticeBudget + 1 <= room;
	const requesterFit =
		requesterRow && requesterText ? fitApprovalStart(requesterText, width) : null;
	const requester = requesterFit ? [requesterFit.text] : [];
	// Cut names, and a requester without its own row, scroll above the arguments.
	const full: string[] = [];
	if (headerCut) full.push(`Server: ${approval.serverName}`, `Tool: ${approval.toolName}`);
	if (requesterText && (!requesterRow || requesterFit?.cut)) full.push(requesterText);
	const lines = bodyFor(full);
	const controls = !isActive
		? "Return to the chat view to answer this approval."
		: armed
			? armedText
			: waitingText;
	const controlLines = padTo(wrapApprovalLines(controls, width), controlRows);
	// The widest notice this card can show, so its height is known up front.
	const noticeRows = wrapApprovalLines(
		notice(lines.length, lines.length, lines.length),
		width,
	).length;
	// Borders, header, requester and controls always show; the argument window
	// takes what is left, down to one line.
	const fixedRows = 2 + header.length + requester.length + controlLines.length;
	const windowLines =
		lines.length <= Math.min(APPROVAL_MAX_ARGUMENT_LINES, limit - fixedRows)
			? lines.length
			: Math.max(1, Math.min(APPROVAL_MAX_ARGUMENT_LINES, limit - fixedRows - noticeRows));
	const maxOffset = Math.max(0, lines.length - windowLines);
	const top = Math.min(offset, maxOffset);
	const shown = lines.slice(top, top + windowLines);
	const truncated = lines.length > windowLines;
	const noticeLines = truncated
		? padTo(wrapApprovalLines(notice(top + 1, top + shown.length, lines.length), width), noticeRows)
		: [];
	const expectedHeight = fixedRows + shown.length + noticeLines.length;
	// Drawn at its final size: Ink has laid the card out at the height this
	// render computed, and the layout around it has made room for all of it.
	const ready =
		!tooSmall &&
		metrics.hasMeasured &&
		metrics.height === expectedHeight &&
		(drawnRows === undefined || drawnRows >= expectedHeight);
	readyRef.current = ready;

	const disarm = useCallback(() => {
		if (timer.current) clearTimeout(timer.current);
		timer.current = null;
		armedRef.current = null;
		setArmed(false);
	}, []);
	const restartWait = useCallback(() => {
		disarm();
		if (!readyRef.current) return;
		const size = liveSize();
		timer.current = setTimeout(() => {
			timer.current = null;
			if (!readyRef.current || liveSize() !== size) return;
			armedRef.current = size;
			setArmed(true);
		}, armDelayMs);
	}, [disarm, armDelayMs, liveSize]);

	// Track the intended geometry. If the measured height changes while ready
	// stays true, it must match a new expectedHeight; otherwise ready changes.
	// Unrelated re-renders (spinner ticks, streaming chat) leave the wait alone.
	// biome-ignore lint/correctness/useExhaustiveDependencies: width, limit and expectedHeight are geometry restart triggers
	useEffect(() => {
		if (isActive && ready) restartWait();
		else disarm();
		return disarm;
	}, [isActive, ready, width, limit, expectedHeight, restartWait, disarm]);

	useInput(
		(input, key) => {
			if (tooSmall) {
				// Nothing can be approved here, but refusing is always safe.
				if (key.escape || (!key.ctrl && (input === "n" || input === "N"))) {
					disarm();
					queue.respond(approval.id, false);
				}
				return;
			}
			if (key.upArrow || key.pageUp) {
				const step = key.pageUp ? windowLines : 1;
				setOffset((o) => Math.max(0, o - step));
				return;
			}
			if (key.downArrow || key.pageDown) {
				const step = key.pageDown ? windowLines : 1;
				setOffset((o) => Math.min(maxOffset, o + step));
				return;
			}
			const single = Array.from(input).length <= 1;
			// A resize that has not been redrawn yet leaves the card at a size the
			// operator has not seen: the live terminal size must still match.
			const live = readyRef.current && armedRef.current !== null && armedRef.current === liveSize();
			if (!live || !single) {
				restartWait();
				return;
			}
			if (key.ctrl && (input === "y" || input === "Y")) {
				disarm();
				queue.respond(approval.id, true);
			} else if (key.escape || (!key.ctrl && (input === "n" || input === "N"))) {
				disarm();
				queue.respond(approval.id, false);
			} else {
				restartWait();
			}
		},
		{ isActive },
	);

	if (tooSmall) {
		const { bordered, lines: smallLines } = approvalFallback(columns ?? 80, limit, isActive);
		return (
			<Box
				flexDirection="column"
				borderStyle={bordered ? "round" : undefined}
				borderColor={bordered ? tokens.modalBorder : undefined}
				paddingX={bordered ? 1 : 0}
				flexShrink={0}
			>
				{smallLines.map((line, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
					<Text key={i} color={tokens.warningNotice} wrap="truncate-end">
						{line}
					</Text>
				))}
			</Box>
		);
	}

	return (
		<Box
			ref={cardRef}
			flexDirection="column"
			borderStyle="round"
			borderColor={tokens.modalBorder}
			paddingX={1}
			flexShrink={0}
		>
			{header.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
				<Text key={`h${i}`} bold wrap="truncate-end">
					{line}
				</Text>
			))}
			{requester.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
				<Text key={`r${i}`} dimColor wrap="truncate-end">
					{line}
				</Text>
			))}
			{shown.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
				<Text key={top + i} wrap="truncate-end">
					{line}
				</Text>
			))}
			{noticeLines.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
				<Text key={`n${i}`} color={tokens.warningNotice} wrap="truncate-end">
					{line}
				</Text>
			))}
			{controlLines.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
				<Text key={`c${i}`} dimColor wrap="truncate-end">
					{line}
				</Text>
			))}
		</Box>
	);
}
