import type { BoundClient } from "@bound/client";
import type { Message } from "@bound/shared";
import { Box, Text, useInput } from "ink";
import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { tokens } from "../theme";
import {
	isPlainClick,
	type MapMouse,
	onFullscreenMouse,
	renderScrollbar,
	wheelScrollDelta,
} from "../util/fullscreen";
import {
	compositeFloatingPane,
	type FocusStack,
	floatingPaneContainsCell,
	floatingPaneRect,
	focusOwner,
	paint,
	paneBodyWidth,
	popFocus,
	pushFocus,
	renderFloatingPane,
	tokensToAnsi,
} from "../util/fullscreen-layout";
import {
	buildTranscriptLines,
	createTranscriptLineCache,
	stripGraphicsEscapes,
} from "../util/transcript-lines";
import {
	type AuxThreadState,
	buildYardInspectorDetailRows,
	inspectorEntryLabel,
	type YardInspectorEntry,
} from "../util/yard-inspector";
import { buildAuxThreadSources } from "./AuxThreadTranscript";
import { useHighlighterReady } from "./HighlightedCode";

/** How often an open aux thread that is still running re-fetches its messages. */
const AUX_THREAD_POLL_MS = 2_000;

type AuxThreadClient = Pick<BoundClient, "listMessages">;

export interface YardInspectorOverlayProps {
	entries: readonly YardInspectorEntry[];
	/** Fetches aux thread messages; null renders the thread section as unavailable. */
	client: AuxThreadClient | null;
	width: number;
	/** Rows the overlay may occupy (the fullscreen viewport height). */
	height: number;
	onClose: () => void;
	/** Turns terminal rows into rows of the viewport the pane floats in (#1020). */
	mapMouse?: MapMouse;
	/** Entry key to preselect (e.g. the Yard card that was clicked). */
	initialKey?: string | null;
	/** Wall clock for live durations; tests freeze it. */
	now?: () => number;
	/**
	 * The transcript rows currently on screen. They stay visible, dimmed,
	 * around the floating pane's border (#417).
	 */
	baseLines?: readonly string[];
	/** Workspace root, for tool cards in nested aux threads. */
	cwd?: string;
	/** This client's host name, for the tool-name locality style. */
	localHostName?: string | null;
	userDisplayName?: string;
}

const LIST = "list";
const DETAIL = "detail";

interface RenderedThread {
	messages: readonly Message[];
	width: number;
	lines: readonly string[];
}

/**
 * Fullscreen Yard/aux Inspector (#406), opened with Ctrl+O, drawn as a
 * floating pane over the dimmed transcript (#417). Two focus levels:
 * - list: every Yard run, its effects (indented), and every standalone aux
 *   invocation — status glyph, name, duration, aux thread id.
 * - detail: the selected entry at full fidelity — the whole program, every
 *   effect's full args/output, and for aux runs the aux thread's messages,
 *   fetched live (re-polled while the run is still going) and rendered
 *   through the transcript's own `<MessageBlock>` pipeline.
 *
 * Both levels scroll with the outer transcript's right-edge scrollbar rail.
 * Keys: ↑/↓ or j/k move (list) / scroll (detail); Enter opens; PgUp/PgDn
 * page; g/G ends; n/p step to the next/previous entry without leaving the
 * detail; Esc pops one focus level (detail → list → close). The wheel
 * scrolls the focused level.
 */
export function YardInspectorOverlay({
	entries,
	client,
	width,
	height,
	onClose,
	mapMouse,
	initialKey = null,
	now = Date.now,
	baseLines = [],
	cwd = "",
	localHostName = null,
	userDisplayName,
}: YardInspectorOverlayProps): React.ReactElement {
	const [selected, setSelected] = useState(() => {
		const index = initialKey ? entries.findIndex((e) => e.key === initialKey) : -1;
		return index >= 0 ? index : Math.max(0, entries.length - 1);
	});
	const [focus, setFocus] = useState<FocusStack>(() =>
		initialKey !== null && entries.length > 0 ? [LIST, DETAIL] : [LIST],
	);
	const detailOpen = focusOwner(focus) === DETAIL;
	const [scroll, setScroll] = useState(0);
	const [threads, setThreads] = useState<ReadonlyMap<string, AuxThreadState>>(new Map());
	const [rendered, setRendered] = useState<ReadonlyMap<string, RenderedThread>>(new Map());
	const lineCacheRef = useRef(createTranscriptLineCache());

	const index = Math.min(selected, Math.max(0, entries.length - 1));
	const entry = entries[index] as YardInspectorEntry | undefined;
	const auxRun = detailOpen ? entry?.auxRun : undefined;
	const auxThreadId = auxRun?.threadId;
	const auxRunning = auxRun !== undefined && auxRun.finishedAt === undefined;

	// Fetch the selected aux thread's messages; poll while the run is live.
	useEffect(() => {
		if (!auxThreadId) return;
		if (!client) {
			setThreads((m) => new Map(m).set(auxThreadId, { messages: null, error: "not connected" }));
			return;
		}
		let cancelled = false;
		const load = (): void => {
			client.listMessages(auxThreadId).then(
				(messages: Message[]) => {
					if (!cancelled) setThreads((m) => new Map(m).set(auxThreadId, { messages }));
				},
				(err: unknown) => {
					if (cancelled) return;
					const error = err instanceof Error ? err.message : String(err);
					setThreads((m) =>
						new Map(m).set(auxThreadId, { messages: m.get(auxThreadId)?.messages ?? null, error }),
					);
				},
			);
		};
		load();
		const timer = auxRunning ? setInterval(load, AUX_THREAD_POLL_MS) : null;
		return () => {
			cancelled = true;
			if (timer) clearInterval(timer);
		};
	}, [client, auxThreadId, auxRunning]);

	const rect = floatingPaneRect(width, height);
	const bodyWidth = paneBodyWidth(rect);
	const bodyHeight = rect.innerHeight;

	// Render the loaded aux thread through <MessageBlock> (#417). Ink's
	// renderToString re-enters the shared reconciler, so it runs in a
	// macrotask outside this root's render/commit (as ChatView's does).
	const loadedMessages = auxThreadId ? threads.get(auxThreadId)?.messages : null;
	const auxAgentName = auxRun?.agentName;
	useEffect(() => {
		if (!auxThreadId || !loadedMessages) return;
		const current = rendered.get(auxThreadId);
		if (current && current.messages === loadedMessages && current.width === bodyWidth) return;
		const timer = setTimeout(() => {
			const lines = buildTranscriptLines(
				buildAuxThreadSources(loadedMessages, {
					columns: bodyWidth,
					cwd,
					localHostName,
					userDisplayName,
					agentName: auxAgentName,
				}),
				bodyWidth,
				lineCacheRef.current,
			).map((line) => stripGraphicsEscapes(line.text));
			setRendered((m) =>
				new Map(m).set(auxThreadId, { messages: loadedMessages, width: bodyWidth, lines }),
			);
		}, 0);
		return () => clearTimeout(timer);
	}, [
		auxThreadId,
		loadedMessages,
		bodyWidth,
		cwd,
		localHostName,
		userDisplayName,
		auxAgentName,
		rendered,
	]);

	const threadFor = (threadId: string | undefined): AuxThreadState | undefined => {
		if (!threadId) return undefined;
		const thread = threads.get(threadId);
		const lines = rendered.get(threadId);
		if (!thread || !lines || lines.messages !== thread.messages || lines.width !== bodyWidth) {
			return thread;
		}
		return { ...thread, renderedLines: lines.lines };
	};
	const entryThread = threadFor(entry?.auxRun?.threadId);

	// `now()` is read per render: the host re-renders with fresh entries on
	// its own clock, so running durations advance without a tick here.
	const nowMs = now();
	// Repaint once the lazily loaded highlighter lands (#668).
	const syntaxReady = useHighlighterReady();
	const rows = useMemo(() => {
		void syntaxReady;
		return detailOpen && entry
			? buildYardInspectorDetailRows(entry, bodyWidth, entryThread, nowMs).map(tokensToAnsi)
			: [];
	}, [detailOpen, entry, bodyWidth, entryThread, nowMs, syntaxReady]);
	const maxScroll = Math.max(0, rows.length - bodyHeight);
	const scrollTop = Math.min(scroll, maxScroll);

	// The pane owns the wheel while it is open: ChatView unsubscribes its own
	// handler, and this one routes to whichever level holds focus. A plain
	// left-click outside the pane closes it outright, whatever level is
	// focused, mirroring the click that opened it (#444). A click above the
	// viewport belongs to the card there, not to the pane (#1020).
	const stateRef = useRef({
		detailOpen,
		maxScroll,
		count: entries.length,
		rect,
		onClose,
		mapMouse,
	});
	stateRef.current = { detailOpen, maxScroll, count: entries.length, rect, onClose, mapMouse };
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
			if (delta === 0) return;
			if (s.detailOpen) setScroll((v) => Math.max(0, Math.min(s.maxScroll, v + delta)));
			else setSelected((v) => Math.max(0, Math.min(s.count - 1, v + Math.sign(delta))));
		});
	}, []);

	const step = (direction: 1 | -1): void => {
		setSelected((v) => Math.max(0, Math.min(entries.length - 1, v + direction)));
		setScroll(0);
	};
	const back = (): void => {
		const next = popFocus(focus);
		setScroll(0);
		if (focusOwner(next) === null) onClose();
		else setFocus(next);
	};

	useInput((input, key) => {
		if (!detailOpen) {
			if (key.escape || input === "q") back();
			else if (key.upArrow || input === "k") step(-1);
			else if (key.downArrow || input === "j") step(1);
			else if (key.pageUp) setSelected((v) => Math.max(0, v - bodyHeight));
			else if (key.pageDown) setSelected((v) => Math.min(entries.length - 1, v + bodyHeight));
			else if (input === "g") setSelected(0);
			else if (input === "G") setSelected(Math.max(0, entries.length - 1));
			else if ((key.return || key.rightArrow || input === "l") && entry) {
				setFocus(pushFocus(focus, DETAIL));
				setScroll(0);
			}
			return;
		}
		if (key.escape || key.leftArrow || input === "h" || input === "q") back();
		else if (key.upArrow || input === "k") setScroll(Math.max(0, scrollTop - 1));
		else if (key.downArrow || input === "j") setScroll(Math.min(maxScroll, scrollTop + 1));
		else if (key.pageUp) setScroll(Math.max(0, scrollTop - Math.max(1, bodyHeight - 1)));
		else if (key.pageDown) setScroll(Math.min(maxScroll, scrollTop + Math.max(1, bodyHeight - 1)));
		else if (input === "g") setScroll(0);
		else if (input === "G") setScroll(maxScroll);
		else if (input === "n" || key.tab) step(key.shift ? -1 : 1);
		else if (input === "p") step(-1);
	});

	const listTitle = `Yard & aux inspector — ${entries.length} ${entries.length === 1 ? "entry" : "entries"}`;
	let content: { title: string; body: string[]; scrollbar: string[] | null; footer: string };
	if (entries.length === 0) {
		content = {
			title: listTitle,
			body: [paint("No Yard runs or aux invocations in this thread yet.", { dim: true })],
			scrollbar: null,
			footer: "Esc close",
		};
	} else if (!detailOpen || !entry) {
		const top = Math.max(
			0,
			Math.min(index - Math.floor(bodyHeight / 2), entries.length - bodyHeight),
		);
		const body = entries.slice(top, top + bodyHeight).map((e, i) => {
			const sel = top + i === index;
			const caret = sel ? paint("❯ ", tokens.selectionCaret) : "  ";
			const label = sel ? paint(e.label, tokens.selectedRow) : e.label;
			return `${caret}${"  ".repeat(e.depth)}${paint(e.glyph, e.color)} ${label}`;
		});
		content = {
			title: listTitle,
			body,
			scrollbar: renderScrollbar(entries.length, bodyHeight, top),
			footer: "↑/↓ j/k select · Enter open · g/G ends · Esc close",
		};
	} else {
		const header = inspectorEntryLabel(entry, entryThread, nowMs);
		content = {
			title: `Yard & aux inspector (${index + 1}/${entries.length}) › ${entry.glyph} ${header}`,
			body: rows.slice(scrollTop, scrollTop + bodyHeight),
			scrollbar: renderScrollbar(rows.length, bodyHeight, scrollTop),
			footer: "↑/↓ j/k scroll · PgUp/PgDn page · g/G ends · n/p next/prev · Esc back",
		};
	}
	const screen = compositeFloatingPane(
		baseLines,
		renderFloatingPane(rect, content),
		rect,
		Math.max(1, height),
		Math.max(1, width),
	);
	return (
		<Box flexDirection="column" height={height} overflow="hidden">
			{screen.map((row, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional screen slots
				<Text key={`row-${i}`} wrap="truncate">
					{row.length > 0 ? row : " "}
				</Text>
			))}
		</Box>
	);
}
