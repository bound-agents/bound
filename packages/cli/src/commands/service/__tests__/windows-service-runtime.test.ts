import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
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
	it("previews the embedded helper without creating the data directory", () => {
		const src = join(dir, "embedded.bin");
		writeFileSync(src, "helper");
		const dataDir = join(dir, "data");
		expect(
			resolveServiceHelperPath({
				dataDir,
				execPath: join(dir, "bound.exe"),
				env: {},
				embeddedHelper: { path: src },
				materialize: false,
			}),
		).toBe(join(dataDir, "bound-service.exe"));
		expect(existsSync(dataDir)).toBe(false);
	});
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

	it("renames an in-use helper aside when rename-over fails with EPERM (#776)", () => {
		const src = join(dir, "embedded.bin");
		writeFileSync(src, "v1");
		const dataDir = join(dir, "data");
		const dest = materializeServiceHelper("h1", src, dataDir);
		writeFileSync(src, "v2");
		const renames: string[][] = [];
		const fsOps = {
			rename: (from: string, to: string) => {
				renames.push([from, to]);
				// Windows: renaming over the running (mapped) bound-service.exe is refused.
				if (to === dest && existsSync(dest)) {
					throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
						code: "EPERM",
					});
				}
				renameSync(from, to);
			},
			now: () => 1234,
		};
		expect(materializeServiceHelper("h2", src, dataDir, fsOps)).toBe(dest);
		expect(readFileSync(dest, "utf-8")).toBe("v2");
		expect(readFileSync(`${dest}.1234.old`, "utf-8")).toBe("v1");
		expect(readFileSync(`${dest}.hash`, "utf-8")).toBe("h2");
		expect(renames.some(([from, to]) => from === dest && to === `${dest}.1234.old`)).toBe(true);
		// The next materialization prunes the aside copy.
		materializeServiceHelper("h2", src, dataDir);
		expect(readdirSync(dataDir).filter((n) => n.endsWith(".old"))).toEqual([]);
	});

	it("rethrows a rename failure that is not an in-use error", () => {
		const src = join(dir, "embedded.bin");
		writeFileSync(src, "v1");
		const dataDir = join(dir, "data");
		const fsOps = {
			rename: () => {
				throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
			},
			now: () => 1,
		};
		expect(() => materializeServiceHelper("h1", src, dataDir, fsOps)).toThrow("ENOSPC");
		expect(readdirSync(dataDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
	});
});
