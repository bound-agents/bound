import { describe, expect, it } from "bun:test";
import {
	formatQueryTsv,
	parseFramedQueryResult,
	QUERY_RESULT_METADATA_KEY,
	readQueryResultMetadata,
} from "../query-result";

const wrap = (metadata: unknown) => JSON.stringify({ [QUERY_RESULT_METADATA_KEY]: metadata });

describe("query result framing (#666)", () => {
	it("keeps the plain TSV text the model has always read", () => {
		const { text } = formatQueryTsv(
			["a", "b"],
			[
				[1, "x"],
				[null, "y"],
			],
		);
		expect(text).toBe("a\tb\n1\tx\n\ty\n");
	});

	it("round-trips NULL, empty text, numbers, and numeric-looking text by type", () => {
		const { text, metadata } = formatQueryTsv(
			["n", "s", "maybe"],
			[
				[7, "7", null],
				[1.5, "", "NULL"],
			],
		);
		expect(metadata.column_types).toBe("nt*");
		const framed = parseFramedQueryResult(text, metadata);
		expect(framed?.columns).toEqual(["n", "s", "maybe"]);
		expect(framed?.rows).toEqual([
			[
				{ value: "7", type: "number" },
				{ value: "7", type: "text" },
				{ value: "", type: "null" },
			],
			[
				{ value: "1.5", type: "number" },
				{ value: "", type: "text" },
				{ value: "NULL", type: "text" },
			],
		]);
	});

	it("recovers values with embedded tabs and newlines exactly", () => {
		const long = `first line\n\tindented\r\nlast ${"é☃".repeat(500)}`;
		const { text, metadata } = formatQueryTsv(
			["id", "body\tcol"],
			[
				[1, long],
				[2, "plain"],
			],
		);
		expect(metadata.spans?.["0"]).toEqual([1, long.length]);
		expect(metadata.spans?.h).toEqual([2, 8]);
		const framed = parseFramedQueryResult(text, metadata);
		expect(framed?.columns).toEqual(["id", "body\tcol"]);
		expect(framed?.rows[0][1].value).toBe(long);
		expect(framed?.rows[1][1].value).toBe("plain");
	});

	it("rejects text the framing no longer matches", () => {
		const { text, metadata } = formatQueryTsv(["a"], [["x\ny"]]);
		expect(parseFramedQueryResult(text.slice(0, -2), metadata)).toBeNull();
		expect(parseFramedQueryResult(`${text.slice(0, -1)}!`, metadata)).toBeNull();
	});

	it("records the tool's row cap", () => {
		expect(formatQueryTsv(["a"], [[1]], { rowCap: 1000 }).metadata.row_cap).toBe(1000);
		expect(formatQueryTsv(["a"], [[1]]).metadata.row_cap).toBeUndefined();
	});

	it("reads the sidecar from a metadata bag and tolerates junk", () => {
		const { metadata } = formatQueryTsv(["a"], [[1]]);
		expect(readQueryResultMetadata(wrap(metadata))).toEqual(metadata);
		expect(readQueryResultMetadata(null)).toBeNull();
		expect(readQueryResultMetadata("{nope")).toBeNull();
		expect(readQueryResultMetadata(wrap({ v: 2 }))).toBeNull();
		expect(readQueryResultMetadata(JSON.stringify({ other: 1 }))).toBeNull();
	});
});
