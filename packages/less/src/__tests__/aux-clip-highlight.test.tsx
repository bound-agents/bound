import { expect, test } from "bun:test";

// Ink reads color support at import time, so exercise its actual ANSI output in a child.
test("aux result clips inside a fence without coloring its marker as code (#716)", () => {
	const source = String.raw`
import { prewarmHighlighter } from "@bound/shared/syntax";
import { renderToString } from "ink";
import React from "react";
import { MessageBlock } from "../tui/components/MessageBlock";
import { fenceCaseSource, toolResultFenceCases } from "../../../shared/src/__tests__/tool-result-fence-fixtures";
await prewarmHighlighter();
const content = ["\x60\x60\x60js", "const value = \x60", ...Array.from({length: 36}, (_, i) => "body " + i), "retained tail", "\x60;", "const after = 42;", "\x60\x60\x60"].join("\n");
const render = (text, untruncated = false) => renderToString(React.createElement(MessageBlock, {
	message: { role: "tool_result", content: text }, toolName: "aux", terminalColumns: 100, untruncated,
}), { columns: 100 });
const color = (frame, text) => {
	const line = frame.split("\n").find((row) => row.includes(text));
	return line?.slice(0, line.indexOf(text)).match(/\x1b\[38;2;\d+;\d+;\d+m/g)?.at(-1);
};
const clipped = render(content);
const full = render(content, true);
const reference = render("\x60\x60\x60js\n/* marker */\n\x60\x60\x60");
const fenceCases = toolResultFenceCases.map((fixture) => {
	const text = fenceCaseSource(fixture).join("\n");
	const tailRow = (frame) => frame.split("\n").find((row) => row.includes("314159"));
	const clippedFrame = render(text);
	return [fixture[0], tailRow(clippedFrame), tailRow(render(text, true)), fixture[4] ? color(clippedFrame, " · inspect") : null, !!fixture[4]];
});
console.log(JSON.stringify({ marker: color(clipped, "… 10 more lines · inspect"), comment: color(reference, "/* marker */"), tail: color(clipped, "retained tail"), expectedTail: color(full, "retained tail"), after: color(clipped, "42"), expectedAfter: color(full, "42"), fenceCases }));
`;
	const child = Bun.spawnSync([process.execPath, "-e", source], {
		cwd: import.meta.dir,
		env: { ...process.env, FORCE_COLOR: "3" },
	});
	expect(child.stderr.toString()).toBe("");
	expect(child.exitCode).toBe(0);
	const colors = JSON.parse(child.stdout.toString());
	expect(colors.comment).toBeDefined();
	expect(colors.marker).toBe(colors.comment);
	expect(colors.expectedTail).toBeDefined();
	expect(colors.tail).toBe(colors.expectedTail);
	expect(colors.expectedAfter).toBeDefined();
	expect(colors.after).toBe(colors.expectedAfter);
	for (const [label, clipped, full, marker, inFence] of colors.fenceCases) {
		expect(full, label).toContain("314159");
		expect(clipped, label).toBe(full);
		if (inFence) expect(marker, label).toBe(colors.comment);
	}
});
