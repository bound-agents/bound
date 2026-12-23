import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTmpDirSync } from "../../packages/shared/src/test-utils";

const runner = fileURLToPath(new URL("../typecheck-all.ts", import.meta.url));

test.each([
	["default", "", "", "[]"],
	["explicitly disabled", "0", "", "[]"],
	["local opt-in", "1", "", '["-i"]'],
	["CI ignores opt-in", "1", "true", "[]"],
])("typecheck runner: %s", (_label, optIn, ci, expected) => {
	const root = mkdtempSync(join(tmpdir(), "bound-typecheck-"));
	try {
		const pkg = join(root, "packages", "fixture");
		mkdirSync(pkg, { recursive: true });
		writeFileSync(
			join(pkg, "package.json"),
			JSON.stringify({ scripts: { typecheck: "bun args.ts" } }),
		);
		writeFileSync(join(pkg, "args.ts"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
		const result = Bun.spawnSync([process.execPath, runner, "fixture"], {
			cwd: root,
			env: { ...process.env, BOUND_TYPECHECK_INCREMENTAL: optIn, CI: ci },
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString().split(/\r?\n/)).toContain(expected);
	} finally {
		cleanupTmpDirSync(root);
	}
});
