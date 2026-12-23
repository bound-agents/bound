/**
 * Full-value view of a stored `query` result for the inspector pane (#666).
 * Built from the stored tool_result text plus its typed sidecar — never by
 * rerunning the SQL. When the sidecar is missing or no longer frames the
 * stored text (a cap cut it), the values fall back to the plain TSV, shown
 * untyped, and the reason stays visible as a notice.
 */
import {
	parseFramedQueryResult,
	type QueryCellType,
	readQueryResultMetadata,
} from "@bound/shared/query-result";
import { stripToolDuration } from "@bound/shared/strings";
import { parseQueryTable } from "./tool-result-format";

/**
 * The exact stored text of a query result: only the dispatch `[duration: …]`
 * suffix is removed. The transcript's display normalization (control-character
 * stripping, blank-row trimming) would change values and break the framing.
 */
export function storedQueryText(message: { content: string }): string {
	return stripToolDuration(message.content);
}

type QueryViewCellType = QueryCellType | "unknown";

export interface QueryViewCell {
	value: string;
	type: QueryViewCellType;
}

export interface QueryResultView {
	columns: string[];
	rows: QueryViewCell[][];
	/** True when every cell carries its SQLite storage class. */
	typed: boolean;
	/** Limits and fallbacks the operator must see (row cap, byte caps, untyped values). */
	notices: string[];
	/** Original untyped text when there is no table to display. */
	rawText?: string;
}

const ONE_MB_MARKER_RE = /\n\[output truncated at 1MB\]\n?$/;
const MIDDLE_CUT_RE =
	/\.\.\. \[truncated (\d+) bytes from middle; tool result exceeded (\d+)-byte cap[^\n]*\] \.\.\./;

const count = (n: number) => n.toLocaleString("en-US");

export function buildQueryResultView(
	raw: string,
	metadataJson: string | null | undefined,
): QueryResultView | null {
	const meta = readQueryResultMetadata(metadataJson);
	const notices: string[] = [];
	if (meta?.row_cap !== undefined) {
		notices.push(
			`The query tool stopped at its ${count(meta.row_cap)}-row limit; later rows were not returned.`,
		);
	}
	const framed = meta ? parseFramedQueryResult(raw, meta) : null;
	if (framed) return { ...framed, typed: true, notices };

	let text = raw;
	if (ONE_MB_MARKER_RE.test(text)) {
		notices.push("The query tool cut its output at 1 MB; the last row may be partial.");
		text = text.replace(ONE_MB_MARKER_RE, "\n");
	}
	const cut = MIDDLE_CUT_RE.exec(text);
	if (cut) {
		notices.push(
			`The ${count(Number(cut[2]))}-byte tool-result cap removed ${count(Number(cut[1]))} bytes from the middle.`,
		);
		text = text.replace(MIDDLE_CUT_RE, "");
	}
	const table = parseQueryTable(text.replace(/\n+$/, "").split("\n"));
	// Leave ordinary non-tabular results (e.g. query errors) to MessageBlock.
	// A framed or capped result still needs its warnings if no table survives.
	if (!table && !meta && notices.length === 0) return null;
	notices.push(
		meta
			? "Values are untyped: the stored text no longer matches its type information."
			: "Values are untyped: this result was stored without type information.",
	);
	if (!table) return { columns: [], rows: [], typed: false, notices, rawText: text };
	return {
		columns: table.columns,
		rows: table.rows.map((row) =>
			table.columns.map((_, c) => ({ value: row[c] ?? "", type: "unknown" as const })),
		),
		typed: false,
		notices,
	};
}
