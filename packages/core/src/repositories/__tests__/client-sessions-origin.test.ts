import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import { findClientSessionOriginByConnectionId } from "../client-sessions";

let db: Database;

function row(opts: {
	thread: string;
	at: string;
	satellite: string | null;
	cwd?: string;
	deleted?: 0 | 1;
}): void {
	db.run(
		`INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, satellite_meta, created_at, modified_at, deleted)
		 VALUES (?, 'conn', ?, 'site-a', ?, ?, ?, ?, ?)`,
		[
			`conn::${opts.thread}`,
			opts.thread,
			opts.satellite,
			opts.cwd === undefined ? null : JSON.stringify({ cwd: opts.cwd }),
			opts.at,
			opts.at,
			opts.deleted ?? 0,
		],
	);
}

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("findClientSessionOriginByConnectionId (#1085 R-ET78)", () => {
	it("a newer row without a satellite does not win", () => {
		row({ thread: "t1", at: "2026-01-01T00:00:00.000Z", satellite: "a@h", cwd: "/a" });
		row({ thread: "t2", at: "2026-01-02T00:00:00.000Z", satellite: null, cwd: "/newer" });
		expect(findClientSessionOriginByConnectionId(db, "conn")).toEqual({
			satellite: "a@h",
			directory: "/a",
		});
	});

	it("a live row wins over a newer deleted one", () => {
		row({ thread: "t1", at: "2026-01-01T00:00:00.000Z", satellite: "live@h", cwd: "/live" });
		row({
			thread: "t2",
			at: "2026-01-02T00:00:00.000Z",
			satellite: "gone@h",
			cwd: "/gone",
			deleted: 1,
		});
		expect(findClientSessionOriginByConnectionId(db, "conn")).toEqual({
			satellite: "live@h",
			directory: "/live",
		});
	});

	it("a deleted row alone is used", () => {
		row({
			thread: "t1",
			at: "2026-01-01T00:00:00.000Z",
			satellite: "gone@h",
			cwd: "/gone",
			deleted: 1,
		});
		expect(findClientSessionOriginByConnectionId(db, "conn")).toEqual({
			satellite: "gone@h",
			directory: "/gone",
		});
	});

	it("no row, or a row without a directory, gives null", () => {
		expect(findClientSessionOriginByConnectionId(db, "conn")).toBeNull();
		row({ thread: "t1", at: "2026-01-01T00:00:00.000Z", satellite: "a@h" });
		expect(findClientSessionOriginByConnectionId(db, "conn")).toBeNull();
	});
});
