import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// The highlighter is a process-wide singleton and other test files warm it,
// so the cold-start contract (#668) is exercised in a fresh Bun process.
const SYNTAX_MODULE = join(import.meta.dir, "..", "syntax.ts");

const PROBE = `
import { getHighlighterSync, highlightToTokens, onHighlighterReady } from ${JSON.stringify(SYNTAX_MODULE)};
const out = {};
out.coldAtImport = getHighlighterSync() === null;
const plain = highlightToTokens("hello world", "plaintext");
out.plainFallback = plain.length === 1 && plain[0][0].content === "hello world";
await new Promise((r) => setTimeout(r, 300));
out.plainDidNotLoad = getHighlighterSync() === null;
let notified = 0;
const ready = new Promise((r) => onHighlighterReady(() => { notified++; r(); }));
const cold = highlightToTokens("const x = 1;", "typescript");
out.codeFallbackUncolored = cold.length === 1 && cold[0].every((t) => t.color === undefined);
let readyTimer;
await Promise.race([ready, new Promise((_, rej) => { readyTimer = setTimeout(() => rej(new Error("ready timeout")), 20000); })]);
// A pending guard timer keeps the probe alive for its full 20 s after ready.
clearTimeout(readyTimer);
out.notified = notified;
out.warmAfterReady = getHighlighterSync() !== null;
out.warmColored = highlightToTokens("const x = 1;", "typescript")[0].some((t) => typeof t.color === "string");
let late = 0;
onHighlighterReady(() => late++);
out.lateListenerNotCalled = late === 0;
console.log(JSON.stringify(out));
`;

describe("lazy highlighter init (#668)", () => {
	it("starts Oniguruma only when non-plaintext code is tokenized, then notifies listeners", async () => {
		const started = performance.now();
		const proc = Bun.spawn([process.execPath, "-e", PROBE], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const elapsedMs = performance.now() - started;
		expect(stderr).toBe("");
		expect(code).toBe(0);
		// The probe exits once its checks finish instead of idling on the ready guard.
		expect(elapsedMs).toBeLessThan(15_000);
		const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
		expect(out).toEqual({
			coldAtImport: true,
			plainFallback: true,
			plainDidNotLoad: true,
			codeFallbackUncolored: true,
			notified: 1,
			warmAfterReady: true,
			warmColored: true,
			lateListenerNotCalled: true,
		});
	}, 30000);
});
