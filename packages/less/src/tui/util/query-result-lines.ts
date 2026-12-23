import { tokens } from "../theme";
import { paint } from "./fullscreen-layout";
import type { QueryResultView, QueryViewCell } from "./query-result-view";
import { stripTerminalControlSequences } from "./terminal-control";
import { clipCells } from "./tool-result-format";
import { expandTabs } from "./wrap";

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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Hard-wrap by terminal cells without normalizing or splitting graphemes. */
function* visualRows(text: string, width: number): Generator<string> {
	for (const line of text.split("\n")) {
		if (Bun.stringWidth(line) <= width) {
			yield line;
			continue;
		}
		let start = 0;
		let cells = 0;
		for (const { segment, index } of graphemes.segment(line)) {
			const size = Bun.stringWidth(segment);
			if (cells + size > width && index > start) {
				yield line.slice(start, index);
				start = index;
				cells = 0;
			}
			cells += size;
		}
		yield line.slice(start);
	}
}

/** SQLite's stored Uint8Array text is comma-separated decimal bytes. */
function blobText(value: string): string {
	const bytes = value === "" ? [] : value.split(",");
	if (bytes.some((byte) => !/^\d{1,3}$/.test(byte) || Number(byte) > 255)) {
		return `Hex unavailable for this stored BLOB: ${value}`;
	}
	const hex = bytes.map((byte) => Number(byte).toString(16).padStart(2, "0")).join("");
	return `${bytes.length} ${bytes.length === 1 ? "byte" : "bytes"}${hex ? ` · hex\n${hex}` : ""}`;
}

/**
 * Format full-value records straight to scrollable terminal lines. Only the
 * inspector's visible slice becomes Ink nodes; opening a wide result no
 * longer builds an offscreen Ink/Yoga tree for every cell.
 */
export function formatQueryResultLines(view: QueryResultView, width: number): string[] {
	const lines: string[] = [];
	const total = view.rows.length;
	const valueWidth = Math.max(1, width - 2);
	const columns = view.columns.map((name) => expandTabs(stripTerminalControlSequences(name)));
	for (const notice of view.notices) {
		for (const line of visualRows(notice, width)) lines.push(paint(line, tokens.warningNotice));
	}
	if (view.rawText !== undefined) {
		if (view.rawText.length === 0) lines.push(paint("No stored text remains.", { dim: true }));
		else {
			const raw = stripTerminalControlSequences(view.rawText)
				.split("\n")
				.map((line) => expandTabs(line))
				.join("\n");
			for (const line of visualRows(raw, width)) lines.push(line);
		}
	} else if (total === 0) lines.push(paint("no rows", { dim: true }));
	for (const [r, row] of view.rows.entries()) {
		if (lines.length > 0) lines.push("");
		lines.push(paint(clipCells(`row ${r + 1} of ${total}`, width), { dim: true, bold: true }));
		for (const [c, cell] of row.entries()) {
			const label = TYPE_LABEL[cell.type];
			const names = (columns[c] ?? "").split("\n");
			for (const [i, name] of names.entries()) {
				const suffix = label && i === names.length - 1 ? ` · ${label}` : "";
				const room = Math.max(0, width - Bun.stringWidth(suffix));
				lines.push(
					paint(room > 0 ? clipCells(name, room) : "", { color: tokens.queryColumn, bold: true }) +
						paint(clipCells(suffix, width), { dim: true }),
				);
			}
			const shown =
				cell.type === "blob"
					? blobText(cell.value)
					: cell.type === "null"
						? "NULL"
						: cell.value === ""
							? '""'
							: cell.value;
			const style = {
				color: TYPE_COLOR[cell.type],
				dim: cell.type === "null" || cell.value === "",
				italic: cell.type === "null",
			};
			for (const line of visualRows(expandTabs(stripTerminalControlSequences(shown)), valueWidth)) {
				lines.push(line.length > 0 ? `  ${paint(line, style)}` : "");
			}
		}
	}
	return lines;
}
