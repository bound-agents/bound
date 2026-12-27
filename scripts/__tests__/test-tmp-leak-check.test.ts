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

/** Leaks at import, in beforeAll and in afterAll, with a clean file on each side. */
function hookFixture(): void {
	writeFileSync(
		join(dir, "hooks.test.tsx"),
		`import { afterAll, beforeAll, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const leak = (when: string) => mkdtempSync(join(tmpdir(), "made-at-" + when + "-"));
leak("import");
beforeAll(() => void leak("before"));
afterAll(() => void leak("after"));
test("hooks", () => {});
`,
	);
	fixture("zlast", "rmSync(made, { recursive: true });");
}

test.each([[[]], [["--isolate"]]])(
	"blames the file whose import or hooks leaked, once, with %p",
	async (args) => {
		hookFixture();
		const { output, exitCode } = await run(...args);
		expect(output).toContain("3 pass");
		for (const when of ["import", "before", "after"]) {
			const reports = output.match(new RegExp(`made-at-${when}-\\w+ \\(.*\\)`, "g"));
			expect(reports).toHaveLength(1);
			expect(reports?.[0]).toEndWith("(first seen in hooks.test.tsx)");
		}
		expect(exitCode).not.toBe(0);
		expect(readdirSync(temp)).toEqual([]);
	},
);

test("blames the last file for a leak in its afterAll", async () => {
	writeFileSync(
		join(dir, "zz.test.ts"),
		`import { afterAll, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
afterAll(() => void mkdtempSync(join(tmpdir(), "made-last-")));
test("zz", () => {});
`,
	);
	const { output, exitCode } = await run();
	expect(output).toMatch(/made-last-\w+ \(first seen in zz\.test\.ts\)/);
	expect(exitCode).not.toBe(0);
});

test("reports leaks when --bail stops the run", async () => {
	fixture("bails", "void rmSync; throw new Error('stop here');");
	const { output, exitCode } = await run("--bail");
	expect(output).toContain("Bailed out");
	expect(output).toMatch(/made-by-bails-\w+ \(first seen in bails\.test\.ts\)/);
	expect(exitCode).not.toBe(0);
	expect(readdirSync(temp)).toEqual([]);
});

test("ignores unkernel's cache, with and without a user id", async () => {
	fixture(
		"cache",
		`rmSync(made, { recursive: true });
	mkdtempSync(join(tmpdir(), "unkernel-cache-mine-"));
	require("node:fs").mkdirSync(join(tmpdir(), "unkernel-cache"));
	require("node:fs").mkdirSync(join(tmpdir(), "unkernel-cache-501"));`,
	);
	const { output } = await run();
	expect(output).toMatch(/unkernel-cache-mine-\w+ \(first seen in cache\.test\.ts\)/);
	expect(output.match(/first seen in/g)).toHaveLength(1);
});

test("refuses --parallel, which would blame the wrong file", async () => {
	const { output, exitCode } = await run("--parallel=2");
	expect(output).toContain("one at a time");
	expect(exitCode).toBe(2);
});
