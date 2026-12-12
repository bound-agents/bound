import {
	parsePartialToolArgs,
	type StreamingToolInput,
	tailPreview,
} from "@bound/shared/streaming-tool-input";
import { Box, Text } from "ink";
import type React from "react";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { displayToolName } from "../util/tool-names";
import { Spinner } from "./Spinner";

/** Argument rows shown per streaming call; keeps the dynamic region short. */
const MAX_FIELD_ROWS = 4;

export interface StreamingToolInputCardProps {
	input: StreamingToolInput;
	terminalColumns: number;
	/** Epoch ms when this streaming input started, for elapsed time in fullscreen snapshots. */
	startTime?: number;
	/** Optional spinner frame index for stateless fullscreen snapshots. */
	spinnerFrame?: number;
}

/**
 * One-line-per-field preview of a tool call whose arguments are still
 * streaming from the model (#246). String values are unescaped and collapsed
 * to their newest single-line tail so a long file body or script shows what is
 * arriving right now without growing the live region.
 */
export function StreamingToolInputCard({
	input,
	terminalColumns,
	startTime,
	spinnerFrame,
}: StreamingToolInputCardProps): React.ReactElement {
	return (
		<Box flexDirection="column">
			<Spinner label={streamingToolInputLabel(input)} startTime={startTime} frame={spinnerFrame} />
			<StreamingToolInputFields input={input} terminalColumns={terminalColumns} />
		</Box>
	);
}

/** The card's spinner label (`write writing arguments…`), sanitized. */
export function streamingToolInputLabel(input: StreamingToolInput): string {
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
	return `${name} ${state}`;
}

/**
 * The card's argument rows — frame-independent, so fullscreen snapshots cache
 * them per (partialArgs, done) and only re-format the spinner line per frame.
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
	return (
		<Box flexDirection="column">
			{shown.map((field) => {
				const key = stripTerminalControlSequences(field.key);
				const prefix = `  ${key}: `;
				const width = Math.max(8, terminalColumns - prefix.length - 1);
				const flat = stripTerminalControlSequences(field.value).replace(/\s*\n\s*/g, " ⏎ ");
				return (
					<Text key={field.key} dimColor wrap="truncate">
						{prefix}
						{tailPreview(flat, width)}
					</Text>
				);
			})}
		</Box>
	);
}
