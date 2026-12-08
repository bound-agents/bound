import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { materializeServiceHelper, resolveServiceHelperPath } from "../windows-service-runtime";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "bound-svc-runtime-"));
});
afterEach(() => cleanupTmpDirSync(dir));

describe("windows-service-runtime", () => {
	it("materializes the embedded helper and rewrites it when the hash changes", () => {
		const src = join(dir, "embedded.bin");
		writeFileSync(src, "v1");
		const dataDir = join(dir, "data");
		const dest = materializeServiceHelper("h1", src, dataDir);
		expect(readFileSync(dest, "utf-8")).toBe("v1");
		writeFileSync(src, "v2");
		materializeServiceHelper("h1", src, dataDir);
		expect(readFileSync(dest, "utf-8")).toBe("v1");
		materializeServiceHelper("h2", src, dataDir);
		expect(readFileSync(dest, "utf-8")).toBe("v2");
	});

	it("prefers the env override, then embedded, then the sibling", () => {
		const override = join(dir, "override.exe");
		writeFileSync(override, "");
		const sibling = join(dir, "bound-service.exe");
		writeFileSync(sibling, "");
		const execPath = join(dir, "bound.exe");
		const dataDir = join(dir, "data");
		expect(
			resolveServiceHelperPath({ dataDir, execPath, env: { BOUND_SERVICE_HELPER: override } }),
		).toBe(override);
		const src = join(dir, "embedded.bin");
		writeFileSync(src, "x");
		expect(
			resolveServiceHelperPath({
				dataDir,
				execPath,
				env: {},
				embeddedHelper: { path: src },
				embeddedHash: "h",
			}),
		).toBe(join(dataDir, "bound-service.exe"));
		expect(resolveServiceHelperPath({ dataDir, execPath, env: {}, embeddedHelper: null })).toBe(
			sibling,
		);
		expect(
			resolveServiceHelperPath({
				dataDir,
				execPath: join(dir, "nope", "bound.exe"),
				env: {},
				embeddedHelper: null,
			}),
		).toBeNull();
	});
});
