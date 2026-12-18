import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// #668: shiki loads lazily. A code block rendered before the highlighter is
// warm paints uncolored, then repaints with token colors once init lands.
// The highlighter is a process-wide singleton that other test files warm, so
// the cold path runs in a fresh Bun process.
const LESS_ROOT = join(import.meta.dir, "..", "..");
const COMPONENT = join(import.meta.dir, "..", "tui", "components", "HighlightedCode.tsx");

const PROBE = `
import React from "react";
import { render } from "ink-testing-library";
import { getHighlighterSync } from "@bound/shared";
import { HighlightedCodeBlock } from ${JSON.stringify(COMPONENT)};
const ESC = String.fromCharCode(27);
const out = {};
out.coldAtStart = getHighlighterSync() === null;
let first;
let paintedColor;
const firstPaint = new Promise((resolve) => { first = resolve; });
const coloredPaint = new Promise((resolve) => { paintedColor = resolve; });
const app = render(React.createElement(HighlightedCodeBlock, { code: "const x = 1;", lang: "typescript" }));
let sawFirst = false;
const observe = (frame) => {
	if (!sawFirst) {
		sawFirst = true;
		first(frame);
	}
	if (frame.includes(ESC + "[38;")) paintedColor(frame);
};
const write = app.stdout.write;
app.stdout.write = (frame) => {
	write(frame);
	observe(frame);
};
for (const frame of app.frames) observe(frame);
let timer;
const deadline = new Promise((_, reject) => {
	timer = setTimeout(() => reject(new Error("No cold frame and highlighted repaint within 20s")), 20000);
});
try {
	const [initial, repainted] = await Promise.race([Promise.all([firstPaint, coloredPaint]), deadline]);
	out.firstText = initial.includes("const x = 1;");
	out.firstUncolored = !initial.includes(ESC + "[38;");
	out.repaintedColored = repainted.includes(ESC + "[38;");
} finally {
	clearTimeout(timer);
	app.unmount();
}
console.log(JSON.stringify(out));
`;

describe("lazy highlighter repaint (#668)", () => {
	it("repaints an uncolored code block once shiki becomes ready", async () => {
		const proc = Bun.spawn([process.execPath, "-e", PROBE], {
			cwd: LESS_ROOT,
			env: { ...process.env, FORCE_COLOR: "3" },
			signal: AbortSignal.timeout(25_000),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
		const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
		expect(out).toEqual({
			coldAtStart: true,
			firstText: true,
			firstUncolored: true,
			repaintedColored: true,
		});
	}, 30000);
});
