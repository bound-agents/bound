import type { BoundClient } from "@bound/client";
import type { Message } from "@bound/shared";
import { Box, Text, useInput } from "ink";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { tokens } from "../theme";
import { onFullscreenMouse, wheelScrollDelta } from "../util/fullscreen";
import {
	type AuxThreadState,
	buildYardInspectorDetailRows,
	type YardInspectorEntry,
} from "../util/yard-inspector";
import { TokenSpan } from "./HighlightedCode";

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
	/** Entry key to preselect (e.g. the Yard card that was clicked). */
	initialKey?: string | null;
	/** Wall clock for live durations; tests freeze it. */
	now?: () => number;
}

/**
 * Fullscreen Yard/aux Inspector overlay (#406), opened with Ctrl+O. Two
 * levels, like `/inspect`:
 * - list: every Yard run, its effects (indented), and every standalone aux
 *   invocation — status glyph, name, duration, aux thread id.
 * - detail: the selected entry at full fidelity — the whole program, every
 *   effect's full args/output, and for aux runs the aux thread's messages,
 *   fetched live (and re-polled while the run is still going).
 *
 * Keys: ↑/↓ or j/k move (list) / scroll (detail); Enter opens; PgUp/PgDn
 * page; g/G ends; n/p step to the next/previous entry without leaving the
 * detail; Esc walks back (detail → list → close). The wheel scrolls too.
 */
export function YardInspectorOverlay({
	entries,
	client,
	width,
	height,
	onClose,
	initialKey = null,
	now = Date.now,
}: YardInspectorOverlayProps): React.ReactElement {
	const [selected, setSelected] = useState(() => {
		const index = initialKey ? entries.findIndex((e) => e.key === initialKey) : -1;
		return index >= 0 ? index : Math.max(0, entries.length - 1);
	});
	const [detailOpen, setDetailOpen] = useState(initialKey !== null && entries.length > 0);
	const [scroll, setScroll] = useState(0);
	const [threads, setThreads] = useState<ReadonlyMap<string, AuxThreadState>>(new Map());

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

	const bodyWidth = Math.max(10, width - 2);
	// Chrome: title + entry header + hint, plus the two scroll indicators.
	const bodyHeight = Math.max(1, height - 5);
	// `now()` is read per render: the host re-renders with fresh entries on
	// its own clock, so running durations advance without a tick here.
	const nowMs = now();
	const rows = useMemo(
		() =>
			detailOpen && entry
				? buildYardInspectorDetailRows(
						entry,
						bodyWidth,
						entry.auxRun ? threads.get(entry.auxRun.threadId) : undefined,
						nowMs,
					)
				: [],
		[detailOpen, entry, bodyWidth, threads, nowMs],
	);
	const maxScroll = Math.max(0, rows.length - bodyHeight);
	const scrollTop = Math.min(scroll, maxScroll);

	const stateRef = useRef({ detailOpen, maxScroll, count: entries.length });
	stateRef.current = { detailOpen, maxScroll, count: entries.length };
	useEffect(
		() =>
			onFullscreenMouse((events) => {
				const delta = wheelScrollDelta(events);
				if (delta === 0) return;
				const s = stateRef.current;
				if (s.detailOpen) setScroll((v) => Math.max(0, Math.min(s.maxScroll, v + delta)));
				else setSelected((v) => Math.max(0, Math.min(s.count - 1, v + Math.sign(delta))));
			}),
		[],
	);

	const step = (direction: 1 | -1): void => {
		setSelected((v) => Math.max(0, Math.min(entries.length - 1, v + direction)));
		setScroll(0);
	};

	useInput((input, key) => {
		if (!detailOpen) {
			if (key.escape || input === "q") onClose();
			else if (key.upArrow || input === "k") step(-1);
			else if (key.downArrow || input === "j") step(1);
			else if (key.pageUp) setSelected((v) => Math.max(0, v - bodyHeight));
			else if (key.pageDown) setSelected((v) => Math.min(entries.length - 1, v + bodyHeight));
			else if (input === "g") setSelected(0);
			else if (input === "G") setSelected(Math.max(0, entries.length - 1));
			else if ((key.return || key.rightArrow || input === "l") && entry) {
				setDetailOpen(true);
				setScroll(0);
			}
			return;
		}
		if (key.escape || key.leftArrow || input === "h" || input === "q") {
			setDetailOpen(false);
			setScroll(0);
		} else if (key.upArrow || input === "k") setScroll(Math.max(0, scrollTop - 1));
		else if (key.downArrow || input === "j") setScroll(Math.min(maxScroll, scrollTop + 1));
		else if (key.pageUp) setScroll(Math.max(0, scrollTop - Math.max(1, bodyHeight - 1)));
		else if (key.pageDown) setScroll(Math.min(maxScroll, scrollTop + Math.max(1, bodyHeight - 1)));
		else if (input === "g") setScroll(0);
		else if (input === "G") setScroll(maxScroll);
		else if (input === "n" || key.tab) step(key.shift ? -1 : 1);
		else if (input === "p") step(-1);
	});

	const title = (
		<Text bold color={tokens.yardStripe} wrap="truncate-end">
			Yard &amp; aux inspector — {entries.length} {entries.length === 1 ? "entry" : "entries"}
		</Text>
	);

	if (entries.length === 0) {
		return (
			<Box flexDirection="column" height={height} overflow="hidden">
				{title}
				<Text dimColor>No Yard runs or aux invocations in this thread yet.</Text>
				<Text dimColor>Esc close</Text>
			</Box>
		);
	}

	if (!detailOpen || !entry) {
		const listHeight = Math.max(1, height - 2);
		const top = Math.max(
			0,
			Math.min(index - Math.floor(listHeight / 2), entries.length - listHeight),
		);
		const visible = entries.slice(top, top + listHeight);
		return (
			<Box flexDirection="column" height={height} overflow="hidden">
				{title}
				<Box flexDirection="column" height={listHeight} overflow="hidden">
					{visible.map((e, i) => {
						const sel = top + i === index;
						return (
							<Text key={e.key} wrap="truncate-end" color={sel ? tokens.selectedRow : undefined}>
								{sel ? "❯ " : "  "}
								{"  ".repeat(e.depth)}
								<Text color={e.color}>{e.glyph}</Text> {e.label}
							</Text>
						);
					})}
				</Box>
				<Text dimColor wrap="truncate-end">
					↑/↓ j/k select · Enter open · g/G ends · Esc close
				</Text>
			</Box>
		);
	}

	const visibleRows = rows.slice(scrollTop, scrollTop + bodyHeight);
	const below = Math.max(0, rows.length - scrollTop - visibleRows.length);
	return (
		<Box flexDirection="column" height={height} overflow="hidden">
			{title}
			<Text wrap="truncate-end">
				<Text color={entry.color}>{entry.glyph}</Text> {entry.label}
				<Text dimColor>
					{" "}
					({index + 1}/{entries.length})
				</Text>
			</Text>
			<Text color={tokens.scrollIndicator}>{scrollTop > 0 ? `↑ ${scrollTop} more` : " "}</Text>
			<Box flexDirection="column" height={bodyHeight} overflow="hidden" paddingLeft={2}>
				{visibleRows.map((row, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: rows are keyed by absolute scroll offset
					<TokenSpan key={`row-${scrollTop + i}`} tokens={row} />
				))}
			</Box>
			<Text color={tokens.scrollIndicator}>{below > 0 ? `↓ ${below} more` : " "}</Text>
			<Text dimColor wrap="truncate-end">
				↑/↓ j/k scroll · PgUp/PgDn page · g/G ends · n/p next/prev · Esc back
			</Text>
		</Box>
	);
}
