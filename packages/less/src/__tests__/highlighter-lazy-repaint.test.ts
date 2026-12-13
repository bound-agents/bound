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
const app = render(React.createElement(HighlightedCodeBlock, { code: "const x = 1;", lang: "typescript" }));
const first = app.lastFrame() ?? "";
out.firstText = first.includes("const x = 1;");
out.firstUncolored = !first.includes(ESC + "[38;");
const deadline = Date.now() + 20000;
while (!(app.lastFrame() ?? "").includes(ESC + "[38;") && Date.now() < deadline) {
	await new Promise((r) => setTimeout(r, 25));
}
out.repaintedColored = (app.lastFrame() ?? "").includes(ESC + "[38;");
app.unmount();
console.log(JSON.stringify(out));
process.exit(0);
`;

describe("lazy highlighter repaint (#668)", () => {
	it("repaints an uncolored code block once shiki becomes ready", async () => {
		const proc = Bun.spawn([process.execPath, "-e", PROBE], {
			cwd: LESS_ROOT,
			env: { ...process.env, FORCE_COLOR: "3" },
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
