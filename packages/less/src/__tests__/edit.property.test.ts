import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeLineHash } from "@bound/shared";
import fc, { type Arbitrary } from "fast-check";
import { editTool } from "../tools/edit";
import { findStringOccurrences } from "../tools/match";

const word = fc.constantFrom("", "0", "1", "-1", "__proto__", "0:0000|", "⋯", "🐻", " ", " 1");
type Generated<T> = T extends Arbitrary<infer Value> ? Value : never;
const endpoint = fc.record({
	source: fc.nat(10),
	drift: fc.integer({ min: -3, max: 3 }),
	form: fc.constantFrom("hint", "hint", "exact", "bare", "invalid"),
});
const batch = fc.array(
	fc.record({
		start: endpoint,
		end: fc.option(endpoint, { nil: undefined }),
		content: fc.array(word, { maxLength: 3 }).map((lines) => lines.join("\n")),
	}),
	{ minLength: 1, maxLength: 3 },
);
const records = (file: string) =>
	file.match(/[^\n]*\n|[^\n]+$/g)?.map((row) => row.replace(/\n$/, "")) ?? [];

test("edit batches refine an original-coordinate line model across success and rejection", async () => {
	const dir = mkdtempSync(join(tmpdir(), "edit-property-"));
	const path = join(dir, "scenario.txt");
	try {
		await fc.assert(
			fc.asyncProperty(
				fc.array(word, { maxLength: 8 }),
				fc.boolean(),
				fc.array(batch, { minLength: 3, maxLength: 12 }),
				fc.boolean(),
				async (initial, terminated, batches, eager) => {
					let model = initial.join("\n") + (initial.length && terminated ? "\n" : "");
					writeFileSync(path, model);
					for (const edits of batches) {
						const rows = records(model);
						const materialize = ({ source, drift, form }: Generated<typeof endpoint>) => {
							const from = source % Math.max(rows.length, 1);
							const hash = computeLineHash(rows[from] ?? "");
							const hint = Math.max(0, from + (form === "hint" ? drift : 0));
							const anchor =
								form === "invalid" ? `0:${hash}` : form === "bare" ? hash : `${hint + 1}:${hash}`;
							const candidates = rows.flatMap((row, index) =>
								computeLineHash(row) === hash ? [index] : [],
							);
							if (form !== "bare")
								candidates.sort((a, b) => Math.abs(a - hint) - Math.abs(b - hint));
							return { anchor, index: form === "invalid" ? -1 : (candidates[0] ?? -1) };
						};
						const ranges = edits.map(({ start, end, content }) => ({
							first: materialize(start),
							last: materialize(end ?? start),
							content,
						}));
						const covered = rows.map((_, i) =>
							ranges.filter(({ first, last }) => i >= first.index && i <= last.index),
						);
						const valid =
							ranges.every(({ first, last }) => first.index >= 0 && last.index >= first.index) &&
							covered.every((entry) => entry.length <= 1);
						const result = await editTool(
							{
								file_path: path,
								edits: ranges.map(({ first, last, content }) => ({
									start: first.anchor,
									end: last.anchor,
									content,
								})),
							},
							new AbortController().signal,
							dir,
						);
						expect(!!result.isError).toBe(!valid);
						if (valid) {
							const next: string[] = [];
							const preview: string[] = [];
							for (const [i, owners] of covered.entries()) {
								const edit = owners[0];
								if (!edit) next.push(rows[i]);
								else if (edit.first.index === i && edit.content !== "") {
									const replacement = edit.content.split("\n");
									preview.push(
										replacement
											.map(
												(line, offset) =>
													`${next.length + offset + 1}:${computeLineHash(line)}|${line}`,
											)
											.join("\n"),
									);
									next.push(...replacement);
								}
							}
							model =
								next.join("\n") +
								(next.length && (model.endsWith("\n") || next.at(-1) === "") ? "\n" : "");
							const body = result.content[1];
							if (body.type !== "text") throw new Error("expected edit summary");
							expect(body.text.split("\n\nNew content (fresh anchors):\n")[1]).toBe(
								preview.length ? preview.join("\n⋯\n") : undefined,
							);
						}
						if (eager) expect(readFileSync(path, "utf8")).toBe(model);
					}
					expect(readFileSync(path, "utf8")).toBe(model);
				},
			),
			{ numRuns: 90 },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("literal occurrence matching is leftmost, non-overlapping, and newline-aware", () => {
	const document = fc
		.array(fc.oneof(word, fc.constant("\n", "\r\n", "aa")), { maxLength: 20 })
		.map((a) => a.join(""));
	fc.assert(
		fc.property(document, document, fc.nat(30), fc.nat(15), (text, unrelated, offset, size) => {
			for (const needle of [unrelated, text.slice(offset, offset + size)]) {
				const occurrences: { line: number; lineText: string }[] = [];
				let firstFree = 0;
				for (let i = 0; needle && i < text.length; i++) {
					if (i < firstFree || text.slice(i, i + needle.length) !== needle) continue;
					const line = text.slice(0, i).split("\n").length;
					occurrences.push({ line, lineText: text.split("\n")[line - 1] });
					firstFree = i + needle.length;
				}
				expect(findStringOccurrences(text, needle)).toEqual({
					count: occurrences.length,
					occurrences,
				});
			}
		}),
		{ numRuns: 160 },
	);
});
