import {
	parsePartialToolArgs,
	type StreamingToolInput,
	tailPreview,
} from "@bound/shared/streaming-tool-input";
import { Box, Text } from "ink";
import type React from "react";
import { useSpinnerFrame } from "../util/frame-clock";
import { cellWidth, fitCells, paint } from "../util/fullscreen-layout";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { classifyTool, displayToolName } from "../util/tool-names";
import { isLocalToolCall } from "../util/tool-target";
import { formatLiveHeaderChrome, liveArgsAnsi } from "./ToolCallCard";

/** Argument rows shown per streaming call; keeps the dynamic region short. */
const MAX_FIELD_ROWS = 4;

export interface StreamingToolInputCardProps {
	input: StreamingToolInput;
	terminalColumns: number;
	/** Epoch ms when this streaming input started, for elapsed time in fullscreen snapshots. */
	startTime?: number;
	/** Optional spinner frame index for stateless fullscreen snapshots. */
	spinnerFrame?: number;
	/** This client's host name, for the tool-name locality style. */
	localHost?: string | null;
}

/**
 * One-line-per-field preview of a tool call whose arguments are still
 * streaming from the model (#246). String values are unescaped and collapsed
 * to their newest single-line tail so a long file body or script shows what is
 * arriving right now without growing the live region. Chrome (glyph, elapsed,
 * tool name, field keys) follows the committed cards' muted hierarchy (#626).
 */
export function StreamingToolInputCard({
	input,
	terminalColumns,
	startTime,
	spinnerFrame,
	localHost,
}: StreamingToolInputCardProps): React.ReactElement {
	const clockFrame = useSpinnerFrame(spinnerFrame === undefined);
	return (
		<Box flexDirection="column">
			<Text wrap="truncate-end">
				{formatStreamingToolInputHeader({
					input,
					frame: spinnerFrame ?? clockFrame,
					startTime: startTime ?? Date.now(),
					terminalColumns,
					localHost,
				})}
			</Text>
			<StreamingToolInputFields input={input} terminalColumns={terminalColumns} />
		</Box>
	);
}

/** The card's spinner label parts (`write`, `writing arguments…`), sanitized. */
function streamingToolInputLabel(input: StreamingToolInput): { name: string; state: string } {
	// Name, keys, and values all come from model-emitted JSON; a decoded
	// "\u001b[2J" in any of them must not reach the terminal.
	const name = stripTerminalControlSequences(displayToolName(input.name || "tool"));
	const state = input.completed
		? input.completed.isError
			? "failed"
			: "completed"
		: input.done
			? "ready"
			: "writing arguments…";
	return { name, state };
}

/** Whether a streaming call targets this client's host, once its `target` argument has arrived. */
function streamingInputIsLocal(
	input: StreamingToolInput,
	localHost: string | null | undefined,
): boolean {
	const target = parsePartialToolArgs(input.partialArgs).find((f) => f.key === "target")?.value;
	return isLocalToolCall(input.name, { targetHost: target, localHost });
}

/**
 * The streaming card's header as ONE ANSI row of at most `terminalColumns`
 * cells: colored glyph, dim elapsed + tool name, and the dim status. A row
 * that would overflow falls back to the plain label cut to the width, so the
 * live region's row accounting never sees a wrapped header (#535).
 */
export function formatStreamingToolInputHeader(options: {
	input: StreamingToolInput;
	frame: number;
	startTime: number;
	terminalColumns: number;
	now?: number;
	/** This client's host name; a call targeting it gets the local name style. */
	localHost?: string | null;
}): string {
	const elapsed = Math.max(0, Math.floor(((options.now ?? Date.now()) - options.startTime) / 1000));
	const { name, state } = streamingToolInputLabel(options.input);
	const columns = Math.max(1, options.terminalColumns);
	const plain = `${"⠋"} ${elapsed}s ${name} ${state}`;
	if (cellWidth(plain) > columns) return fitCells(plain, columns).trimEnd();
	const local = streamingInputIsLocal(options.input, options.localHost);
	return formatLiveHeaderChrome(options.frame, elapsed, name, local, state);
}

/**
 * The card's argument rows — frame-independent, so fullscreen snapshots cache
 * them per (partialArgs, done) and only re-format the spinner line per frame.
 * Keys are muted chrome; a shell `command` or query `sql` value highlights
 * like its committed header once it is present.
 */
export function StreamingToolInputFields({
	input,
	terminalColumns,
}: {
	input: StreamingToolInput;
	terminalColumns: number;
}): React.ReactElement | null {
	const shown = parsePartialToolArgs(input.partialArgs).slice(-MAX_FIELD_ROWS);
	if (shown.length === 0) return null;
	const kind = classifyTool(input.name || "");
	return (
		<Box flexDirection="column">
			{shown.map((field) => {
				const key = stripTerminalControlSequences(field.key);
				const prefix = `  ${key}: `;
				const width = Math.max(8, terminalColumns - prefix.length - 1);
				const flat = stripTerminalControlSequences(field.value).replace(/\s*\n\s*/g, " ⏎ ");
				const tail = tailPreview(flat, width);
				const code =
					(kind === "shell" && field.key === "command") ||
					(kind === "query" && field.key === "sql");
				return (
					<Text key={field.key} wrap="truncate">
						{paint(prefix, { dim: true })}
						{code ? liveArgsAnsi(input.name, tail) : tail}
					</Text>
				);
			})}
		</Box>
	);
}
