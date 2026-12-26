import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentFile } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete, updateRow } from "../../index";
import {
	findFileById,
	findFileByIdActive,
	findFileByIdForAccess,
	findFileByPath,
	findFileByPathActive,
	findFileContentByPathActive,
	findFileIdByPathActive,
	findFileIdContentByPathActive,
	findFileIdContentDeletedByPath,
	findFileOwnerById,
	lastFileArrival,
	listFileArrivals,
	listFileIdPathSizeByPrefixActive,
	listFileOwnersByPathPrefix,
	listFilePathContentByPrefixActive,
	listFilesActiveByCreatedDesc,
	listFileTombstonesWithPayloadByPrefix,
	listWorkspaceFiles,
} from "../files";

const SITE = "site-test-0001";

/** Build a complete AgentFile row; every column from the type is populated. */
function makeFile(overrides: Partial<AgentFile> & Pick<AgentFile, "id" | "path">): AgentFile {
	return {
		content: "default-content",
		is_binary: 0,
		size_bytes: 14,
		created_at: "2026-01-01T00:00:00.000Z",
		modified_at: "2026-01-01T00:00:00.000Z",
		deleted: 0,
		created_by: SITE,
		host_origin: SITE,
		...overrides,
	};
}

let db: Database;

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("findFileById", () => {
	it("returns the row regardless of deleted flag (happy path)", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/a.txt", content: "hello" }), SITE);

		const row = findFileById(db, "f1");
		expect(row).not.toBeNull();
		expect(row?.id).toBe("f1");
		expect(row?.path).toBe("/a.txt");
		expect(row?.content).toBe("hello");
	});

	it("returns null for an absent id (miss path)", () => {
		expect(findFileById(db, "nope")).toBeNull();
	});
});

describe("findFileByIdActive", () => {
	it("returns a live row by id", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/a.txt" }), SITE);
		expect(findFileByIdActive(db, "f1")?.id).toBe("f1");
	});

	it("returns null for a soft-deleted row", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/a.txt" }), SITE);
		softDelete(db, "files", "f1", SITE);
		expect(findFileByIdActive(db, "f1")).toBeNull();
	});

	it("returns null for an absent id", () => {
		expect(findFileByIdActive(db, "nope")).toBeNull();
	});
});

describe("findFileByPathActive", () => {
	it("returns a live row by path", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/a.txt", content: "x" }), SITE);
		const row = findFileByPathActive(db, "/a.txt");
		expect(row?.id).toBe("f1");
		expect(row?.content).toBe("x");
	});

	it("returns null for a soft-deleted path", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/a.txt" }), SITE);
		softDelete(db, "files", "f1", SITE);
		expect(findFileByPathActive(db, "/a.txt")).toBeNull();
	});

	it("returns null for an absent path", () => {
		expect(findFileByPathActive(db, "/missing.txt")).toBeNull();
	});
});

// --- deleted-filter OMISSION variants -----------------------------------

describe("findFileByPath (deleted-filter OMITTED)", () => {
	it("returns the tombstoned row that its deleted=0 sibling does NOT", () => {
		insertRow(
			db,
			"files",
			makeFile({
				id: "f1",
				path: "/tomb.txt",
				content: "buried",
				modified_at: "2026-02-02T00:00:00.000Z",
			}),
			SITE,
		);
		softDelete(db, "files", "f1", SITE);

		// Omission finder sees the tombstone...
		const omitted = findFileByPath(db, "/tomb.txt");
		expect(omitted).not.toBeNull();
		expect(omitted?.path).toBe("/tomb.txt");
		expect(omitted?.content).toBe("buried");
		// modified_at was overwritten by softDelete to wall-clock, so only assert shape.
		expect(typeof omitted?.modified_at).toBe("string");
		// ...the omitted projection has exactly the three selected columns.
		expect(Object.keys(omitted as object).sort()).toEqual(["content", "modified_at", "path"]);

		// ...while the deleted=0 sibling does not.
		expect(findFileByPathActive(db, "/tomb.txt")).toBeNull();
	});

	it("returns a live row too", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/live.txt", content: "c" }), SITE);
		expect(findFileByPath(db, "/live.txt")?.content).toBe("c");
	});

	it("returns null for an absent path", () => {
		expect(findFileByPath(db, "/nope.txt")).toBeNull();
	});
});

describe("findFileIdContentDeletedByPath (deleted-filter OMITTED, exposes deleted flag)", () => {
	it("returns the tombstone with deleted=1 where the active sibling returns null", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/t.txt", content: "z" }), SITE);
		softDelete(db, "files", "f1", SITE);

		const omitted = findFileIdContentDeletedByPath(db, "/t.txt");
		expect(omitted).not.toBeNull();
		expect(omitted?.id).toBe("f1");
		expect(omitted?.content).toBe("z");
		expect(omitted?.deleted).toBe(1);
		expect(Object.keys(omitted as object).sort()).toEqual([
			"content",
			"created_by",
			"deleted",
			"id",
		]);

		// deleted=0 sibling on the same path returns nothing.
		expect(findFileIdContentByPathActive(db, "/t.txt")).toBeNull();
	});

	it("reports deleted=0 for a live row", () => {
		insertRow(db, "files", makeFile({ id: "f1", path: "/l.txt" }), SITE);
		expect(findFileIdContentDeletedByPath(db, "/l.txt")?.deleted).toBe(0);
	});

	it("returns null for an absent path", () => {
		expect(findFileIdContentDeletedByPath(db, "/nope")).toBeNull();
	});
});

// --- simple active-by-path / active-by-id projections (representative shape) ---

describe("active path/id projection finders", () => {
	beforeEach(() => {
		insertRow(
			db,
			"files",
			makeFile({ id: "f1", path: "/p.txt", content: "body", is_binary: 1, size_bytes: 4 }),
			SITE,
		);
	});

	it("findFileIdContentByPathActive returns {id, content}", () => {
		const r = findFileIdContentByPathActive(db, "/p.txt");
		expect(r).toEqual({ id: "f1", content: "body" });
	});

	it("findFileContentByPathActive returns {content}", () => {
		expect(findFileContentByPathActive(db, "/p.txt")).toEqual({ content: "body" });
	});

	it("findFileIdByPathActive returns {id, created_by}", () => {
		expect(findFileIdByPathActive(db, "/p.txt")).toEqual({ id: "f1", created_by: SITE });
	});

	it("findFileByIdForAccess returns path, content and owner of a live row", () => {
		expect(findFileByIdForAccess(db, "f1")).toEqual({
			path: "/p.txt",
			content: "body",
			created_by: SITE,
		});
	});

	it("findFileOwnerById also reads a deleted row", () => {
		softDelete(db, "files", "f1", SITE);
		expect(findFileOwnerById(db, "f1")).toEqual({ created_by: SITE });
		expect(findFileByIdForAccess(db, "f1")).toBeNull();
		expect(findFileOwnerById(db, "x")).toBeNull();
	});

	it("listFileOwnersByPathPrefix matches the literal, case-sensitive prefix", () => {
		for (const path of ["/a_b/1", "/a_b/\u{1F600}", "/axb/2", "/A_B/3", "/a_b", "/a_b/gone"]) {
			insertRow(db, "files", makeFile({ id: path, path }), SITE);
		}
		softDelete(db, "files", "/a_b/gone", SITE);
		const rows = listFileOwnersByPathPrefix(db, "/a_b/");
		expect(rows.map((r) => r.path).sort()).toEqual(["/a_b/1", "/a_b/\u{1F600}"]);
		expect(rows[0].created_by).toBe(SITE);
	});

	it("all active projections return null for an absent key", () => {
		expect(findFileIdContentByPathActive(db, "/x")).toBeNull();
		expect(findFileByIdForAccess(db, "x")).toBeNull();
	});
});

// --- ordering finder: listFilesActiveByCreatedDesc ----------------------

describe("listFilesActiveByCreatedDesc", () => {
	it("orders live rows by created_at DESC and omits deleted rows", () => {
		insertRow(
			db,
			"files",
			makeFile({ id: "old", path: "/old.txt", created_at: "2026-01-01T00:00:00.000Z" }),
			SITE,
		);
		insertRow(
			db,
			"files",
			makeFile({ id: "mid", path: "/mid.txt", created_at: "2026-03-01T00:00:00.000Z" }),
			SITE,
		);
		insertRow(
			db,
			"files",
			makeFile({ id: "new", path: "/new.txt", created_at: "2026-06-01T00:00:00.000Z" }),
			SITE,
		);
		insertRow(
			db,
			"files",
			makeFile({ id: "gone", path: "/gone.txt", created_at: "2026-12-01T00:00:00.000Z" }),
			SITE,
		);
		softDelete(db, "files", "gone", SITE);

		const rows = listFilesActiveByCreatedDesc(db);
		expect(rows.map((r) => r.id)).toEqual(["new", "mid", "old"]);
	});

	it("returns [] when there are no live rows", () => {
		expect(listFilesActiveByCreatedDesc(db)).toEqual([]);
	});
});

// --- listWorkspaceFiles: mount-path exclusion ---------------------------

describe("listWorkspaceFiles", () => {
	it("excludes /mnt/* and deleted rows, keeps active workspace files", () => {
		insertRow(db, "files", makeFile({ id: "w1", path: "/work.txt", content: "a" }), SITE);
		insertRow(db, "files", makeFile({ id: "w2", path: "/dir/nested.txt", content: "b" }), SITE);
		insertRow(db, "files", makeFile({ id: "m1", path: "/mnt/repo/file.txt", content: "c" }), SITE);
		insertRow(db, "files", makeFile({ id: "d1", path: "/deleted.txt", content: "d" }), SITE);
		softDelete(db, "files", "d1", SITE);

		const rows = listWorkspaceFiles(db);
		const paths = rows.map((r) => r.path).sort();
		expect(paths).toEqual(["/dir/nested.txt", "/work.txt"]);
	});

	it("returns [] on an empty table", () => {
		expect(listWorkspaceFiles(db)).toEqual([]);
	});
});

// --- file arrivals: local storage order (#922) --------------------------

describe("listFileArrivals", () => {
	const paths = (since = 0) => listFileArrivals(db, since).map(({ path }) => path);

	it("lists each stored, changed or deleted path once, in storage order", () => {
		expect(lastFileArrival(db)).toBe(0);
		insertRow(db, "files", makeFile({ id: "a", path: "/a", modified_at: "2026-09-01" }), SITE);
		insertRow(db, "files", makeFile({ id: "b", path: "/b", modified_at: "2001-01-01" }), SITE);
		insertRow(db, "files", makeFile({ id: "m", path: "/mnt/x" }), SITE);
		expect(paths()).toEqual(["/a", "/b"]);

		const seen = lastFileArrival(db);
		updateRow(db, "files", "a", { content: "new" }, SITE);
		expect(paths(seen)).toEqual(["/a"]);
		softDelete(db, "files", "b", SITE);
		expect(paths(seen)).toEqual(["/a", "/b"]);
	});

	it("never reuses a sequence number, and lists both paths of a rename", () => {
		insertRow(db, "files", makeFile({ id: "a", path: "/a" }), SITE);
		const seen = lastFileArrival(db);
		db.run("DELETE FROM file_arrivals");
		db.run("UPDATE files SET path = '/b' WHERE id = 'a'");
		expect(paths(seen)).toEqual(["/a", "/b"]);
	});

	it("seeks past the cursor instead of scanning", () => {
		const plan = db
			.query("EXPLAIN QUERY PLAN SELECT seq, path FROM file_arrivals WHERE seq > ? ORDER BY seq")
			.all(1) as Array<{ detail: string }>;
		expect(plan.map(({ detail }) => detail)).toEqual([
			"SEARCH file_arrivals USING INTEGER PRIMARY KEY (rowid>?)",
		]);
	});
});

// --- LIKE-prefix listing finders ----------------------------------------

describe("listFilePathContentByPrefixActive", () => {
	it("matches the LIKE pattern and omits deleted rows", () => {
		insertRow(db, "files", makeFile({ id: "a", path: "/proj/a.txt", content: "ca" }), SITE);
		insertRow(db, "files", makeFile({ id: "b", path: "/proj/b.txt", content: "cb" }), SITE);
		insertRow(db, "files", makeFile({ id: "c", path: "/other/c.txt", content: "cc" }), SITE);
		insertRow(db, "files", makeFile({ id: "d", path: "/proj/d.txt", content: "cd" }), SITE);
		softDelete(db, "files", "d", SITE);

		const rows = listFilePathContentByPrefixActive(db, "/proj/%");
		const out = rows
			.map((r) => ({ path: r.path, content: r.content }))
			.sort((x, y) => (x.path < y.path ? -1 : 1));
		expect(out).toEqual([
			{ path: "/proj/a.txt", content: "ca" },
			{ path: "/proj/b.txt", content: "cb" },
		]);
	});

	it("returns [] when no path matches the pattern", () => {
		insertRow(db, "files", makeFile({ id: "a", path: "/proj/a.txt" }), SITE);
		expect(listFilePathContentByPrefixActive(db, "/none/%")).toEqual([]);
	});
});

describe("listFileIdPathSizeByPrefixActive", () => {
	it("projects {id, path, size_bytes} for matching active rows", () => {
		insertRow(db, "files", makeFile({ id: "a", path: "/p/a.txt", size_bytes: 10 }), SITE);
		insertRow(db, "files", makeFile({ id: "b", path: "/p/b.txt", size_bytes: 20 }), SITE);
		insertRow(db, "files", makeFile({ id: "c", path: "/q/c.txt", size_bytes: 30 }), SITE);

		const rows = listFileIdPathSizeByPrefixActive(db, "/p/%");
		const out = rows.sort((x, y) => (x.path < y.path ? -1 : 1));
		expect(out).toEqual([
			{ id: "a", path: "/p/a.txt", size_bytes: 10 },
			{ id: "b", path: "/p/b.txt", size_bytes: 20 },
		]);
	});
});

it("lists only matching tombstones needing payload cleanup without loading payloads", () => {
	for (const row of [
		makeFile({ id: "payload", path: "/captures/a.body", deleted: 1 }),
		makeFile({ id: "empty", path: "/captures/b.body", deleted: 1, content: "", size_bytes: 0 }),
		makeFile({ id: "size", path: "/captures/c.body", deleted: 1, content: null, size_bytes: 1 }),
		makeFile({ id: "clean", path: "/captures/d.body", deleted: 1, content: null, size_bytes: 0 }),
		makeFile({ id: "active", path: "/captures/e.body" }),
		makeFile({ id: "other", path: "/other/f.body", deleted: 1 }),
	])
		insertRow(db, "files", row, SITE);
	const rows = listFileTombstonesWithPayloadByPrefix(db, "/captures/%");
	expect(rows.map((row) => row.id).sort()).toEqual(["empty", "payload", "size"]);
	for (const row of rows) expect(Object.keys(row).sort()).toEqual(["id", "modified_at", "path"]);
	expect(listFileTombstonesWithPayloadByPrefix(db, "/absent/%")).toEqual([]);
});
