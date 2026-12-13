import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// #668: shiki loads lazily, so the first live shell/query args row renders
// before the highlighter is warm. That uncolored row must not be memoized, or
// the same command text stays uncolored for the life of the process. The
// highlighter is a process-wide singleton other test files warm, so the cold
// path runs in a fresh Bun process.
const LESS_ROOT = join(import.meta.dir, "..", "..");
const CARD = join(import.meta.dir, "..", "tui", "components", "ToolCallCard.tsx");

const PROBE = `
import { getHighlighterSync } from "@bound/shared";
import { liveArgsAnsi } from ${JSON.stringify(CARD)};
const ESC = String.fromCharCode(27);
const out = {};
out.coldAtStart = getHighlighterSync() === null;
const cold = liveArgsAnsi("boundless_bash", "git status --short");
out.coldUncolored = !cold.includes(ESC + "[38;");
const deadline = Date.now() + 20000;
while (getHighlighterSync() === null && Date.now() < deadline) {
	await new Promise((r) => setTimeout(r, 25));
}
out.warmed = getHighlighterSync() !== null;
out.warmColored = liveArgsAnsi("boundless_bash", "git status --short").includes(ESC + "[38;");
console.log(JSON.stringify(out));
process.exit(0);
`;

describe("live tool args highlight cache (#668)", () => {
	it("does not memoize the uncolored row from a cold highlighter", async () => {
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
			coldUncolored: true,
			warmed: true,
			warmColored: true,
		});
	}, 30000);
});
