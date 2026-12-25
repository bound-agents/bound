import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { insertRow } from "../../change-log";
import { applyMetricsSchema } from "../../metrics-schema";
import { computePkBucket } from "../../row-buckets";
import { applySchema } from "../../schema";
import {
	prepareOutboxAuditEvidence,
	prepareOutboxAuditPages,
	readOutboxAuditCursors,
	readOutboxAuditRecentPass,
	readRecentOutboxAuditPage,
	saveOutboxAuditCursors,
	saveOutboxAuditRecentPass,
} from "../queries/outbox-audit";

const OLD = "2026-01-01T00:00:00.000Z";
const LOWER = "2026-01-02T00:00:00.000Z";
const UPPER = "2026-01-03T00:00:00.000Z";
const NEW = "2026-01-04T00:00:00.000Z";

const auditRow = (id: string, modified_at = LOWER, snapshot = 0) => ({
	row_id: id,
	modified_at,
	snapshot,
});

describe("outbox audit repository", () => {
	let db: Database;
	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});
	afterEach(() => db.close());

	it("keeps only valid local cursors and stores recent-pass proof separately", () => {
		expect(readOutboxAuditCursors(db)).toEqual({});
		expect(readOutboxAuditRecentPass(db)).toBeNull();
		const cursors = { files: { bucket: 0, pk: "file" }, client_sessions: { rowid: 7 } };
		saveOutboxAuditCursors(db, cursors);
		saveOutboxAuditRecentPass(db, UPPER);
		expect(readOutboxAuditRecentPass(db)).toBe(UPPER);
		expect(readOutboxAuditCursors(db)).toEqual(cursors);
		const replace = db.prepare(
			"UPDATE host_meta SET value = ? WHERE key = 'outbox_audit_cursors_v1'",
		);
		replace.run(
			JSON.stringify({ ...cursors, messages: { bucket: -1, pk: "bad" }, turns: { rowid: 1.5 } }),
		);
		expect(readOutboxAuditCursors(db)).toEqual(cursors);
		replace.run("{");
		expect(readOutboxAuditCursors(db)).toEqual({});
	});

	it("seeks live files by modification time, including snapshot provenance", () => {
		db.run(
			`INSERT INTO files (id, path, size_bytes, created_at, modified_at, deleted)
			VALUES ('old', '/old', 0, ?, ?, 0), ('live', '/live', 0, ?, ?, 0),
			       ('gone', '/gone', 0, ?, ?, 1), ('fresh', '/fresh', 0, ?, ?, 0)`,
			[OLD, OLD, OLD, LOWER, OLD, LOWER, OLD, NEW],
		);
		db.run("INSERT INTO snapshot_applied_rows VALUES ('files', 'live', ?)", [LOWER]);
		expect(readRecentOutboxAuditPage(db, "files", LOWER, LOWER, UPPER)).toEqual({
			visited: 1,
			rows: [auditRow("live", LOWER, 1)],
		});
		expect(readRecentOutboxAuditPage(db, "files", NEW, LOWER, UPPER)).toBeNull();
		expect(readRecentOutboxAuditPage(db, "semantic_memory", LOWER, LOWER, UPPER)).toBeNull();
	});

	it("seeks messages and turns by creation time before filtering modification time", () => {
		applyMetricsSchema(db);
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, host_origin, created_at, modified_at)
			VALUES ('message', 'thread', 'user', '', 'site', ?, ?),
			       ('recent-but-unstable', 'thread', 'user', '', 'site', ?, ?),
			       ('old-but-changed', 'thread', 'user', '', 'site', ?, ?)`,
			[LOWER, LOWER, UPPER, NEW, OLD, LOWER],
		);
		db.run(
			`INSERT INTO turns (id, model_id, tokens_in, tokens_out, created_at, modified_at)
			VALUES ('turn', 'model', 1, 1, ?, ?)`,
			[LOWER, UPPER],
		);
		expect(readRecentOutboxAuditPage(db, "messages", LOWER, LOWER, UPPER)).toEqual({
			visited: 2,
			rows: [auditRow("message")],
		});
		expect(readRecentOutboxAuditPage(db, "turns", LOWER, LOWER, UPPER)).toEqual({
			visited: 1,
			rows: [auditRow("turn", UPPER)],
		});
		db.run("DROP INDEX idx_messages_created_host");
		expect(readRecentOutboxAuditPage(db, "messages", LOWER, LOWER, UPPER)).toBeNull();
	});

	it("rotates by bucket and primary key even when the cursor row is gone", () => {
		db.run(
			`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 33),
			fixture(id) AS (SELECT printf('file-%02d-same', i) FROM n)
			INSERT INTO files (id, path, size_bytes, created_at, modified_at, deleted)
			SELECT id, id, 0, ?, ?, iif(id = 'file-01-same', 1, 0) FROM fixture`,
			[OLD, LOWER],
		);
		const first = prepareOutboxAuditPages(db, "files", LOWER, UPPER)?.next().value;
		expect(first?.visited).toBe(32);
		expect(first?.rows.at(-1)).toMatchObject(auditRow("file-02-same"));
		db.run("DELETE FROM files WHERE id = 'file-02-same'");
		const resumed = [
			...(prepareOutboxAuditPages(db, "files", LOWER, UPPER, first?.next ?? undefined) ?? []),
		];
		expect(resumed.map(({ rows }) => rows)).toMatchObject([[auditRow("file-01-same")]]);
	});

	it("restarts client-session rotation when upgrading from a rowid cursor", () => {
		const stable = "stable-same";
		const fresh = "fresh-same";
		const bucket = computePkBucket(stable);
		db.run(
			`INSERT INTO client_sessions (rowid, id, connection_id, thread_id, site_id, created_at, modified_at)
			VALUES (5, ?, 'conn', 'thread', 'site', ?, ?), (6, ?, 'conn', 'thread', 'site', ?, ?)`,
			[stable, OLD, LOWER, fresh, OLD, NEW],
		);
		const pages = prepareOutboxAuditPages(db, "client_sessions", LOWER, UPPER, { rowid: 3 });
		expect([...(pages ?? [])]).toEqual([
			{ rows: [{ ...auditRow(stable), bucket }], visited: 2, next: { bucket, pk: fresh } },
		]);
		expect([...(prepareOutboxAuditPages(db, "client_sessions", NEW, UPPER) ?? [])]).toEqual([]);
		expect(prepareOutboxAuditPages(db, "turns", LOWER, UPPER)).toBeNull();
	});

	it("pages through memory timestamp ties and checks evidence by table and row", () => {
		insertRow(
			db,
			"semantic_memory",
			{
				id: "logged",
				key: "logged",
				value: "v",
				created_at: LOWER,
				modified_at: LOWER,
			},
			"site",
		);
		db.run(
			`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 33)
			INSERT INTO semantic_memory (id, key, value, created_at, modified_at)
			SELECT 'tie-' || i, 'tie-' || i, 'v', ?, ? FROM n
			UNION ALL SELECT 'next', 'next', 'v', ?, ?`,
			[LOWER, LOWER, UPPER, UPPER],
		);
		const pages = [...(prepareOutboxAuditPages(db, "semantic_memory", LOWER, UPPER) ?? [])];
		expect(pages.map(({ visited, next }) => ({ visited, next }))).toEqual([
			{ visited: 32, next: null },
			{ visited: 2, next: null },
			{ visited: 1, next: null },
		]);
		expect(pages[0]?.rows[0]).toEqual({ ...auditRow("tie-33"), cursor: 34 });
		expect(pages[2]?.rows[0]).toEqual({ ...auditRow("next", UPPER), cursor: 35 });
		const hasEntry = prepareOutboxAuditEvidence(db);
		expect(hasEntry("semantic_memory", "logged")).toEqual({ hit: 1 });
		expect(hasEntry("semantic_memory", "tie-33")).toBeNull();
		expect(hasEntry("files", "logged")).toBeNull();
	});
});
