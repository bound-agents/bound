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
}: StreamingToolInputCardProps): React.ReactElement {
	const fields = parsePartialToolArgs(input.partialArgs);
	// Name, keys, and values all come from model-emitted JSON; a decoded
	// "\u001b[2J" in any of them must not reach the terminal.
	const name = stripTerminalControlSequences(displayToolName(input.name || "tool"));
	const label = `${name} ${input.done ? "ready" : "writing arguments…"}`;
	const shown = fields.slice(-MAX_FIELD_ROWS);
	return (
		<Box flexDirection="column">
			<Spinner label={label} />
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
