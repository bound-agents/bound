import { Box, Text } from "ink";
import type React from "react";
import { memo } from "react";
import { useSpinnerFrame } from "../util/frame-clock";
import type { TranscriptLine } from "../util/viewport";

export interface ViewportRowProps {
	line: TranscriptLine;
	/** The row as painted (selection or search highlights applied). */
	text: string;
	/** This row's scrollbar cell, when the scrollbar shows. */
	scrollbarCell?: string;
	/** Transcript width beside the scrollbar. */
	columns: number;
}

let renderObserver: ((itemKey: string) => void) | null = null;

/**
 * Report every ViewportRow render to `observer` until the returned function
 * is called. Test probe for #761: a spinner tick must re-render only the live
 * header row, never a settled transcript row.
 */
export function observeViewportRowRenders(observer: (itemKey: string) => void): () => void {
	renderObserver = observer;
	return () => {
		if (renderObserver === observer) renderObserver = null;
	};
}

/**
 * One row of the fullscreen transcript viewport (#761). Memoized on the line
 * object and its painted text, so a ChatView re-render leaves settled rows
 * alone. A live card's header row (`line.live`) owns the 4 Hz spinner-clock
 * subscription and repaints itself, so a tick re-renders that leaf only. A
 * highlighted live row shows its frozen text so the highlight ranges line up.
 */
export const ViewportRow = memo(function ViewportRow({
	line,
	text,
	scrollbarCell,
	columns,
}: ViewportRowProps): React.ReactElement {
	const live = text === line.text ? line.live : undefined;
	const frame = useSpinnerFrame(live !== undefined);
	renderObserver?.(line.itemKey);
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
});
