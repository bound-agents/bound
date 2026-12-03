import type { Message } from "@bound/shared";
import { Box, Text } from "ink";
import type React from "react";
import type { StreamingOutput } from "../hooks/useStreamingOutput";
import { tokens } from "../theme";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { MessageBlock } from "./MessageBlock";

/**
 * Keep the tail of `text` that fits in `maxRows` visual rows at `width`
 * columns. Returns the kept text and how many source lines were dropped, so
 * the default (`<Static>`) layout can bound the dynamic area while a long
 * answer streams — an unbounded dynamic region taller than the terminal
 * strands its top in scrollback.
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

/** Rows the reasoning gets when the block is bounded. */
const REASONING_ROW_SHARE = 4;

/**
 * Live streaming reasoning (dim, tail-clamped) and assistant text (markdown,
 * under the agent header) for the turn in progress (#409). Cleared by
 * {@link useStreamingOutput} once the persisted assistant row lands.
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
	const hasReasoning = output.reasoning.trim().length > 0;
	if (!hasText && !hasReasoning) return null;
	const bounded = maxRows !== undefined;
	const budget = bounded ? Math.max(3, maxRows) : Number.POSITIVE_INFINITY;
	// Text gets the budget; reasoning shrinks to a few rows once text arrives.
	const reasoningBudget = hasText ? Math.min(REASONING_ROW_SHARE, budget) : budget - 1;
	const contentWidth = Math.max(10, terminalColumns - 3);
	const reasoning = hasReasoning
		? clampStreamingTail(
				stripTerminalControlSequences(output.reasoning).trim(),
				contentWidth,
				reasoningBudget,
			)
		: null;
	const reasoningRows = reasoning
		? Math.min(
				reasoningBudget,
				reasoning.text
					.split("\n")
					.reduce((n, line) => n + Math.max(1, Math.ceil([...line].length / contentWidth)), 0),
			) + 1
		: 0;
	// Header row + markdown slack come out of the text's share.
	const textBudget = budget - reasoningRows - (reasoning && hasText ? 1 : 0) - 2;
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
			{reasoning && (
				<Box flexDirection="column" marginBottom={message ? 1 : 0}>
					<Text color={tokens.scrollIndicator} dimColor italic>
						{`∴ thinking${reasoning.hiddenLines > 0 ? ` · ${reasoning.hiddenLines} earlier line${reasoning.hiddenLines === 1 ? "" : "s"}` : ""}`}
					</Text>
					<Box paddingLeft={2}>
						<Text dimColor italic>
							{reasoning.text}
						</Text>
					</Box>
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
