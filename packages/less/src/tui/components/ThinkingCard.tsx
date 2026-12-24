import { Box, Text } from "ink";
import type React from "react";
import { tokens } from "../theme";
import {
	formatThinkingHeader,
	THINKING_TAIL_ROWS,
	thinkingCardView,
	thinkingIsClipped,
} from "../util/thinking";

/** Columns the card body loses to its indent. */
export const THINKING_CARD_INDENT = 2;

export interface ThinkingCardProps {
	/** Reasoning text (control sequences already stripped). */
	text: string;
	/** Columns available to the card. */
	width: number;
	/** Body row budget; defaults to {@link THINKING_TAIL_ROWS}. */
	maxRows?: number;
	/** Committed cards advertise the inspector when the tail clips; live ones never do. */
	inspectable?: boolean;
}

/**
 * `∴ thinking · N lines` header over a dim tail of the reasoning (#653). Live
 * (StreamingOutputBlock) and committed (MessageBlock) cards render through
 * this component with the same row math, so the handoff keeps its height.
 */
export function ThinkingCard({
	text,
	width,
	maxRows = THINKING_TAIL_ROWS,
	inspectable = false,
}: ThinkingCardProps): React.ReactElement {
	const bodyWidth = Math.max(1, width - THINKING_CARD_INDENT);
	const view = thinkingCardView(text, bodyWidth, maxRows);
	const showInspect = inspectable && thinkingIsClipped(view, text);
	return (
		<Box flexDirection="column">
			<Text color={tokens.scrollIndicator} dimColor italic wrap="truncate-end">
				{formatThinkingHeader(view.totalLines, showInspect)}
			</Text>
			<Box paddingLeft={THINKING_CARD_INDENT} width={width}>
				<Text dimColor italic>
					{view.tail}
				</Text>
			</Box>
		</Box>
	);
}
