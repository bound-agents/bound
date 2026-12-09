import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	PINNED_VIEWPORT,
	scrollViewport,
	type TranscriptLine,
	type ViewportState,
	viewportAtTop,
	viewportWindow,
} from "../tui/util/viewport";
import { expandTabs, wrapLineAtWidth, wrapLinesAtWidth } from "../tui/util/wrap";
import { type StyledRun, wrapStyledRuns } from "../tui/util/wrap-styled";

const keys = ["", "0", "1", "-1", "__proto__", "1:0000|x"] as const;
const token = fc.constantFrom("0", "1", "-1", "|", ":", "🐻", "界", "e\u0301", "👨‍👩‍👧‍👦");

test("plain wrapping preserves codepoints; hanging rows add only their indent", () => {
	fc.assert(
		fc.property(
			fc.array(fc.oneof(token, fc.constant(",", " ", "\t")), { maxLength: 30 }),
			fc.integer({ min: 0, max: 12 }),
			(letters, width) => {
				const input = letters.join("");
				const rows = wrapLineAtWidth(input, width);
				expect(rows.join("")).toBe(input);
				if (width > 0) {
					expect(rows).toHaveLength(Math.max(1, Math.ceil([...input].length / width)));
					for (const row of rows) expect([...row].length).toBeLessThanOrEqual(width);
				}
				const prefix = "0 | 1 | ";
				const hanging = wrapLinesAtWidth([prefix + input], prefix.length + width + 1);
				expect(hanging[0].startsWith(prefix)).toBe(true);
				for (const row of hanging.slice(1))
					expect(row.startsWith(" ".repeat(prefix.length))).toBe(true);
				expect(hanging.map((row) => row.slice(prefix.length)).join("")).toBe(input);
				expect(expandTabs(input, width)).toBe(input.split("\t").join(" ".repeat(width)));
			},
		),
		{ numRuns: 110 },
	);
});

function decoratedCells(runs: StyledRun[]) {
	return runs.flatMap(({ text, ...style }) => [...text].map((char) => ({ char, ...style })));
}

test("styled wrapping preserves original characters and metadata at cell-width boundaries", () => {
	const run = fc.record({
		text: fc
			.array(fc.oneof(token, fc.constant(" ", "\t")), { maxLength: 7 })
			.map((a) => a.join("")),
		bold: fc.boolean(),
		dim: fc.boolean(),
		hyperlink: fc.option(fc.constant("https://example.invalid/link"), { nil: undefined }),
	});
	fc.assert(
		fc.property(fc.array(run, { maxLength: 7 }), fc.integer({ min: 2, max: 12 }), (runs, width) => {
			const lines = wrapStyledRuns(runs, width);
			const expanded = runs.map((run) => ({ ...run, text: run.text.split("\t").join("    ") }));
			const nonSpace = (cells: ReturnType<typeof decoratedCells>) =>
				cells.filter(({ char }) => char !== " ");
			expect(nonSpace(decoratedCells(lines.flat()))).toEqual(nonSpace(decoratedCells(expanded)));
			for (const [i, line] of lines.entries()) {
				const text = line.map((r) => r.text).join("");
				// SGR and OSC styling are applied by the caller; neither takes a cell.
				expect(Bun.stringWidth(`\x1b[1m${text}\x1b[22m`)).toBeLessThanOrEqual(width);
				if (i > 0) expect(text.startsWith(" ")).toBe(false);
			}
			const first = decoratedCells(lines[0]);
			expect(first).toEqual(decoratedCells(expanded).slice(0, first.length));
		}),
		{ numRuns: 140 },
	);
});

test("viewport tracks an item-relative anchor through resize, removal and scrolling", () => {
	const op = fc.record({
		kind: fc.constantFrom("rewrap", "resize", "jump", "scroll", "scroll"),
		key: fc.constantFrom(...keys),
		value: fc.integer({ min: -5, max: 12 }),
	});
	fc.assert(
		fc.property(fc.array(op, { minLength: 3, maxLength: 12 }), fc.boolean(), (ops, eager) => {
			const sizes = keys.map((_, i) => i + 1);
			const render = (): TranscriptLine[] =>
				keys.flatMap((itemKey, i) =>
					Array.from({ length: sizes[i] }, (_, j) => ({ itemKey, text: `${itemKey}:${j}` })),
				);
			let lines = render();
			let height = 5;
			let state: ViewportState = PINNED_VIEWPORT;
			let anchor: { key: string; rank: number; count: number; fallback: number } | undefined;
			const clamp = (index: number) => Math.max(0, Math.min(index, lines.length - height));
			const top = () => {
				if (!anchor) return clamp(lines.length);
				const captured = anchor;
				const indices = lines.flatMap((line, index) =>
					line.itemKey === captured.key ? [index] : [],
				);
				return clamp(
					indices[
						Math.min(
							indices.length - 1,
							Math.round((captured.rank / captured.count) * indices.length),
						)
					] ?? captured.fallback,
				);
			};
			const observe = () => {
				const start = top();
				const visible = lines.filter((_, i) => i >= start && i < start + height);
				const linesBelow = lines.length - start - visible.length;
				expect(viewportWindow(state, lines, height)).toEqual({
					top: start,
					visible,
					linesBelow,
					pinned: linesBelow === 0,
				});
			};
			for (const { kind, key, value } of ops) {
				if (kind === "rewrap") {
					sizes[keys.indexOf(key)] = Math.max(0, value);
					lines = render();
				} else if (kind === "resize") height = Math.max(1, value);
				else if (kind === "jump" || value !== 0) {
					const at = clamp(kind === "jump" ? value : top() + value);
					state =
						kind === "jump"
							? viewportAtTop(lines, height, value)
							: scrollViewport(state, lines, height, value);
					if (at === clamp(lines.length)) anchor = undefined;
					else {
						const item = lines[at].itemKey;
						anchor = {
							key: item,
							fallback: at,
							rank: lines.slice(0, at).filter((row) => row.itemKey === item).length,
							count: sizes[keys.indexOf(item as (typeof keys)[number])],
						};
					}
				} else state = scrollViewport(state, lines, height, 0);
				if (eager) observe();
			}
			observe();
		}),
		{ numRuns: 160 },
	);
});
