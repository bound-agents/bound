/** #909: finding files and memories whose text was redacted. */
import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete, updateRow } from "../../index";
import { isRedactedFilePath, listRedactedFilePaths } from "../files";
import { wasAnyMemoryErased } from "../semantic-memory";

const T0 = "2026-01-01T00:00:00.000Z";
const RESULT = "/home/user/.tool-results/t/call.txt";
let db: Database;
beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});
afterEach(() => db.close());

const addFile = (id: string, path: string, content: string, deleted = 0) =>
	insertRow(
		db,
		"files",
		{ id, path, content, size_bytes: content.length, created_at: T0, modified_at: T0, deleted },
		"s",
	);

describe("redacted files", () => {
	it("are tombstones of tool results holding the marker, unless stored again", () => {
		addFile("redacted", RESULT, "[redacted]", 1);
		addFile("deleted", "/home/user/.tool-results/t/old.txt", "output", 1);
		addFile("live", "/home/user/.tool-results/t/live.txt", "[redacted]");
		addFile("note", "/home/user/note.txt", "[redacted]", 1);
		expect(listRedactedFilePaths(db)).toEqual([RESULT]);
		expect(isRedactedFilePath(db, RESULT)).toBe(true);
		expect(isRedactedFilePath(db, "/home/user/note.txt")).toBe(false);
		addFile("again", RESULT, "new output");
		expect(isRedactedFilePath(db, RESULT)).toBe(false);
	});

	it("are found through the partial index", () => {
		const query = spyOn(db, "query");
		listRedactedFilePaths(db);
		const sql = String(query.mock.calls[0]?.[0]);
		query.mockRestore();
		const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("a", "b") as Array<{ detail: string }>;
		expect(plan.map((step) => step.detail).join("\n")).toContain("idx_files_redacted");
	});
});

describe("erased memories", () => {
	const read = [{ id: "m", modifiedAt: T0 }];
	const erase = () =>
		updateRow(db, "semantic_memory", "m", { value: "[redacted]", deleted: 1 }, "s");
	beforeEach(() =>
		insertRow(
			db,
			"semantic_memory",
			{ id: "m", key: "k", value: "v", created_at: T0, modified_at: T0, deleted: 0 } as never,
			"s",
		),
	);

	it("do not include edited or forgotten ones", () => {
		expect(wasAnyMemoryErased(db, read)).toBe(false);
		updateRow(db, "semantic_memory", "m", { value: "edited" }, "s");
		expect(wasAnyMemoryErased(db, read)).toBe(false);
		softDelete(db, "semantic_memory", "m", "s");
		expect(wasAnyMemoryErased(db, read)).toBe(false);
	});

	it("include one written again since, but not one read after that", () => {
		erase();
		expect(wasAnyMemoryErased(db, read)).toBe(true);
		const later = "2099-01-01T00:00:00.000Z";
		// Only a host without the permanent-row rule (#914) still stores this.
		db.run("UPDATE semantic_memory SET value = 'new', deleted = 0, modified_at = ?", [later]);
		expect(wasAnyMemoryErased(db, read)).toBe(true);
		expect(wasAnyMemoryErased(db, [{ id: "m", modifiedAt: later }])).toBe(false);
	});

	it("are assumed while the change log index is missing (#1050)", () => {
		db.run("DROP INDEX idx_change_log_entity_hlc");
		updateRow(db, "semantic_memory", "m", { value: "edited" }, "s");
		expect(wasAnyMemoryErased(db, read)).toBe(true);
	});

	// Erase the row after `readAt`, then write it again as a host without the
	// permanent-row rule (#914) would, so only the change log shows the erasure.
	const eraseAndRewrite = (readAt: string) => {
		updateRow(
			db,
			"semantic_memory",
			"m",
			{ value: "[redacted]", deleted: 1, modified_at: `${readAt}1` },
			"s",
		);
		db.run("UPDATE semantic_memory SET value = 'new', deleted = 0, modified_at = ?", [
			`${readAt}2`,
		]);
	};

	it("are assumed while the index is missing, for a version from a fast clock that came by row pull (#1050)", () => {
		db.run("DROP INDEX idx_change_log_entity_hlc");
		// A snapshot or row pull stores the version without a change_log entry.
		const fast = "2098-06-01T00:00:00.000Z";
		db.run("UPDATE semantic_memory SET value = 'fast', modified_at = ?", [fast]);
		eraseAndRewrite(fast);
		expect(wasAnyMemoryErased(db, [{ id: "m", modifiedAt: fast }])).toBe(true);
	});

	it("are assumed while the index is missing, for a version stamped without a time zone (#1050)", () => {
		db.run("DROP INDEX idx_change_log_entity_hlc");
		const tz = process.env.TZ;
		process.env.TZ = "America/Los_Angeles";
		try {
			const noZone = new Date(Date.now() - 3_600_000).toISOString().slice(0, -1);
			db.run("UPDATE semantic_memory SET modified_at = ?", [noZone]);
			eraseAndRewrite(noZone);
			expect(wasAnyMemoryErased(db, [{ id: "m", modifiedAt: noZone }])).toBe(true);
		} finally {
			if (tz === undefined) delete process.env.TZ;
			else process.env.TZ = tz;
		}
	});
});
