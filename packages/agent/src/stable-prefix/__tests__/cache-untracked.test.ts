/** #1085: a shown memory without a row ID marks the sources untracked on every path (R-ET106). */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, createDatabase } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { memorySources, StableSubsectionCache } from "../cache";
import { collectStableVolatileInputs } from "../collect";

let tmpDir: string;
let db: Database;
beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "stable-cache-untracked-"));
	db = createDatabase(join(tmpDir, "test.db"));
	applySchema(db);
});
afterAll(async () => {
	db.close();
	await cleanupTmpDir(tmpDir);
});

const NOW = 1779768000000;
const noId = { key: "no-id", value: "NO-ID-BODY", modifiedAt: "2026-05-25" };
const withId = { id: "m1", key: "with-id", value: "BODY", modifiedAt: "2026-05-25" };

const collectWithUnlisted: typeof collectStableVolatileInputs = (d, b, s) => {
	const inputs = collectStableVolatileInputs(d, b, s);
	return { ...inputs, pinned: [...inputs.pinned, noId] };
};

describe("memorySources (#1085)", () => {
	it("uncached path: lists IDs and flags a shown memory with none", () => {
		expect(memorySources({ pinned: [withId], summaries: [] })).toEqual({
			memories: [{ id: "m1", modifiedAt: "2026-05-25" }],
		});
		expect(memorySources({ pinned: [withId, noId], summaries: [] })).toEqual({
			memories: [{ id: "m1", modifiedAt: "2026-05-25" }],
			untracked: true,
		});
	});

	it("cache miss and hit both report the untracked memory", () => {
		const cache = new StableSubsectionCache();
		const params = {
			db,
			threadId: "t-untracked",
			budgetPressure: false,
			nowMs: NOW,
			collect: collectWithUnlisted,
		};
		const miss = cache.getSnapshot(params);
		expect(miss.lines.join("\n")).toContain("NO-ID-BODY");
		expect(miss.sources.untracked).toBe(true);
		const hit = cache.getSnapshot({ ...params, nowMs: NOW + 1 });
		expect(hit.renderedAtMs).toBe(NOW);
		expect(hit.sources.untracked).toBe(true);
	});
});
