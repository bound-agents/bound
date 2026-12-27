/**
 * Runs tests and fails if they leave files in the temp directory:
 *
 *   bun scripts/test-tmp-leak-check.ts packages/core
 *
 * The run gets its own empty temp directory, set before Bun starts because
 * child processes inherit the environment Bun started with. Files made by other
 * processes or other runs are therefore never seen. Test files run one at a
 * time, and the directory is also read just before each file loads, so a
 * leftover from an import or a hook is reported with the file that made it. The
 * exception is a file made by work still running after its test file ended: the
 * file running at that moment is named instead.
 *
 * Only the temp directory is checked, and files made and removed between two
 * reads are not seen. An interrupted run leaves one bound-test-tmp-* directory,
 * which can be deleted once no tests run.
 */
import { afterAll, afterEach, beforeEach } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cleanupTmpDirSync } from "../packages/shared/src/test-utils";

/** The unkernel dependency's cache, named with the user id where there is one. */
const IGNORED = /^unkernel-cache(-\d+)?$/;
/** Shared by every shell tool call, so tests remove their files but not the directory. */
const SHARED_DIR = "bound-tool-results";

/** Kept in a file, because --isolate reloads the preload for every test file. */
interface Seen {
	/** The test file running now, or the last one that ran. */
	file: string;
	/** Each leftover with the test file that was running when it appeared. */
	leftovers: Record<string, string>;
}

const seenPath = (temp: string) => join(dirname(temp), "seen.json");

function readSeen(temp: string): Seen {
	if (!existsSync(seenPath(temp))) return { file: "", leftovers: {} };
	return JSON.parse(readFileSync(seenPath(temp), "utf8")) as Seen;
}

/** Blames new leftovers on the current file and forgets those since removed. */
function scan(temp: string, seen: Seen): void {
	const names = readdirSync(temp).filter(
		(name) =>
			!IGNORED.test(name) && (name !== SHARED_DIR || readdirSync(join(temp, name)).length > 0),
	);
	seen.leftovers = Object.fromEntries(
		names.map((name) => [name, seen.leftovers[name] ?? seen.file]),
	);
}

function runTests(args: string[]): number {
	if (args.some((arg) => arg.startsWith("--parallel"))) {
		console.error("The leak check runs test files one at a time; remove --parallel.");
		return 2;
	}
	const root = mkdtempSync(join(tmpdir(), "bound-test-tmp-"));
	try {
		// A short name, because tests make sockets here and their paths are limited.
		const temp = join(root, "t");
		mkdirSync(temp);
		const child = Bun.spawnSync(
			[process.execPath, "--no-orphans", "test", "--preload", import.meta.path, ...args],
			{
				env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		// Reported here, because --bail ends the run without calling afterAll.
		const seen = readSeen(temp);
		scan(temp, seen);
		const left = Object.entries(seen.leftovers);
		if (left.length === 0) return child.exitCode ?? 1;
		const lines = left.map(([name, file]) => `  ${name} (first seen in ${file || "no test file"})`);
		console.error(`Tests left files in the temp directory:\n${lines.join("\n")}`);
		return child.exitCode || 1;
	} finally {
		cleanupTmpDirSync(root);
	}
}

/** Runs as the test preload, inside the process runTests started. */
function watchTempDir(temp: string): void {
	const seen = readSeen(temp);
	let saved = "";
	const update = (file = seen.file) => {
		scan(temp, seen);
		seen.file = file;
		const text = JSON.stringify(seen);
		if (text !== saved) writeFileSync(seenPath(temp), text);
		saved = text;
	};
	update(basename(Bun.main));
	// A test file loads after the previous file's afterAll and before its own imports run.
	Bun.plugin({
		name: "tmp-leak-check",
		setup(build) {
			build.onLoad({ filter: /[._](test|spec)\.[cm]?[jt]sx?$/ }, () => {
				update(basename(Bun.main));
				return undefined;
			});
		},
	});
	beforeEach(() => update());
	afterEach(() => update());
	afterAll(() => update());
}

if (import.meta.main) process.exit(runTests(process.argv.slice(2)));
else watchTempDir(tmpdir());
