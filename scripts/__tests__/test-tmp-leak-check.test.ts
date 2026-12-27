import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "../../packages/shared/src/test-utils";

const CHECK = join(import.meta.dir, "..", "test-tmp-leak-check.ts");

let dir: string;
let temp: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tmp-leak-check-"));
	temp = join(dir, "temp");
	mkdirSync(temp);
	fixture("clean", "rmSync(made, { recursive: true });");
});

afterEach(() => cleanupTmpDirSync(dir));

function fixture(name: string, end: string): void {
	writeFileSync(
		join(dir, `${name}.test.ts`),
		`import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("${name}", () => {
	const made = mkdtempSync(join(tmpdir(), "made-by-${name}-"));
	${end}
});
`,
	);
}

async function run(...args: string[]) {
	const child = Bun.spawn([process.execPath, CHECK, ...args, "./"], {
		cwd: dir,
		env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
		stdout: "ignore",
		stderr: "pipe",
	});
	const [output, exitCode] = await Promise.all([child.stderr.text(), child.exited]);
	return { output, exitCode };
}

test("names the file that leaked and removes the leftovers", async () => {
	fixture("leaky", "void rmSync;");
	const { output, exitCode } = await run();
	expect(output).toMatch(/made-by-leaky-\w+ \(first seen in leaky\.test\.ts\)/);
	expect(output).not.toMatch(/made-by-clean-\w+ \(first seen/);
	expect(exitCode).not.toBe(0);
	expect(readdirSync(temp)).toEqual([]);
});

test("passes clean tests and ignores files from other processes", async () => {
	writeFileSync(join(temp, "from-another-process"), "x");
	const { output, exitCode } = await run();
	expect(output).toContain("1 pass");
	expect(exitCode).toBe(0);
	expect(readdirSync(temp)).toEqual(["from-another-process"]);
});

test("gives child processes the same temp directory as the test", async () => {
	fixture(
		"child",
		`rmSync(made, { recursive: true });
	const child = Bun.spawnSync([process.execPath, "-e", "console.log(require('node:os').tmpdir())"]);
	expect(child.stdout.toString().trim()).toBe(tmpdir());`,
	);
	const { output, exitCode } = await run();
	expect(output).toContain("2 pass");
	expect(exitCode).toBe(0);
});

test("refuses --parallel, which would blame the wrong file", async () => {
	const { output, exitCode } = await run("--parallel=2");
	expect(output).toContain("one at a time");
	expect(exitCode).toBe(2);
});
