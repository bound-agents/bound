/**
 * Runs tests and fails if they leave files in the temp directory:
 *
 *   bun scripts/test-tmp-leak-check.ts packages/core
 *
 * The run gets its own empty temp directory, set before Bun starts because
 * child processes inherit the environment Bun started with. Files made by other
 * processes or other runs are therefore never seen. Test files run one at a
 * time, so each leftover is reported with the test file that was running when it
 * was first seen. An interrupted run leaves one bound-test-tmp-* directory,
 * which can be deleted once no tests run.
 */
import { afterAll, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanupTmpDirSync } from "../packages/shared/src/test-utils";

/** Made by the unkernel dependency as a per-user cache, not by a test. */
const IGNORED = /^unkernel-cache-/;
/** Shared by every shell tool call, so tests remove their files but not the directory. */
const SHARED_DIR = "bound-tool-results";

function runTests(args: string[]): number {
	if (args.some((arg) => arg.startsWith("--parallel"))) {
		console.error("The leak check runs test files one at a time; remove --parallel.");
		return 2;
	}
	const root = mkdtempSync(join(tmpdir(), "bound-test-tmp-"));
	try {
		const child = Bun.spawnSync(
			[process.execPath, "--no-orphans", "test", "--preload", import.meta.path, ...args],
			{
				env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		return child.exitCode ?? 1;
	} finally {
		cleanupTmpDirSync(root);
	}
}

/** Runs as the test preload, inside the process runTests started. */
function watchTempDir(root: string): void {
	const firstSeen = new Map<string, string>();
	const scan = () => {
		const names = readdirSync(root).filter(
			(name) =>
				!IGNORED.test(name) && (name !== SHARED_DIR || readdirSync(join(root, name)).length > 0),
		);
		for (const name of names) {
			if (!firstSeen.has(name)) firstSeen.set(name, basename(Bun.main));
		}
		return names;
	};
	beforeEach(() => {
		scan();
	});
	afterEach(() => {
		scan();
	});
	afterAll(() => {
		const left = scan().map((name) => `  ${name} (first seen in ${firstSeen.get(name)})`);
		if (left.length > 0) {
			throw new Error(`Tests left files in the temp directory:\n${left.join("\n")}`);
		}
	});
}

if (import.meta.main) process.exit(runTests(process.argv.slice(2)));
else watchTempDir(tmpdir());
