import { describe, expect, it } from "bun:test";
import { detectGraphicsProtocol, fitCellBox } from "../tui/util/terminal-graphics";

describe("detectGraphicsProtocol", () => {
	it("honors the BOUND_TERM_GRAPHICS override, case-insensitively", () => {
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "kitty" })).toBe("kitty");
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "ITERM2" })).toBe("iterm2");
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "iterm" })).toBe("iterm2");
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "none" })).toBeNull();
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "off" })).toBeNull();
	});

	it("override=none wins even when a supporting terminal is present", () => {
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "none", TERM: "xterm-kitty" })).toBeNull();
	});

	it("override=auto falls through to sniffing", () => {
		expect(detectGraphicsProtocol({ BOUND_TERM_GRAPHICS: "auto", KITTY_WINDOW_ID: "1" })).toBe(
			"kitty",
		);
	});

	it("detects kitty-protocol terminals", () => {
		expect(detectGraphicsProtocol({ TERM: "xterm-kitty" })).toBe("kitty");
		expect(detectGraphicsProtocol({ KITTY_WINDOW_ID: "3" })).toBe("kitty");
		expect(detectGraphicsProtocol({ TERM_PROGRAM: "ghostty" })).toBe("kitty");
		expect(detectGraphicsProtocol({ GHOSTTY_RESOURCES_DIR: "/x" })).toBe("kitty");
		expect(detectGraphicsProtocol({ KONSOLE_VERSION: "220370" })).toBe("kitty");
	});

	it("detects iTerm2 via its own OSC inline-image protocol (NOT kitty — Ink's string-width can't measure APC, so a kitty payload would wrap and shatter)", () => {
		expect(detectGraphicsProtocol({ TERM_PROGRAM: "iTerm.app" })).toBe("iterm2");
		expect(detectGraphicsProtocol({ LC_TERMINAL: "iTerm2" })).toBe("iterm2");
	});

	it("a pre-3.5 iTerm2 can force the legacy inline path with BOUND_TERM_GRAPHICS=iterm2", () => {
		expect(
			detectGraphicsProtocol({ TERM_PROGRAM: "iTerm.app", BOUND_TERM_GRAPHICS: "iterm2" }),
		).toBe("iterm2");
	});

	it("detects WezTerm as iterm2", () => {
		expect(detectGraphicsProtocol({ TERM_PROGRAM: "WezTerm" })).toBe("iterm2");
		expect(detectGraphicsProtocol({ WEZTERM_EXECUTABLE: "/usr/bin/wezterm" })).toBe("iterm2");
	});

	it("returns null for an unknown / unsupported terminal", () => {
		expect(detectGraphicsProtocol({ TERM: "xterm-256color" })).toBeNull();
		expect(detectGraphicsProtocol({ TERM_PROGRAM: "Apple_Terminal" })).toBeNull();
		expect(detectGraphicsProtocol({})).toBeNull();
	});

	it("prefers kitty over iterm2 when a terminal advertises both signals", () => {
		// WezTerm sets TERM_PROGRAM=WezTerm but a user may also export
		// TERM=xterm-kitty; kitty is checked first.
		expect(detectGraphicsProtocol({ TERM: "xterm-kitty", TERM_PROGRAM: "WezTerm" })).toBe("kitty");
	});
});

describe("fitCellBox", () => {
	it("fits a wide image width-constrained, correcting for cell aspect", () => {
		// 3200×2090 into 80×24. colsPerRow = (3200/2090)*2 ≈ 3.062.
		// width-first: cols=80, rows=round(80/3.062)=26 > 24 → clamp rows=24,
		// cols=round(24*3.062)=73.
		const box = fitCellBox(3200, 2090, 80, 24);
		expect(box.rows).toBe(24);
		expect(box.cols).toBe(73);
	});

	it("fits a tall image height-constrained", () => {
		// 400×1200 into 80×24. colsPerRow=(400/1200)*2=0.667.
		// width-first: cols=80, rows=round(80/0.667)=120 > 24 → rows=24,
		// cols=round(24*0.667)=16.
		const box = fitCellBox(400, 1200, 80, 24);
		expect(box.rows).toBe(24);
		expect(box.cols).toBe(16);
	});

	it("never exceeds the max box and never returns zero", () => {
		const box = fitCellBox(1, 1, 80, 24);
		expect(box.cols).toBeGreaterThanOrEqual(1);
		expect(box.rows).toBeGreaterThanOrEqual(1);
		expect(box.cols).toBeLessThanOrEqual(80);
		expect(box.rows).toBeLessThanOrEqual(24);
	});

	it("degrades to 1×1 for a degenerate image", () => {
		expect(fitCellBox(0, 0, 80, 24)).toEqual({ cols: 1, rows: 1 });
	});
});
