import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	applyHashlineEdits,
	computeLineHash,
	formatWithHashes,
	parseAnchor,
	resolveAnchor,
} from "../hashline";

const line = fc.constantFrom("0", "1", "-1", "", "__proto__", " :| ", "\t", "😀", "!\u9fad");

test("read anchors track nearest duplicate through CRLF line drift and rejected batches", () => {
	const op = fc.record({
		mode: fc.constantFrom("insert", "read", "edit", "overlap", "bad"),
		at: fc.nat(40),
		line,
	});
	fc.assert(
		fc.property(
			fc.array(line, { minLength: 1, maxLength: 8 }),
			fc.array(op, { minLength: 3, maxLength: 12 }),
			(initial, ops) => {
				let lines = initial.map((s) => `${s}\r`);
				let source = `${lines.join("\n")}\n`;
				let saved = `1:${computeLineHash(lines[0])}`;
				let savedHash = computeLineHash(lines[0]);
				let hint = 1;
				for (const step of ops) {
					const index = step.at % lines.length;
					if (step.mode === "read") {
						const rendered = formatWithHashes(source, index + 1, 1);
						expect(rendered).toBe(`${index + 1}:${computeLineHash(lines[index])}|${lines[index]}`);
						saved = rendered.slice(0, rendered.indexOf("|"));
						savedHash = computeLineHash(lines[index]);
						hint = index + 1;
					} else if (step.mode === "insert") {
						lines.splice(index, 0, `${step.line}\r`);
						const parts = source.split("\n");
						parts.splice(index, 0, `${step.line}\r`);
						source = parts.join("\n");
					} else {
						const candidates = lines.flatMap((s, i) =>
							computeLineHash(s) === savedHash ? [i] : [],
						);
						candidates.sort((a, b) => Math.abs(a + 1 - hint) - Math.abs(b + 1 - hint) || a - b);
						const nearest = candidates[0];
						const edit = { start: saved, end: saved, content: `${step.line}\r` };
						const result = applyHashlineEdits(
							source,
							step.mode === "edit"
								? [edit]
								: [edit, step.mode === "overlap" ? edit : { ...edit, end: "-1:0000" }],
						);
						if (nearest === undefined || step.mode !== "edit") expect(result.ok).toBe(false);
						else {
							lines = lines.map((s, i) => (i === nearest ? edit.content : s));
							expect(result).toEqual({
								ok: true,
								content: `${lines.join("\n")}\n`,
								regions: [{ startLine: nearest + 1, lineCount: 1 }],
							});
							if (result.ok) source = result.content;
						}
						const bare = resolveAnchor(lines, { line: undefined, hash: savedHash });
						const first = lines.findIndex((s) => computeLineHash(s) === savedHash);
						if (first === -1) expect(bare.ok).toBe(false);
						else expect(bare).toEqual({ ok: true, index: first });
					}
				}
				expect(source).toBe(`${lines.join("\n")}\n`);
			},
		),
		{ numRuns: 120 },
	);
});

test("blank anchors cannot collide with nonblank content", () => {
	fc.assert(
		fc.property(fc.constantFrom("!\u9fad", "0", "1", "-1", "__proto__", "|"), (s) => {
			expect(computeLineHash(s)).not.toBe("0000");
			expect(resolveAnchor([s, "\r"], { line: 1, hash: "0000" })).toEqual({ ok: true, index: 1 });
		}),
		{ numRuns: 24 },
	);
});

test("deleting every anchored line produces an empty file, not a blank line", () => {
	fc.assert(
		fc.property(
			fc.array(line, { minLength: 1, maxLength: 8 }),
			fc.constantFrom("\n", "\r\n"),
			(lines, eol) => {
				const source = lines.join(eol) + eol;
				const start = `1:${computeLineHash(lines[0])}`;
				const end = `${lines.length}:${computeLineHash(lines[lines.length - 1])}`;
				expect(applyHashlineEdits(source, [{ start, end, content: "" }])).toEqual({
					ok: true,
					content: "",
					regions: [{ startLine: 1, lineCount: 0 }],
				});
			},
		),
		{ numRuns: 50 },
	);
});

test("line hints either round-trip as exact positive integers or are rejected", () => {
	fc.assert(
		fc.property(fc.integer({ min: -16, max: 16 }), (delta) => {
			const n = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(delta);
			const expected = delta <= 0 ? { line: Number(n), hash: "0000" } : null;
			expect(parseAnchor(`${n}:0000`)).toEqual(expected);
		}),
		{ numRuns: 50 },
	);
});
