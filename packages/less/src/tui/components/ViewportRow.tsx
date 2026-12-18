import { Box, Text } from "ink";
import type React from "react";
import { memo, useRef } from "react";
import { useSpinnerFrame } from "../util/frame-clock";
import type { TranscriptLine, TranscriptLineImage } from "../util/viewport";

export interface ViewportRowProps {
	line: TranscriptLine;
	/** The row as painted (selection or search highlights applied). */
	text: string;
	/** This row's scrollbar cell, when the scrollbar shows. */
	scrollbarCell?: string;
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
		prev.scrollbarCell === next.scrollbarCell &&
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
	scrollbarCell,
	columns,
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
	const body = <Text wrap="truncate">{shown.length > 0 ? shown : " "}</Text>;
	if (scrollbarCell === undefined) return body;
	return (
		<Box flexDirection="row">
			<Box width={columns} flexShrink={0}>
				{body}
			</Box>
			<Text dimColor>{scrollbarCell}</Text>
		</Box>
	);
}, samePaint);
