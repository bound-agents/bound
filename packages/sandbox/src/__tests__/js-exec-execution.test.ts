/**
 * End-to-end js-exec execution under `bun test`.
 *
 * These tests run the real just-bash js-exec command through `createSandbox`.
 * just-bash 3.x executes js-exec on the `run` package's QuickJS runtime, whose
 * guest shim leaves `process.stdout` / `process.stdin` undefined and never
 * receives piped stdin. `scripts/build.ts`'s `justBashWorkerRewritePlugin`
 * grafts stdio into the js-exec chunk (`injectJsExecStdio`) for the `bound`
 * binary, and `scripts/test-preload.ts` registers the SAME plugin as a runtime
 * `Bun.plugin()` so this path matches the binary — see bound#157.
 *
 * If these tests fail with `process.stdout` undefined or empty stdin, the
 * test-preload plugin registration regressed (or just-bash's chunk layout
 * drifted and the graft anchors no longer match).
 */

import { describe, expect, test } from "bun:test";
import { createClusterFs } from "../cluster-fs";
import { createSandbox } from "../sandbox-factory";

async function makeSandbox() {
	const fs = createClusterFs({ hostName: "localhost", syncEnabled: false });
	return createSandbox({ clusterFs: fs, commands: [] });
}

describe("js-exec execution (end-to-end worker spawn)", () => {
	test("runs a trivial script and captures stdout", async () => {
		const sandbox = await makeSandbox();
		const result = await sandbox.bash.exec("js-exec -c 'console.log(\"hello from js-exec\")'");
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("hello from js-exec");
	});

	test("process.stdout.write reaches stdout without a trailing newline", async () => {
		const sandbox = await makeSandbox();
		const result = await sandbox.bash.exec("js-exec -c 'process.stdout.write(\"abc\")'");
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("abc");
	});

	test("piped stdin is readable via fs.readFileSync(0)", async () => {
		const sandbox = await makeSandbox();
		const result = await sandbox.bash.exec(
			'echo -n world | js-exec -c \'const fs=require("fs");process.stdout.write(fs.readFileSync(0,"utf8"))\'',
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("world");
	});
});
