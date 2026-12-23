import { Box, Text } from "ink";
import type React from "react";
import { tokens } from "../theme";
import type { QueryResultView, QueryViewCell } from "../util/query-result-view";
import { stripTerminalControlSequences } from "../util/terminal-control";
import { expandTabs, wrapLinesAtWidth } from "../util/wrap";

const TYPE_LABEL: Record<QueryViewCell["type"], string> = {
	number: "number",
	text: "text",
	null: "NULL",
	blob: "blob",
	unknown: "",
};

const TYPE_COLOR: Record<QueryViewCell["type"], string | undefined> = {
	number: tokens.queryNumber,
	text: tokens.queryText,
	null: tokens.queryNull,
	blob: tokens.queryBlob,
	unknown: undefined,
};

/** Visual rows of one value, every line kept and hard-wrapped to `width`. */
function valueRows(value: string, width: number): string[] {
	const lines = stripTerminalControlSequences(value)
		.split("\n")
		.map((line) => expandTabs(line));
	return wrapLinesAtWidth(lines, width);
}

/** SQLite's stored Uint8Array text is comma-separated decimal bytes. */
function blobRows(value: string, width: number): string[] {
	const bytes = value === "" ? [] : value.split(",");
	if (bytes.some((byte) => !/^\d{1,3}$/.test(byte) || Number(byte) > 255)) {
		return valueRows(`Hex unavailable for this stored BLOB: ${value}`, width);
	}
	const hex = bytes.map((byte) => Number(byte).toString(16).padStart(2, "0")).join("");
	return valueRows(
		`${bytes.length} ${bytes.length === 1 ? "byte" : "bytes"}${hex ? ` · hex\n${hex}` : ""}`,
		width,
	);
}

/**
 * A stored query result as one record per row: each column's name, its
 * SQLite type, and the complete value. Text, numbers, and NULL differ by
 * color and by label, so `7` and `"7"` stay distinguishable on a monochrome
 * terminal too.
 */
export function QueryResultRecords({
	view,
	width,
}: {
	view: QueryResultView;
	width: number;
}): React.ReactElement {
	const valueWidth = Math.max(8, width - 2);
	const total = view.rows.length;
	return (
		<Box flexDirection="column" width={width}>
			{view.notices.map((notice) => (
				<Text key={notice} color={tokens.warningNotice} wrap="wrap">
					{notice}
				</Text>
			))}
			{view.rawText !== undefined ? (
				view.rawText.length === 0 ? (
					<Text dimColor>No stored text remains.</Text>
				) : (
					valueRows(view.rawText, width).map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: wrapped rows are positional
						<Text key={i} wrap="truncate">
							{line || " "}
						</Text>
					))
				)
			) : total === 0 ? (
				<Text dimColor>no rows</Text>
			) : null}
			{view.rows
				.map((row, r) => ({ row, r, id: `row-${r + 1}` }))
				.map(({ row, r, id }) => (
					<Box
						key={id}
						flexDirection="column"
						marginTop={r === 0 && view.notices.length === 0 ? 0 : 1}
					>
						<Text dimColor bold wrap="truncate-end">
							row {r + 1} of {total}
						</Text>
						{row.map((cell, c) => {
							const column = stripTerminalControlSequences(view.columns[c] ?? "");
							const label = TYPE_LABEL[cell.type];
							const shown =
								cell.type === "blob"
									? blobRows(cell.value, valueWidth)
									: cell.type === "null"
										? ["NULL"]
										: cell.value === ""
											? ['""']
											: valueRows(cell.value, valueWidth);
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
								<Box key={c} flexDirection="column">
									<Text wrap="truncate-end">
										<Text color={tokens.queryColumn} bold>
											{column}
										</Text>
										{label ? <Text dimColor> · {label}</Text> : null}
									</Text>
									{shown.map((line, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: wrapped rows are positional
										<Text key={i} wrap="truncate">
											{"  "}
											<Text
												color={TYPE_COLOR[cell.type]}
												dimColor={cell.type === "null" || cell.value === ""}
												italic={cell.type === "null"}
											>
												{line.length > 0 ? line : " "}
											</Text>
										</Text>
									))}
								</Box>
							);
						})}
					</Box>
				))}
		</Box>
	);
}
