import { Box, Text } from "ink";
import type React from "react";
import { memo, useRef } from "react";
import { useSpinnerFrame } from "../util/frame-clock";
import type { TranscriptLine, TranscriptLineImage } from "../util/viewport";

export interface ViewportRowProps {
	line: TranscriptLine;
	/** The row as painted (selection or search highlights applied). */
	text: string;
	/** Transcript width beside the scrollbar. */
	columns: number;
}

/** Why a ViewportRow rendered: first render, a spinner-clock tick, or new props. */
export type ViewportRowRenderCause = "mount" | "frame" | "props";

let renderObserver: ((itemKey: string, cause: ViewportRowRenderCause) => void) | null = null;

/**
 * Report every ViewportRow render, with its cause, to `observer` until the
 * returned function is called. Test probe for #761/#793: a spinner tick must
 * re-render only the live header row, never a settled transcript row, and a
 * live-tail rebuild that leaves a row's content unchanged must not re-render it.
 */
export function observeViewportRowRenders(
	observer: (itemKey: string, cause: ViewportRowRenderCause) => void,
): () => void {
	renderObserver = observer;
	return () => {
		if (renderObserver === observer) renderObserver = null;
	};
}

function sameImages(
	a: readonly TranscriptLineImage[] | undefined,
	b: readonly TranscriptLineImage[] | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((image, i) => image.hash === b[i].hash && image.col === b[i].col);
}

/**
 * Rows compare by what they paint, not by line identity (#793): the live tail
 * re-flattens into fresh `TranscriptLine` objects on every rebuild (a stdout
 * flush, the highlighter warming up), and an identity check re-rendered every
 * row of every live card each time. The `live` formatter is identity-stable
 * per item (transcript-lines caches it), so a changed formatter is a real change.
 */
function samePaint(prev: ViewportRowProps, next: ViewportRowProps): boolean {
	return (
		prev.text === next.text &&
		prev.columns === next.columns &&
		prev.line.itemKey === next.line.itemKey &&
		prev.line.text === next.line.text &&
		prev.line.live === next.line.live &&
		sameImages(prev.line.images, next.line.images)
	);
}
/**
 * One row of the fullscreen transcript viewport (#761). Memoized on what the
 * row paints, so a ChatView re-render leaves unchanged rows alone. A live
 * card's header row (`line.live`) owns the 4 Hz spinner-clock subscription and
 * repaints itself, so a tick re-renders that leaf only. A highlighted live row
 * shows its frozen text so the highlight ranges line up.
 */
export const ViewportRow = memo(function ViewportRow({
	line,
	text,
}: ViewportRowProps): React.ReactElement {
	const live = text === line.text ? line.live : undefined;
	const frame = useSpinnerFrame(live !== undefined);
	const lastFrame = useRef<number | null>(null);
	if (renderObserver) {
		const cause: ViewportRowRenderCause =
			lastFrame.current === null ? "mount" : lastFrame.current !== frame ? "frame" : "props";
		renderObserver(line.itemKey, cause);
	}
	lastFrame.current = frame;
	const shown = live ? live(frame) : text;
	return <Text wrap="truncate">{shown.length > 0 ? shown : " "}</Text>;
}, samePaint);

export interface ViewportRowsProps {
	lines: readonly TranscriptLine[];
	/** Transcript index of `lines[0]`; rows key on their transcript slot. */
	top: number;
	/** Paints the row at transcript index `index` (selection or search highlights). */
	paint: (line: TranscriptLine, index: number) => string;
	/** One glyph per viewport row, or null when no bar shows. */
	scrollbar: readonly string[] | null;
	/** Transcript width beside the scrollbar. */
	columns: number;
}

/**
 * The viewport's rows plus the scrollbar as ONE dim text column beside them.
 * Ink walks, measures and writes every node on every frame even when React
 * skips the subtree, so a per-row `Box > Box > Text + Text` scrollbar cost
 * four nodes per row on each spinner tick. Ink applies a Text's color
 * transform per line, so the joined column paints the same cells.
 */
export function ViewportRows({
	lines,
	top,
	paint,
	scrollbar,
	columns,
}: ViewportRowsProps): React.ReactElement {
	const rows = lines.map((line, i) => (
		<ViewportRow
			// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional slots in the viewport window
			key={top + i}
			line={line}
			text={paint(line, top + i)}
			columns={columns}
		/>
	));
	if (!scrollbar || lines.length === 0) return <>{rows}</>;
	return (
		<Box flexDirection="row">
			<Box flexDirection="column" width={columns} flexShrink={0}>
				{rows}
			</Box>
			<Text dimColor>{scrollbar.slice(0, lines.length).join("\n")}</Text>
		</Box>
	);
}
