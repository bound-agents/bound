import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { injectJsExecStdio } from "./sandbox-runtime-transforms";

function jsExecChunk(): string {
	const entry = Bun.resolveSync("just-bash", import.meta.dir);
	const chunksDir = join(dirname(entry), "chunks");
	const hit = readdirSync(chunksDir).find((f) => /^js-exec-[A-Z0-9]+\.js$/.test(f));
	if (!hit) throw new Error(`no js-exec chunk in ${chunksDir}`);
	return readFileSync(join(chunksDir, hit), "utf8");
}

describe("injectJsExecStdio", () => {
	const src = jsExecChunk();

	test("the pristine chunk exposes no stdin host function and no process.stdout (the bug)", () => {
		expect(src.includes("stdinRead:")).toBe(false);
		expect(src.includes("globalThis.process.stdout =")).toBe(false);
	});

	test("adds a stdinRead host function that is EOF when stdin was the program", () => {
		const out = injectJsExecStdio(src);
		expect(
			/stdinRead:\(\)=>\(\{ok:!0,value:\w+\.scriptPath==="<stdin>"\?"":\w+\(\w+\.stdin\)\}\),/.test(
				out,
			),
		).toBe(true);
	});

	test("grafts fd-0 reads and process.stdout/stderr/stdin into the guest shim before console.log", () => {
		const out = injectJsExecStdio(src);
		const graft = out.indexOf("fs.readFileSync = function(path, opts) {");
		const consoleLog = out.indexOf("  console.log = function() {");
		expect(graft).toBeGreaterThan(0);
		expect(graft).toBeLessThan(consoleLog);
		for (const needle of [
			"path === 0 || path === '/dev/stdin' || path === '/proc/self/fd/0'",
			"globalThis.process.stdout = __mkWritable",
			"globalThis.process.stderr = __mkWritable",
			"globalThis.process.stdin = (function () {",
		]) {
			expect(out.includes(needle)).toBe(true);
		}
	});

	test("throws on upstream drift (host writer anchor gone)", () => {
		expect(() => injectJsExecStdio(src.replace('ee("stdout",t)', 'xx("stdout",t)'))).toThrow(
			/bound#157/,
		);
	});

	test("throws on upstream drift (guest console anchor gone)", () => {
		expect(() =>
			injectJsExecStdio(src.replace("  console.log = function() {", "console.log=function(){")),
		).toThrow(/bound#157/);
	});
});
