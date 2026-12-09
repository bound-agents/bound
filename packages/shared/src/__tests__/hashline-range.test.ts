import { describe, expect, it } from "bun:test";
import { formatWithHashes, resolveAnchorRange, toHashlineLines } from "../hashline";

const DOC = "alpha\nbeta\n\ngamma\nbeta\n";

function anchorOf(line: number): string {
	const row = formatWithHashes(DOC).split("\n")[line - 1];
	return row.slice(0, row.indexOf("|"));
}

describe("toHashlineLines", () => {
	it("mirrors formatWithHashes field by field", () => {
		const rendered = formatWithHashes(DOC).split("\n");
		const lines = toHashlineLines(DOC);
		expect(lines).toHaveLength(rendered.length);
		for (const [i, l] of lines.entries()) {
			expect(`${l.line}:${l.hash}|${l.text}`).toBe(rendered[i]);
		}
		expect(lines[2]?.hash).toBe("0000");
		expect(toHashlineLines("")).toEqual([]);
	});
});

describe("resolveAnchorRange", () => {
	it("resolves a single anchor to a one-line range", () => {
		expect(resolveAnchorRange(DOC, anchorOf(4))).toEqual({ ok: true, startLine: 4, endLine: 4 });
	});

	it("resolves a start/end pair", () => {
		expect(resolveAnchorRange(DOC, anchorOf(1), anchorOf(4))).toEqual({
			ok: true,
			startLine: 1,
			endLine: 4,
		});
	});

	it("disambiguates duplicate lines by line-hint proximity after drift", () => {
		const shifted = `inserted\n${DOC}`;
		// "beta" appears at lines 3 and 6 after the insert; hint 5 picks 6.
		const result = resolveAnchorRange(shifted, anchorOf(5));
		expect(result).toEqual({ ok: true, startLine: 6, endLine: 6 });
	});

	it("rejects malformed, missing, and inverted anchors", () => {
		expect(resolveAnchorRange(DOC, "nope").ok).toBe(false);
		expect(resolveAnchorRange(DOC, "1:ffff").ok).toBe(false);
		const inverted = resolveAnchorRange(DOC, anchorOf(4), anchorOf(1));
		expect(inverted.ok).toBe(false);
		if (!inverted.ok) expect(inverted.error).toContain("before start");
	});
});
