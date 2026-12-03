import { describe, expect, it } from "bun:test";
import {
	applyScrollAction,
	classifyScrollKey,
	createFullscreenTerminalController,
	ENTER_FULLSCREEN,
	EXIT_FULLSCREEN,
	formatFullscreenExitSummary,
	isFullscreenReservedInput,
	isSearchKey,
	isYankKey,
	parseSgrMouse,
	setFullscreenExitSummary,
	takeFullscreenExitSummary,
	WHEEL_SCROLL_LINES,
	wheelScrollDelta,
} from "../tui/util/fullscreen";
import { PINNED_VIEWPORT, resolveViewportTop, type TranscriptLine } from "../tui/util/viewport";
import { messageFixture as msg } from "./tui-message-fixtures";

const lines = (count: number): TranscriptLine[] =>
	Array.from({ length: count }, (_, i) => ({ itemKey: `item-${i}`, text: `line ${i}` }));

describe("parseSgrMouse", () => {
	it("parses wheel up and down", () => {
		expect(parseSgrMouse("\u001B[<64;10;5M")).toEqual([
			{ kind: "wheel", direction: "up", x: 10, y: 5 },
		]);
		expect(parseSgrMouse("\u001B[<65;3;4M")).toEqual([
			{ kind: "wheel", direction: "down", x: 3, y: 4 },
		]);
	});

	it("accepts a report whose leading ESC was already consumed", () => {
		expect(parseSgrMouse("[<64;1;1M")).toEqual([{ kind: "wheel", direction: "up", x: 1, y: 1 }]);
	});

	it("masks modifier bits so Shift/Ctrl+wheel still scrolls", () => {
		expect(parseSgrMouse("\u001B[<68;1;1M")?.[0]).toMatchObject({ kind: "wheel", direction: "up" });
		expect(parseSgrMouse("\u001B[<81;1;1M")?.[0]).toMatchObject({
			kind: "wheel",
			direction: "down",
		});
	});

	it("parses clicks as button events, press and release", () => {
		expect(parseSgrMouse("\u001B[<0;7;8M")).toEqual([
			{ kind: "button", button: 0, x: 7, y: 8, release: false },
		]);
		expect(parseSgrMouse("\u001B[<0;7;8m")?.[0]).toMatchObject({ release: true });
	});

	it("parses button-motion (bit 32) reports as drags", () => {
		expect(parseSgrMouse("\u001B[<32;12;3M")).toEqual([{ kind: "drag", button: 0, x: 12, y: 3 }]);
		// Shift held during the drag is masked like any modifier.
		expect(parseSgrMouse("\u001B[<36;1;2M")?.[0]).toMatchObject({ kind: "drag", button: 0 });
		// Motion with no button held (any-motion tracking) reports button 3.
		expect(parseSgrMouse("\u001B[<35;1;2M")?.[0]).toMatchObject({ kind: "drag", button: 3 });
	});

	it("parses several concatenated reports", () => {
		const events = parseSgrMouse("\u001B[<65;1;1M\u001B[<65;1;1M\u001B[<64;1;1M");
		expect(events).toHaveLength(3);
		expect(wheelScrollDelta(events ?? [])).toBe(WHEEL_SCROLL_LINES);
	});

	it("rejects anything that is not entirely mouse reports", () => {
		expect(parseSgrMouse("")).toBeNull();
		expect(parseSgrMouse("hello")).toBeNull();
		expect(parseSgrMouse("[<not a report")).toBeNull();
		expect(parseSgrMouse("\u001B[<64;1;1Mx")).toBeNull();
		expect(parseSgrMouse("\u001B[A")).toBeNull();
	});

	it("scrolls 3 lines per wheel tick", () => {
		expect(wheelScrollDelta(parseSgrMouse("\u001B[<64;1;1M") ?? [])).toBe(-3);
		expect(wheelScrollDelta(parseSgrMouse("\u001B[<65;1;1M") ?? [])).toBe(3);
		expect(wheelScrollDelta(parseSgrMouse("\u001B[<0;1;1M") ?? [])).toBe(0);
	});
});

describe("classifyScrollKey", () => {
	it("maps the scroll chords", () => {
		expect(classifyScrollKey("", { pageUp: true })).toEqual({ kind: "page", direction: -1 });
		expect(classifyScrollKey("", { pageDown: true })).toEqual({ kind: "page", direction: 1 });
		expect(classifyScrollKey("", { home: true })).toEqual({ kind: "top" });
		expect(classifyScrollKey("", { end: true })).toEqual({ kind: "bottom" });
		expect(classifyScrollKey("", { upArrow: true, shift: true })).toEqual({
			kind: "line",
			delta: -1,
		});
		expect(classifyScrollKey("", { downArrow: true, ctrl: true })).toEqual({
			kind: "line",
			delta: 1,
		});
		expect(classifyScrollKey("g", { meta: true })).toEqual({ kind: "top" });
		expect(classifyScrollKey("G", { meta: true })).toEqual({ kind: "bottom" });
		expect(classifyScrollKey("g", { meta: true, shift: true })).toEqual({ kind: "bottom" });
		expect(classifyScrollKey("g", { ctrl: true })).toEqual({ kind: "bottom" });
		expect(classifyScrollKey("G", { ctrl: true })).toEqual({ kind: "bottom" });
	});

	it("leaves normal typing and editing keys to the input", () => {
		expect(classifyScrollKey("g", {})).toBeNull();
		expect(classifyScrollKey("G", { shift: true })).toBeNull();
		expect(classifyScrollKey("", { upArrow: true })).toBeNull();
		expect(classifyScrollKey("", { downArrow: true })).toBeNull();
		expect(classifyScrollKey("b", { meta: true })).toBeNull();
		expect(isFullscreenReservedInput("hello", {})).toBe(false);
		expect(isFullscreenReservedInput("\u001B[<64;1;1M", {})).toBe(true);
		expect(isFullscreenReservedInput("\u001B[<0;1;1M", {})).toBe(true);
	});
});

describe("applyScrollAction", () => {
	const all = lines(100);
	it("pages with one line of overlap and re-pins at the bottom", () => {
		const up = applyScrollAction(PINNED_VIEWPORT, { kind: "page", direction: -1 }, all, 10);
		expect(resolveViewportTop(up, all, 10)).toBe(90 - 9);
		const back = applyScrollAction(up, { kind: "page", direction: 1 }, all, 10);
		expect(back.pinned).toBe(true);
	});

	it("jumps to top and bottom", () => {
		const top = applyScrollAction(PINNED_VIEWPORT, { kind: "top" }, all, 10);
		expect(resolveViewportTop(top, all, 10)).toBe(0);
		expect(applyScrollAction(top, { kind: "bottom" }, all, 10).pinned).toBe(true);
	});
});

describe("createFullscreenTerminalController", () => {
	it("enters once and restores once, in reverse order", () => {
		const writes: string[] = [];
		const controller = createFullscreenTerminalController((data) => writes.push(data));
		controller.restore();
		controller.enter();
		controller.enter();
		expect(controller.active).toBe(true);
		controller.restore();
		controller.restore();
		expect(writes).toEqual([ENTER_FULLSCREEN, EXIT_FULLSCREEN]);
		expect(ENTER_FULLSCREEN).toBe("\u001B[?1049h\u001B[?1000h\u001B[?1002h\u001B[?1006h");
		expect(EXIT_FULLSCREEN).toBe("\u001B[?1006l\u001B[?1002l\u001B[?1000l\u001B[?1049l");
	});

	it("swallows a write failure during shutdown", () => {
		let calls = 0;
		const controller = createFullscreenTerminalController(() => {
			calls++;
			if (calls > 1) throw new Error("closed");
		});
		controller.enter();
		expect(() => controller.restore()).not.toThrow();
		expect(controller.active).toBe(false);
	});
});

describe("formatFullscreenExitSummary", () => {
	it("counts turns and previews the last exchange", () => {
		const summary = formatFullscreenExitSummary("thread-9", [
			msg({ id: "u1", role: "user", content: "fix the bug\nplease" }),
			msg({ id: "c1", role: "tool_call", content: "[]" }),
			msg({ id: "a1", role: "assistant", content: "Fixed it." }),
		]);
		expect(summary).toContain("thread thread-9 · 1 user · 1 agent · 1 tool calls");
		expect(summary).toContain("last you:   fix the bug");
		expect(summary).toContain("last agent: Fixed it.");
		expect(summary).toContain("boundless --attach thread-9 --fullscreen");
		expect(summary.endsWith("\n")).toBe(true);
	});

	it("is drained exactly once", () => {
		setFullscreenExitSummary("bye\n");
		expect(takeFullscreenExitSummary()).toBe("bye\n");
		expect(takeFullscreenExitSummary()).toBeNull();
	});
});

describe("search and yank keys", () => {
	it("claims Ctrl+F and Alt+y for the viewport", () => {
		expect(isSearchKey("f", { ctrl: true })).toBe(true);
		expect(isSearchKey("f", {})).toBe(false);
		expect(isYankKey("y", { meta: true })).toBe(true);
		expect(isYankKey("y", {})).toBe(false);
		expect(isFullscreenReservedInput("f", { ctrl: true })).toBe(true);
		expect(isFullscreenReservedInput("y", { meta: true })).toBe(true);
		expect(isFullscreenReservedInput("\u001B[<32;4;4M", {})).toBe(true);
		expect(isFullscreenReservedInput("y", {})).toBe(false);
	});
});
