import { describe, expect, it } from "bun:test";
import { renderScrollbar, SCROLLBAR_THUMB, SCROLLBAR_TRACK } from "../tui/util/fullscreen";
import {
	BASE_FOCUS,
	cellWidth,
	compositeFloatingPane,
	fitCells,
	floatingPaneContainsCell,
	floatingPaneRect,
	focusOwner,
	paint,
	paneBodyWidth,
	popFocus,
	pushFocus,
	renderFloatingPane,
	tokensToAnsi,
} from "../tui/util/fullscreen-layout";

const plain = (s: string) => Bun.stripANSI(s);

describe("floatingPaneRect (#417)", () => {
	it("insets the pane with margins on a roomy terminal", () => {
		const rect = floatingPaneRect(120, 40);
		expect(rect).toEqual({
			top: 2,
			left: 6,
			width: 108,
			height: 36,
			innerWidth: 106,
			innerHeight: 34,
		});
		expect(paneBodyWidth(rect)).toBe(105);
	});

	it("shrinks margins on small terminals and never loses the body", () => {
		expect(floatingPaneRect(40, 10)).toMatchObject({ top: 1, left: 1, width: 38, height: 8 });
		const tiny = floatingPaneRect(10, 4);
		expect(tiny).toMatchObject({ top: 0, left: 0, width: 10, height: 4, innerHeight: 2 });
		const absurd = floatingPaneRect(1, 1);
		expect(absurd.innerWidth).toBeGreaterThanOrEqual(1);
		expect(absurd.innerHeight).toBeGreaterThanOrEqual(1);
	});
});

describe("ANSI-safe cell fitting (#417)", () => {
	it("measures wide characters as two cells and escapes as zero", () => {
		expect(cellWidth("日本")).toBe(4);
		expect(cellWidth(paint("abc", { color: "red", bold: true }))).toBe(3);
		expect(cellWidth("\u001B]8;;https://x.test\u001B\\link\u001B]8;;\u001B\\")).toBe(4);
	});

	it("truncates and pads to an exact width without splitting a wide char or an escape", () => {
		const fitted = fitCells("a日本語", 4);
		expect(cellWidth(fitted)).toBe(4);
		expect(plain(fitted)).toBe("a日 ");
		const styled = fitCells(paint("hello world", "cyan"), 5);
		expect(plain(styled)).toBe("hello");
		// The closing SGR survives the cut, so nothing bleeds into the border.
		expect(styled.endsWith("\u001B[0m")).toBe(true);
		expect(fitCells("x", 3)).toBe("x  ");
	});

	it("turns shiki token rows into styled ANSI", () => {
		const out = tokensToAnsi([
			{ content: "const", offset: 0, color: "#ff0000", fontStyle: 2 },
			{ content: " x", offset: 5 },
		]);
		expect(out).toContain("\u001B[1;38;2;255;0;0mconst\u001B[0m");
		expect(plain(out)).toBe("const x");
	});
});

describe("renderFloatingPane + compositeFloatingPane (#417)", () => {
	const rect = floatingPaneRect(60, 12);
	const scrollbar = renderScrollbar(40, rect.innerHeight, 0);

	it("draws a rounded frame with title, scrollbar rail, and footer at exact width", () => {
		const body = Array.from({ length: rect.innerHeight }, (_, i) => `body ${i}`);
		const pane = renderFloatingPane(rect, {
			title: "Inspector › aux",
			body,
			scrollbar,
			footer: "Esc back",
		});
		expect(pane).toHaveLength(rect.height);
		for (const row of pane) expect(cellWidth(row)).toBe(rect.width);
		const rows = pane.map(plain);
		expect(rows[0].startsWith("╭─ Inspector › aux ")).toBe(true);
		expect(rows[0].endsWith("─╮")).toBe(true);
		expect(rows[rows.length - 1].startsWith("╰─ Esc back ")).toBe(true);
		expect(rows[rows.length - 1].endsWith("╯")).toBe(true);
		expect(rows[1].startsWith("│body 0")).toBe(true);
		// The rail sits in the last inner column, thumb first (scrolled to top).
		expect(rows[1].at(-2)).toBe(SCROLLBAR_THUMB);
		expect(rows[rows.length - 2].at(-2)).toBe(SCROLLBAR_TRACK);
	});

	it("leaves the rail blank when the body fits", () => {
		const pane = renderFloatingPane(rect, { title: "t", body: ["x"], scrollbar: null, footer: "" });
		const row = plain(pane[1]);
		expect(row.at(-2)).toBe(" ");
		expect(cellWidth(pane[1])).toBe(rect.width);
	});

	it("splices the pane over dimmed base lines, keeping wide chars and escapes aligned", () => {
		const base = Array.from({ length: 12 }, (_, i) =>
			i === 3
				? paint(`漢字漢字${"y".repeat(60)}`, "green")
				: `${String(i).padStart(2, "0")}${"x".repeat(70)}`,
		);
		const pane = renderFloatingPane(rect, {
			title: "T",
			body: [paint("styled body", { color: "magenta", underline: true })],
			scrollbar,
			footer: "F",
		});
		const screen = compositeFloatingPane(base, pane, rect, 12, 60);
		expect(screen).toHaveLength(12);
		for (const row of screen) expect(cellWidth(row)).toBe(60);
		// Outside the pane: the transcript, dimmed and stripped of its own color.
		expect(screen[0].startsWith("\u001B[2m00xx")).toBe(true);
		expect(plain(screen[0])).toBe(`00${"x".repeat(58)}`);
		// Inside: base edges, then the pane border at exactly rect.left.
		const row = plain(screen[rect.top + 1]);
		expect(row.slice(0, rect.left)).toBe(
			`${String(rect.top + 1).padStart(2, "0")}${"x".repeat(70)}`.slice(0, rect.left),
		);
		expect([...row][rect.left]).toBe("│");
		// Row 3 has a wide char straddling the left edge: replaced by a space.
		const wide = plain(screen[3]);
		expect(cellWidth(wide)).toBe(60);
		// Index by cells, not code points: 漢 is one code point, two cells.
		expect(cellWidth(wide.slice(0, wide.indexOf("│")))).toBe(rect.left);
		expect(wide.startsWith("漢 ")).toBe(true);
		expect(screen[3]).not.toContain("\u001B[32m");
	});
});

describe("focus stack (#417)", () => {
	it("the top layer owns input and Esc pops back to the base", () => {
		expect(focusOwner(BASE_FOCUS)).toBeNull();
		let stack = pushFocus(BASE_FOCUS, "inspector");
		expect(focusOwner(stack)).toBe("inspector");
		stack = pushFocus(stack, "detail");
		expect(focusOwner(stack)).toBe("detail");
		expect(pushFocus(stack, "detail")).toBe(stack);
		stack = popFocus(stack);
		expect(focusOwner(stack)).toBe("inspector");
		stack = popFocus(stack);
		expect(focusOwner(stack)).toBeNull();
		expect(popFocus(stack)).toBe(stack);
	});
});

describe("floatingPaneContainsCell (#444)", () => {
	it("covers the pane and its border in 1-based cells, nothing outside", () => {
		const rect = floatingPaneRect(40, 10); // top 1, left 1, 38x8
		expect(floatingPaneContainsCell(rect, 2, 2)).toBe(true);
		expect(floatingPaneContainsCell(rect, 39, 9)).toBe(true);
		expect(floatingPaneContainsCell(rect, 1, 5)).toBe(false);
		expect(floatingPaneContainsCell(rect, 40, 5)).toBe(false);
		expect(floatingPaneContainsCell(rect, 10, 1)).toBe(false);
		expect(floatingPaneContainsCell(rect, 10, 10)).toBe(false);
	});
});
