import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	CONSISTENCY_TABLES,
	insertRow,
	prepareRecoveryTable,
	RecoverySchemaMismatch,
	updateRow,
} from "@bound/core";
import { getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { mergeRecoveryPage } from "../recovery-merge.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import {
	acceptRecoveryTransferPage,
	applyRecoveryTransferReply,
	type RecoveryPagePosition,
	readRecoveryTransferPage,
} from "../recovery-page.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const old = "2026-01-01T00:00:00.000Z";
const newer = "2026-01-02T00:00:00.000Z";
const peer = "spoke";
const hub = "hub";
const first = { phase: "deleted", table: "users", after: null } as const;
const live = { ...first, phase: "live" } as const;
const permit = () => true;

function user(db: Database, id: string, siteId: string, display_name = id, deleted = 0) {
	insertRow(
		db,
		"users",
		{ id, display_name, first_seen_at: old, modified_at: old, deleted },
		siteId,
	);
}

function owe(db: Database) {
	updatePeerCursor(db, peer, { last_confirmed: "2020-01-01T00:00:00.000Z_0000_hub" });
	const { deleted } = pruneWithRecoveryForTest(db, "9999-01-01T00:00:00.000Z_0000_hub", permit);
	expect(deleted).toBeGreaterThan(0);
	return getRecoveryObligation(db, peer)!;
}

function serve(
	db: Database,
	gap: ReturnType<typeof owe>,
	cursor: RecoveryPagePosition = live,
	admits = permit,
) {
	return readRecoveryTransferPage(db, peer, gap, cursor, admits);
}

function requirePage(reply: ReturnType<typeof serve>) {
	if (reply.status !== "page") throw new Error(`Expected a page, got ${reply.status}`);
	return reply;
}

function image(db: Database, id = "x", overrides = {}) {
	return {
		table: "users",
		phase: "live",
		columns: prepareRecoveryTable(db, "users").columns,
		rows: [
			{
				id,
				display_name: id,
				first_seen_at: old,
				modified_at: old,
				deleted: 0,
				platform_ids: null,
				...overrides,
			},
		],
		complete: true,
	};
}

test("absence, changed exact gap, and missing table admission cannot serve rows", () => {
	using f = recoveryWalFixture();
	using db = f.open(hub);
	user(db, "missed", hub);
	const gap = owe(db);
	expect(readRecoveryTransferPage(db, "other", gap, live, permit).status).toBe("stale-gap");
	expect(serve(db, gap, live, () => false).status).toBe("not-admitted");
	user(db, "new", hub);
	owe(db);
	expect(serve(db, gap).status).toBe("stale-gap");
});

test("keyset paging caps rows, explicitly completes empty windows, and does not repeat the last key", () => {
	using f = recoveryWalFixture();
	using db = f.open(hub);
	for (let i = 0; i < 33; i++) user(db, `id${String(i).padStart(2, "0")}`, hub);
	const gap = owe(db);
	const initial = serve(db, gap);
	expect(initial).toMatchObject({
		status: "page",
		page: { complete: false },
		next: { after: "id31" },
	});
	const { page, next } = requirePage(initial);
	expect(page.rows).toHaveLength(32);
	if (!next) throw new Error("Missing continuation");
	const final = serve(db, gap, next);
	expect(final).toMatchObject({ status: "page", page: { complete: true, rows: [{ id: "id32" }] } });
	expect(serve(db, gap, first)).toMatchObject({
		status: "page",
		page: { rows: [], complete: false },
	});
});

test("a NOCASE primary key is rejected before scanning even one row", () => {
	using f = recoveryWalFixture();
	using db = f.open(hub);
	user(db, "missed", hub);
	const gap = owe(db);
	db.exec(`DROP TABLE users;
		CREATE TABLE users (
			id TEXT PRIMARY KEY COLLATE NOCASE,
			display_name TEXT NOT NULL,
			first_seen_at TEXT NOT NULL,
			modified_at TEXT NOT NULL,
			deleted INTEGER NOT NULL,
			platform_ids TEXT
		) STRICT`);
	expect(() => prepareRecoveryTable(db, "users")).toThrow(RecoverySchemaMismatch);
	expect(serve(db, gap)).toEqual({ status: "schema-mismatch" });
});

test("byte budget counts JSON escaping and does not skip the first row that cannot fit", () => {
	using f = recoveryWalFixture();
	using db = f.open(hub);
	user(db, "a", hub);
	user(db, "b", hub, "\u0001".repeat(180_000));
	const gap = owe(db);
	const initial = serve(db, gap);
	expect(initial).toMatchObject({
		status: "page",
		page: { complete: false, rows: [{ id: "a" }] },
		next: { after: "a" },
	});
	const { next } = requirePage(initial);
	if (!next) throw new Error("Missing continuation");
	expect(serve(db, gap, next)).toEqual({ status: "row-too-large" });
});

test("over-budget projected singleton is not loaded by the recovery page query", () => {
	using f = recoveryWalFixture();
	using db = f.open(hub);
	user(db, "a", hub, "x".repeat(1024 * 1024 + 1));
	const gap = owe(db);
	const query = db.query.bind(db);
	let projected = false;
	db.query = ((sql: string) => {
		if (sql.includes('AS "v0"')) projected = true;
		return query(sql);
	}) as typeof db.query;
	expect(serve(db, gap)).toEqual({ status: "row-too-large" });
	expect(projected).toBe(false);
});

test.each([
	["table", (page: ReturnType<typeof image>) => ({ ...page, table: "durable_work" })],
	[
		"column",
		(page: ReturnType<typeof image>) => ({ ...page, columns: [...page.columns, "secret"] }),
	],
	[
		"primary key",
		(page: ReturnType<typeof image>) => ({ ...page, rows: [{ ...page.rows[0], id: 1 }] }),
	],
	[
		"SQLite type",
		(page: ReturnType<typeof image>) => ({ ...page, rows: [{ ...page.rows[0], display_name: 7 }] }),
	],
	[
		"phase",
		(page: ReturnType<typeof image>) => ({ ...page, rows: [{ ...page.rows[0], deleted: 1 }] }),
	],
	[
		"duplicate",
		(page: ReturnType<typeof image>) => ({ ...page, rows: [...page.rows, ...page.rows] }),
	],
	[
		"keyset position",
		(page: ReturnType<typeof image>) => ({ ...page, rows: [{ ...page.rows[0], id: "a" }] }),
	],
	[
		"SQLite BINARY order",
		(page: ReturnType<typeof image>) => ({
			...page,
			rows: [
				{ ...page.rows[0], id: "𐀀" },
				{ ...page.rows[0], id: "\ue000" },
			],
		}),
	],
	[
		"bytes",
		(page: ReturnType<typeof image>) => ({
			...page,
			rows: [{ ...page.rows[0], display_name: "\u0001".repeat(180_000) }],
		}),
	],
	[
		"rows",
		(page: ReturnType<typeof image>) => ({
			...page,
			rows: Array.from({ length: 33 }, (_, i) => ({
				...page.rows[0],
				id: `x${String(i).padStart(2, "0")}`,
			})),
		}),
	],
] as const)("invalid %s is rejected before any row is applied", (_case, invalid) => {
	using f = recoveryWalFixture();
	using db = f.open(peer);
	const before = db.query("SELECT count(*) AS count FROM users").get();
	expect(() =>
		acceptRecoveryTransferPage(db, hub, { ...live, after: "b" }, invalid(image(db))),
	).toThrow("Invalid recovery transfer page");
	expect(db.query("SELECT count(*) AS count FROM users").get()).toEqual(before);
});

test("applying a complete page preserves newer spoke state and the unsent outbox across reopen", () => {
	using f = recoveryWalFixture();
	using hubDb = f.open(hub);
	user(hubDb, "missed", hub);
	user(hubDb, "shared", hub, "old hub");
	const gap = owe(hubDb);
	const { page } = requirePage(serve(hubDb, gap));
	let outbox: unknown;
	{
		using db = f.open(peer);
		user(db, "shared", peer, "new spoke");
		updateRow(db, "users", "shared", { display_name: "newer spoke", modified_at: newer }, peer);
		outbox = db.query("SELECT * FROM change_log ORDER BY hlc").all();
		acceptRecoveryTransferPage(db, hub, live, page);
	}
	using db = f.open(peer);
	acceptRecoveryTransferPage(db, hub, live, page);
	expect(db.query("SELECT id, display_name FROM users ORDER BY id").all()).toEqual([
		{ id: "missed", display_name: "missed" },
		{ id: "shared", display_name: "newer spoke" },
	]);
	expect(db.query("SELECT * FROM change_log ORDER BY hlc").all()).toEqual(outbox);
	expect(getPeerCursor(db, hub)).toBeNull();
	expect(getRecoveryObligation(hubDb, peer)).toEqual(gap);
});

test("a complete pass traverses every schema without exporting hints or legacy system messages", () => {
	using f = recoveryWalFixture();
	using source = f.open(hub);
	using target = f.open(peer);
	user(source, "missed", hub);
	insertRow(
		source,
		"threads",
		{
			id: "thread",
			user_id: "missed",
			interface: "web",
			host_origin: hub,
			created_at: old,
			last_message_at: old,
			modified_at: old,
			deleted: 0,
		},
		hub,
	);
	for (const role of ["system", "user"]) {
		source.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 'thread', ?, 'fixture', ?, ?, ?, 0)",
			[role, role, old, old, hub],
		);
	}
	insertRow(
		source,
		"semantic_memory",
		{
			id: "memory",
			key: "fixture",
			value: "fixture",
			created_at: old,
			modified_at: old,
			deleted: 0,
		},
		hub,
	);
	source.run("UPDATE semantic_memory SET last_accessed_at = ?", [newer]);
	const gap = owe(source);
	let position: RecoveryPagePosition | null = first;
	const visited: string[] = [];
	for (let pageCount = 0; position && pageCount < 2 * CONSISTENCY_TABLES.length; pageCount++) {
		const { page, next } = requirePage(serve(source, gap, position));
		visited.push(`${position.phase}:${position.table}`);
		applyRecoveryTransferReply(target, hub, position, Buffer.from(JSON.stringify(page)));
		position = next;
	}
	expect(position).toBeNull();
	expect(visited).toEqual(
		["deleted", "live"].flatMap((phase) => CONSISTENCY_TABLES.map((table) => `${phase}:${table}`)),
	);
	expect(target.query("SELECT id FROM users").all()).toEqual([{ id: "missed" }]);
	expect(target.query("SELECT id FROM messages").all()).toEqual([{ id: "user" }]);
	expect(target.query("SELECT id, last_accessed_at FROM semantic_memory").all()).toEqual([
		{ id: "memory", last_accessed_at: null },
	]);
	expect(getRecoveryObligation(source, peer)).toEqual(gap);
});

test("a large live row in the tombstone pass does not strand a following deletion", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(hub);
	user(db, "a", hub, "x".repeat(1024 * 1024 + 1));
	user(db, "z", hub, "tombstone", 1);
	const gap = owe(db);
	expect(serve(db, gap, first)).toMatchObject({
		status: "page",
		page: { rows: [{ id: "z" }], complete: true },
	});
});

test("hub rejects malformed SQLite UTF-8 rather than returning a different current image", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(hub);
	user(db, "a", hub);
	const gap = owe(db);
	db.run("UPDATE users SET display_name = CAST(x'ff' AS TEXT) WHERE id = 'a'");
	expect(() => {
		expect(serve(db, gap)).toEqual({ status: "invalid-row-image" });
	}).not.toThrow();
});

test("hub rejects a BLOB in a text column rather than serving a placeholder image", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(hub);
	user(db, "a", hub);
	const gap = owe(db);
	db.exec(`DROP TABLE users;
		CREATE TABLE users (id TEXT PRIMARY KEY, display_name TEXT, first_seen_at TEXT,
			modified_at TEXT, deleted INTEGER, platform_ids TEXT);`);
	db.run("INSERT INTO users VALUES ('a', x'ff', ?, ?, 0, NULL)", [old, old]);
	expect(serve(db, gap)).toEqual({ status: "invalid-row-image" });
});

test("transfer reports a schema mismatch without a continuation", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(hub);
	user(db, "a", hub);
	const gap = owe(db);
	db.exec("ALTER TABLE users ADD COLUMN unexpected TEXT");
	expect(() => {
		expect(serve(db, gap)).toEqual({ status: "schema-mismatch" });
	}).not.toThrow();
});

test.each([
	["key over 4 KiB", "UPDATE users SET id = replace(hex(zeroblob(2049)), '0', 'b') WHERE id = 'b'"],
	["malformed key", "UPDATE users SET id = CAST(x'62ff' AS TEXT) WHERE id = 'b'"],
	["unsafe integer", "UPDATE users SET deleted = 9007199254740993 WHERE id = 'b'"],
] as const)(
	"%s leaves the live position unchanged and permits the tombstone pass",
	(_case, edit) => {
		using wal = recoveryWalFixture();
		using db = wal.open(hub);
		user(db, "a", hub);
		user(db, "b", hub);
		user(db, "z", hub, "tombstone", 1);
		const gap = owe(db);
		db.exec(edit);
		expect(() => {
			expect(serve(db, gap, first)).toMatchObject({
				status: "page",
				page: { rows: [{ id: "z" }] },
			});
		}).not.toThrow();
		expect(serve(db, gap)).toEqual({ status: "invalid-row-image" });
		expect(serve(db, gap)).toEqual({ status: "invalid-row-image" });
	},
);

test("a skipped malformed key at a page boundary remains a lossless seek anchor", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(hub);
	for (let i = 0; i < 31; i++) user(db, `a${i}`, hub);
	user(db, "b", hub);
	user(db, "z", hub, "tombstone", 1);
	const gap = owe(db);
	db.exec("UPDATE users SET id = CAST(x'62ff' AS TEXT) WHERE id = 'b'");
	let next: RecoveryPagePosition | null = null;
	expect(() => {
		const firstPage = requirePage(serve(db, gap, first));
		expect(firstPage.page.rows).toEqual([]);
		next = firstPage.next;
	}).not.toThrow();
	expect(serve(db, gap, next!)).toMatchObject({ status: "page", page: { rows: [{ id: "z" }] } });
});

test("spoke rejects a lone UTF-16 surrogate instead of storing a replacement character", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(peer);
	const bytes = Buffer.from(JSON.stringify(image(db, "a", { display_name: "\ud800" })));
	expect(() => applyRecoveryTransferReply(db, hub, live, bytes)).toThrow(
		"Invalid recovery transfer page",
	);
	expect(db.query("SELECT id FROM users").all()).toEqual([]);
});

test("a reply body is rejected by encoded size before JSON parse", () => {
	using wal = recoveryWalFixture();
	using db = wal.open(peer);
	const page = image(db);
	const bytes = Buffer.from(JSON.stringify(page));
	const oversize = Buffer.concat([bytes, Buffer.alloc(1024 * 1024, " ")]);
	expect(() => applyRecoveryTransferReply(db, hub, live, oversize)).toThrow(
		"Invalid recovery transfer page",
	);
	expect(db.query("SELECT id FROM users").all()).toEqual([]);
	applyRecoveryTransferReply(db, hub, live, bytes);
	expect(db.query("SELECT id FROM users").all()).toEqual([{ id: "x" }]);
});

for (const [size, reason] of [
	[1024 * 1024 + 1, "resident-row-too-large"],
	[600, "resident-read-budget"],
] as const) {
	test(`resident limit ${reason} records the table and key without contents`, () => {
		using wal = recoveryWalFixture();
		using db = wal.open(peer);
		user(db, "affected", peer, "PRIVATE".repeat(Math.ceil(size / 7)));
		const outbox = db.query("SELECT * FROM change_log").all();
		expect(() =>
			mergeRecoveryPage(db, image(db, "affected") as never, { role: "hub", siteId: hub }, 100),
		).toThrow();
		expect(
			db.query("SELECT table_name, row_key, reason FROM sync_recovery_conflicts").all(),
		).toEqual([{ table_name: "users", row_key: "affected", reason }]);
		expect(JSON.stringify(db.query("SELECT * FROM sync_recovery_conflicts").all())).not.toContain(
			"PRIVATE",
		);
		expect(db.query("SELECT * FROM change_log").all()).toEqual(outbox);
	});
}
