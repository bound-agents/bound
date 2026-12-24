import type { Message } from "@bound/shared";
import { Box, Text } from "ink";
import type React from "react";
import type { StreamingOutput } from "../hooks/useStreamingOutput";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { THINKING_TAIL_ROWS, thinkingCardRows, thinkingCardView } from "../util/thinking";
import { MessageBlock } from "./MessageBlock";
import { THINKING_CARD_INDENT, ThinkingCard } from "./ThinkingCard";

/**
 * Keep the tail of `text` that fits in `maxRows` visual rows at `width`
 * columns. Returns the kept text and how many source lines were dropped, so
 * a caller can bound the block while a long answer streams.
 */
export function clampStreamingTail(
	text: string,
	width: number,
	maxRows: number,
): { text: string; hiddenLines: number } {
	if (!Number.isFinite(maxRows)) return { text, hiddenLines: 0 };
	const lines = text.split("\n");
	const cols = Math.max(1, width);
	let rows = 0;
	let start = lines.length;
	while (start > 0) {
		const next = Math.max(1, Math.ceil([...lines[start - 1]].length / cols));
		if (rows + next > Math.max(1, maxRows) && start < lines.length) break;
		rows += next;
		start--;
	}
	return { text: lines.slice(start).join("\n"), hiddenLines: start };
}

export interface StreamingOutputBlockProps {
	output: StreamingOutput;
	threadId: string;
	terminalColumns: number;
	cwd: string;
	agentName?: string | null;
	auxAgentName?: string | null;
	/** Row budget for the whole block; unbounded when omitted (fullscreen viewport). */
	maxRows?: number;
}

/**
 * Live streaming reasoning (a condensed `∴ thinking` card, #653) and assistant
 * text (markdown, under the agent header) for the turn in progress (#409).
 * Cleared by {@link useStreamingOutput} once the persisted assistant row lands.
 */
export function StreamingOutputBlock({
	output,
	threadId,
	terminalColumns,
	cwd,
	agentName,
	auxAgentName,
	maxRows,
}: StreamingOutputBlockProps): React.ReactElement | null {
	const hasText = output.text.trim().length > 0;
	const reasoningText = stripTerminalControlSequences(output.reasoning).trim();
	const hasReasoning = reasoningText.length > 0;
	if (!hasText && !hasReasoning) return null;
	const bounded = maxRows !== undefined;
	const budget = bounded ? Math.max(3, maxRows) : Number.POSITIVE_INFINITY;
	// The card body matches the committed card's (MessageBlock content width).
	const cardWidth = Math.max(10, Math.max(20, terminalColumns - 1) - 2);
	const contentWidth = Math.max(10, terminalColumns - 3);
	// The reasoning card never outgrows its tail, and shrinks further on a
	// short live region so it can't push the dynamic area past the terminal.
	const reasoningBudget = Math.max(1, Math.min(THINKING_TAIL_ROWS, budget - 1));
	const reasoningRows = hasReasoning
		? thinkingCardRows(
				thinkingCardView(reasoningText, cardWidth - THINKING_CARD_INDENT, reasoningBudget),
			)
		: 0;
	// Header row + markdown slack come out of the text's share.
	const textBudget = budget - reasoningRows - (hasReasoning && hasText ? 1 : 0) - 2;
	const text = hasText ? clampStreamingTail(output.text, contentWidth, textBudget) : null;
	const message: Message | null = text
		? {
				id: "live:stream",
				thread_id: threadId,
				role: "assistant",
				content: text.text,
				model_id: null,
				tool_name: null,
				created_at: new Date(0).toISOString(),
				modified_at: null,
				host_origin: "",
				exit_code: null,
				metadata: null,
				deleted: 0,
			}
		: null;
	return (
		<Box flexDirection="column">
			{hasReasoning && (
				<Box flexDirection="column" marginBottom={message ? 1 : 0}>
					<ThinkingCard text={reasoningText} width={cardWidth} maxRows={reasoningBudget} />
				</Box>
			)}
			{message && text && (
				<Box flexDirection="column">
					{text.hiddenLines > 0 && (
						<Text dimColor>
							{`… ${text.hiddenLines} earlier line${text.hiddenLines === 1 ? "" : "s"} streaming`}
						</Text>
					)}
					<MessageBlock
						message={message}
						terminalColumns={terminalColumns}
						cwd={cwd}
						agentName={agentName}
						auxAgentName={auxAgentName}
					/>
				</Box>
			)}
		</Box>
	);
}
