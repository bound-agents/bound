import type { Message } from "@bound/shared";
import { Box, renderToString, Text, useInput } from "ink";
import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { tokens } from "../theme";
import {
	isPlainClick,
	type MapMouse,
	onFullscreenMouse,
	wheelScrollDelta,
} from "../util/fullscreen";
import { floatingPaneContainsCell, floatingPaneRect } from "../util/fullscreen-layout";
import { formatQueryResultLines } from "../util/query-result-lines";
import { buildQueryResultView, storedQueryText } from "../util/query-result-view";
import { displayToolName } from "../util/tool-names";
import {
	type OffloadLoad,
	type ToolResultInspectTarget,
	thinkingInspectLines,
	withToolResultText,
} from "../util/tool-result-inspect";
import { stripGraphicsEscapes } from "../util/transcript-lines";
import { MessageBlock } from "./MessageBlock";
import { ModalOverlay } from "./ModalOverlay";
import { ScrollRegion } from "./ScrollRegion";

export interface ToolResultInspectorOverlayProps {
	/** The committed tool_result being inspected. */
	message: Message;
	/** What the inline card clipped: a truncated body, or an offload pointer. */
	target: ToolResultInspectTarget;
	toolName?: string;
	toolInput?: Record<string, unknown>;
	filePath?: string;
	/** Viewport size the pane floats inside. */
	width: number;
	height: number;
	onClose: () => void;
	/** Turns terminal rows into rows of the viewport the pane floats in (#1020). */
	mapMouse?: MapMouse;
	/** Lazily reads an offloaded body when the pane opens (#535: never at transcript render). */
	loadOffload: (path: string) => Promise<OffloadLoad>;
	cwd?: string;
	/** This client's host name, for the tool-name locality style. */
	localHostName?: string | null;
	/** Body renderer; injectable so tests can count full-body render passes. */
	renderLines?: typeof renderInspectedResultLines;
}

/**
 * Rows of the pane's own chrome inside the floating rect: ModalOverlay's
 * border (2) and vertical padding (2), plus the title and footer rows.
 */
const PANE_CHROME_ROWS = 6;
/** ModalOverlay's border (2) and horizontal padding (2). */
const PANE_CHROME_COLS = 4;

/**
 * Render the inspected result at full fidelity through MessageBlock's own
 * pipeline (syntax highlighting, shell formatting, tables) with every clip
 * and cap lifted, flattened to plain terminal rows for scrolling.
 */
export function renderInspectedResultLines(
	message: Message,
	options: {
		toolName?: string;
		toolInput?: Record<string, unknown>;
		filePath?: string;
		columns: number;
		cwd?: string;
		localHostName?: string | null;
	},
): string[] {
	// Query results (#666) render as typed full-value records built from the
	// stored text and its sidecar, never by rerunning the SQL.
	if (options.toolName === "query") {
		const view = buildQueryResultView(storedQueryText(message), message.metadata);
		if (view) return formatQueryResultLines(view, options.columns);
	}
	const out = renderToString(
		<MessageBlock
			message={message}
			toolName={options.toolName}
			toolInput={options.toolInput}
			filePath={options.filePath}
			terminalColumns={options.columns}
			cwd={options.cwd}
			localHostName={options.localHostName}
			untruncated
		/>,
		{ columns: options.columns },
	);
	return stripGraphicsEscapes(out).split("\n");
}

/**
 * Floating inspector pane for clipped and offloaded tool results (#625),
 * built on ModalOverlay (border, Esc) and ScrollRegion (clipped window).
 * Keys: ↑/↓ j/k scroll, PgUp/PgDn page, g/G ends, Esc/q close. The wheel
 * scrolls; a plain click outside the pane closes it (#444), except on a card
 * above the viewport (#1020).
 */
export function ToolResultInspectorOverlay({
	message,
	target,
	toolName,
	toolInput,
	filePath,
	width,
	height,
	onClose,
	mapMouse,
	loadOffload,
	cwd,
	localHostName,
	renderLines = renderInspectedResultLines,
}: ToolResultInspectorOverlayProps): React.ReactElement {
	const rect = floatingPaneRect(width, height);
	const bodyWidth = Math.max(10, rect.width - PANE_CHROME_COLS);
	const bodyHeight = Math.max(1, rect.height - PANE_CHROME_ROWS);
	const [offload, setOffload] = useState<OffloadLoad | null>(
		target.kind === "offloaded" ? { status: "loading" } : null,
	);
	const [lines, setLines] = useState<string[] | null>(null);
	const [scroll, setScroll] = useState(0);

	// Lazy offload read: only once the pane is open.
	const offloadPath = target.kind === "offloaded" ? target.path : null;
	useEffect(() => {
		if (!offloadPath) return;
		let cancelled = false;
		loadOffload(offloadPath).then(
			(load) => {
				if (!cancelled) setOffload(load);
			},
			() => {
				if (!cancelled) setOffload({ status: "missing", reason: "offload read failed" });
			},
		);
		return () => {
			cancelled = true;
		};
	}, [offloadPath, loadOffload]);

	// renderToString re-enters the shared reconciler, so it runs in a
	// macrotask outside this root's render/commit (as ChatView's does).
	// `body` must be referentially stable: withToolResultText builds a new
	// object, and an unmemoized body would re-run the render effect after
	// every setLines, looping renderToString over the offloaded body forever.
	const body: Message | null = useMemo(
		() =>
			target.kind === "truncated"
				? message
				: target.kind === "offloaded" && offload?.status === "ready"
					? withToolResultText(message, offload.text)
					: null,
		[target.kind, message, offload],
	);
	// Reasoning (#653) is plain prose: wrapped rows, no MessageBlock pass.
	const thinkingText = target.kind === "thinking" ? target.text : null;
	useEffect(() => {
		if (thinkingText === null) return;
		setLines(thinkingInspectLines(thinkingText, bodyWidth));
	}, [thinkingText, bodyWidth]);
	useEffect(() => {
		if (!body) return;
		const timer = setTimeout(() => {
			setLines(
				renderLines(body, {
					toolName,
					toolInput,
					filePath,
					columns: bodyWidth,
					cwd,
					localHostName,
				}),
			);
		}, 0);
		return () => clearTimeout(timer);
	}, [body, toolName, toolInput, filePath, bodyWidth, cwd, localHostName, renderLines]);

	const rows = lines ?? [];
	const maxScroll = Math.max(0, rows.length - bodyHeight);
	const scrollTop = Math.min(scroll, maxScroll);

	const stateRef = useRef({ maxScroll, rect, onClose, mapMouse });
	stateRef.current = { maxScroll, rect, onClose, mapMouse };
	useLayoutEffect(() => {
		let press: { x: number; y: number } | null = null;
		let moved = false;
		let closed = false;
		return onFullscreenMouse((reports) => {
			const s = stateRef.current;
			const events = s.mapMouse?.(reports) ?? reports;
			for (const event of events) {
				if (event.kind === "wheel" || event.button !== 0) continue;
				if (event.kind === "button" && !event.release) {
					press = { x: event.x, y: event.y };
					moved = false;
				} else if (event.kind === "drag") {
					if (press && (press.x !== event.x || press.y !== event.y)) moved = true;
				} else {
					const start = press;
					press = null;
					if (
						!closed &&
						isPlainClick(start, event, moved) &&
						event.y >= 1 &&
						!floatingPaneContainsCell(s.rect, event.x, event.y)
					) {
						closed = true;
						s.onClose();
						return;
					}
				}
			}
			const delta = wheelScrollDelta(events);
			if (delta !== 0) setScroll((v) => Math.max(0, Math.min(s.maxScroll, v + delta)));
		});
	}, []);

	useInput((input, key) => {
		const page = Math.max(1, bodyHeight - 1);
		if (input === "q") onClose();
		else if (key.upArrow || input === "k") setScroll(Math.max(0, scrollTop - 1));
		else if (key.downArrow || input === "j") setScroll(Math.min(maxScroll, scrollTop + 1));
		else if (key.pageUp) setScroll(Math.max(0, scrollTop - page));
		else if (key.pageDown) setScroll(Math.min(maxScroll, scrollTop + page));
		else if (input === "g") setScroll(0);
		else if (input === "G") setScroll(maxScroll);
	});

	const name = toolName ? displayToolName(toolName) : "tool result";
	const title =
		target.kind === "thinking"
			? "thinking · full reasoning"
			: target.kind === "offloaded"
				? `${name} · offloaded output · ${target.chars} chars`
				: `${name} · full output`;
	let content: React.ReactNode;
	if (target.kind === "offloaded" && offload?.status === "loading") {
		content = <Text dimColor>Loading offloaded output from {target.path}…</Text>;
	} else if (target.kind === "offloaded" && offload?.status === "missing") {
		content = (
			<Box flexDirection="column">
				<Text color={tokens.warningNotice}>Offloaded output unavailable: {offload.reason}.</Text>
				<Text dimColor wrap="truncate-end">
					→ {target.path}
				</Text>
			</Box>
		);
	} else if (lines === null) {
		content = <Text dimColor>Rendering…</Text>;
	} else {
		content = rows.slice(scrollTop, scrollTop + bodyHeight).map((row, i) => (
			// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional slots in the scroll window
			<Text key={scrollTop + i} wrap="truncate">
				{row.length > 0 ? row : " "}
			</Text>
		));
	}
	const position =
		rows.length > bodyHeight
			? `${scrollTop + 1}–${Math.min(rows.length, scrollTop + bodyHeight)} of ${rows.length} · `
			: "";
	return (
		<Box
			flexDirection="column"
			height={height}
			overflow="hidden"
			paddingTop={rect.top}
			paddingLeft={rect.left}
		>
			<Box width={rect.width} height={rect.height} flexDirection="column" flexShrink={0}>
				<ModalOverlay onDismiss={onClose}>
					<Text bold color={tokens.floatingPaneTitle} wrap="truncate-end">
						{title}
					</Text>
					<ScrollRegion maxHeight={bodyHeight}>{content}</ScrollRegion>
					<Text color={tokens.floatingPaneHint} wrap="truncate-end">
						{position}↑/↓ j/k scroll · PgUp/PgDn page · g/G ends · Esc close
					</Text>
				</ModalOverlay>
			</Box>
		</Box>
	);
}
