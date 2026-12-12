import { describe, expect, test } from "bun:test";
import {
	applyCtrl,
	keyboardInset,
	loadTerminalDrawerState,
	pickActiveTerminal,
	saveTerminalDrawerState,
	TERMINAL_TOUCH_KEYS,
} from "../terminal-ui";

function memoryStorage(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	return {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => {
			data.set(k, v);
		},
	};
}

describe("terminal-ui (#613)", () => {
	test("touch keys send Esc, Tab, and VT arrow sequences", () => {
		const seqs = Object.fromEntries(TERMINAL_TOUCH_KEYS.map((k) => [k.title, k.seq]));
		expect(seqs).toEqual({
			Escape: "\x1b",
			Tab: "\t",
			"Left arrow": "\x1b[D",
			"Down arrow": "\x1b[B",
			"Up arrow": "\x1b[A",
			"Right arrow": "\x1b[C",
		});
	});

	test("applyCtrl maps the first character to its control code", () => {
		expect(applyCtrl("c")).toBe("\x03");
		expect(applyCtrl("C")).toBe("\x03");
		expect(applyCtrl("d")).toBe("\x04");
		expect(applyCtrl("[")).toBe("\x1b");
		expect(applyCtrl("?")).toBe("\x7f");
		expect(applyCtrl(" ")).toBe("\x00");
		expect(applyCtrl("lx")).toBe("\x0cx");
		expect(applyCtrl("1")).toBe("1");
		expect(applyCtrl("")).toBe("");
	});

	test("drawer state round-trips and tolerates garbage", () => {
		const storage = memoryStorage();
		expect(loadTerminalDrawerState(storage)).toEqual({ open: false, activeId: null });
		saveTerminalDrawerState(storage, { open: true, activeId: "t1" });
		expect(loadTerminalDrawerState(storage)).toEqual({ open: true, activeId: "t1" });
		expect(loadTerminalDrawerState(memoryStorage({ "bound.terminal.drawer": "{bad" }))).toEqual({
			open: false,
			activeId: null,
		});
		expect(
			loadTerminalDrawerState(
				memoryStorage({ "bound.terminal.drawer": '{"open":"yes","activeId":3}' }),
			),
		).toEqual({ open: false, activeId: null });
		expect(loadTerminalDrawerState(null)).toEqual({ open: false, activeId: null });
		const throwing = {
			getItem: () => null,
			setItem: () => {
				throw new Error("quota");
			},
		};
		expect(() => saveTerminalDrawerState(throwing, { open: true, activeId: null })).not.toThrow();
	});

	test("keyboardInset measures the area the on-screen keyboard hides", () => {
		expect(keyboardInset({ height: 400, offsetTop: 0 }, 800)).toBe(400);
		expect(keyboardInset({ height: 800, offsetTop: 0 }, 800)).toBe(0);
		expect(keyboardInset({ height: 500, offsetTop: 100 }, 800)).toBe(200);
		expect(keyboardInset({ height: 900, offsetTop: 0 }, 800)).toBe(0);
		expect(keyboardInset(null, 800)).toBe(0);
	});

	test("pickActiveTerminal keeps the saved tab or falls back to the newest", () => {
		expect(pickActiveTerminal(["a", "b"], "a")).toBe("a");
		expect(pickActiveTerminal(["a", "b"], "gone")).toBe("b");
		expect(pickActiveTerminal([], "a")).toBeNull();
	});
});
