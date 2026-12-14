/**
 * Typed framing for the read-only `query` tool's TSV output (#666).
 *
 * The model reads plain TSV: one header row, one row per result row, cells
 * joined by tabs, NULL written as an empty cell. That text alone cannot tell
 * NULL from an empty string, the number 7 from the text "7", or a value with
 * an embedded tab/newline from extra columns/rows. The tool therefore stores
 * a compact sidecar in the tool_result row's `metadata[QUERY_RESULT_METADATA_KEY]`
 * that carries each cell's SQLite storage class and the exact cell lengths of
 * any row whose values contain a tab or newline. A client holding the stored
 * text plus this sidecar recovers every value byte-exactly without rerunning
 * the SQL. When the stored text was cut afterwards (the universal tool-result
 * cap, the tool's own 1 MB cap), `chars` no longer matches and the framing is
 * reported as unusable rather than misaligned.
 */

export const QUERY_RESULT_METADATA_KEY = "query_result";

export type QueryCellType = "number" | "text" | "null" | "blob";

const TYPE_CODES: Record<QueryCellType, string> = { number: "n", text: "t", null: "z", blob: "b" };
const CODE_TYPES: Record<string, QueryCellType> = { n: "number", t: "text", z: "null", b: "blob" };
/** Column code for a column whose rows do not share one storage class. */
const MIXED = "*";
/** `spans` key for the header row; data rows use their zero-based index. */
const HEADER_KEY = "h";

interface QueryResultMetadata {
	v: 1;
	/** UTF-16 length of the exact TSV text this sidecar frames. */
	chars: number;
	/** Data rows in the result. */
	rows: number;
	/** One type code per column (`n` number, `t` text, `z` NULL, `b` blob, `*` mixed). */
	column_types: string;
	/** Per-row type codes over every column; present only when some column is mixed. */
	row_types?: string[];
	/** Cell lengths of rows (`h` = header) whose cells contain a tab or newline. */
	spans?: Record<string, number[]>;
	/** Row limit the tool stopped at when the statement had more rows. */
	row_cap?: number;
}

interface QueryCellValue {
	value: string;
	type: QueryCellType;
}

interface FramedQueryResult {
	columns: string[];
	rows: QueryCellValue[][];
}

function cellType(value: unknown): QueryCellType {
	if (value === null || value === undefined) return "null";
	if (typeof value === "number" || typeof value === "bigint") return "number";
	if (value instanceof Uint8Array || value instanceof ArrayBuffer) return "blob";
	return "text";
}

function cellText(value: unknown): string {
	return value === null || value === undefined ? "" : String(value);
}

/**
 * Format result rows as the tool's TSV text plus the typed sidecar framing
 * it. `rows[i][c]` is the raw SQLite value for `columns[c]`.
 */
export function formatQueryTsv(
	columns: readonly string[],
	rows: readonly (readonly unknown[])[],
	options: { rowCap?: number } = {},
): { text: string; metadata: QueryResultMetadata } {
	const lines: string[] = [];
	const spans: Record<string, number[]> = {};
	const frame = (key: string, cells: readonly string[]) => {
		if (cells.some((cell) => cell.includes("\t") || cell.includes("\n"))) {
			spans[key] = cells.map((cell) => cell.length);
		}
		lines.push(cells.join("\t"));
	};
	frame(HEADER_KEY, columns);
	const rowCodes = rows.map((row) => columns.map((_, c) => TYPE_CODES[cellType(row[c])]).join(""));
	rows.forEach((row, i) => {
		frame(
			String(i),
			columns.map((_, c) => cellText(row[c])),
		);
	});
	const columnTypes = columns
		.map((_, c) => {
			const first = rowCodes[0]?.[c] ?? TYPE_CODES.null;
			return rowCodes.every((codes) => codes[c] === first) ? first : MIXED;
		})
		.join("");
	const text = `${lines.join("\n")}\n`;
	const metadata: QueryResultMetadata = {
		v: 1,
		chars: text.length,
		rows: rows.length,
		column_types: columnTypes,
	};
	if (columnTypes.includes(MIXED)) metadata.row_types = rowCodes;
	if (Object.keys(spans).length > 0) metadata.spans = spans;
	if (options.rowCap !== undefined) metadata.row_cap = options.rowCap;
	return { text, metadata };
}

/** The sidecar from a tool_result row's `metadata` JSON; null when absent or malformed. */
export function readQueryResultMetadata(
	metadataJson: string | null | undefined,
): QueryResultMetadata | null {
	if (!metadataJson) return null;
	let bag: unknown;
	try {
		bag = JSON.parse(metadataJson);
	} catch {
		return null;
	}
	if (bag === null || typeof bag !== "object") return null;
	const meta = (bag as Record<string, unknown>)[QUERY_RESULT_METADATA_KEY];
	if (meta === null || typeof meta !== "object") return null;
	const m = meta as Record<string, unknown>;
	if (
		m.v !== 1 ||
		typeof m.chars !== "number" ||
		typeof m.rows !== "number" ||
		typeof m.column_types !== "string"
	) {
		return null;
	}
	if (m.row_types !== undefined && !Array.isArray(m.row_types)) return null;
	if (m.spans !== undefined && (m.spans === null || typeof m.spans !== "object")) return null;
	if (m.row_cap !== undefined && typeof m.row_cap !== "number") return null;
	return m as unknown as QueryResultMetadata;
}

/**
 * Recover every cell of `text` exactly using its sidecar. Null when the text
 * is not the one the sidecar framed (cut, edited, or inconsistent).
 */
export function parseFramedQueryResult(
	text: string,
	meta: QueryResultMetadata,
): FramedQueryResult | null {
	if (text.length !== meta.chars) return null;
	let pos = 0;
	const readRow = (key: string): string[] | null => {
		const span = meta.spans?.[key];
		if (span) {
			const cells: string[] = [];
			for (let c = 0; c < span.length; c++) {
				const len = span[c];
				if (!Number.isInteger(len) || len < 0 || pos + len > text.length) return null;
				cells.push(text.slice(pos, pos + len));
				pos += len;
				if (text[pos] !== (c === span.length - 1 ? "\n" : "\t")) return null;
				pos++;
			}
			return cells;
		}
		const end = text.indexOf("\n", pos);
		if (end < 0) return null;
		const cells = text.slice(pos, end).split("\t");
		pos = end + 1;
		return cells;
	};
	const columns = readRow(HEADER_KEY);
	if (!columns || meta.column_types.length !== columns.length) return null;
	const rows: QueryCellValue[][] = [];
	for (let i = 0; i < meta.rows; i++) {
		const cells = readRow(String(i));
		if (!cells || cells.length !== columns.length) return null;
		const row: QueryCellValue[] = [];
		for (let c = 0; c < cells.length; c++) {
			const columnCode = meta.column_types[c];
			const code = columnCode === MIXED ? meta.row_types?.[i]?.[c] : columnCode;
			const type = code === undefined ? undefined : CODE_TYPES[code];
			if (!type) return null;
			row.push({ value: cells[c], type });
		}
		rows.push(row);
	}
	return pos === text.length ? { columns, rows } : null;
}
