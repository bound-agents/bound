import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyMetricsSchema,
	applySchema,
	insertRow,
	listSyncRecoveryConflictLines,
	recordSyncRecoveryConflict,
	softDelete,
	updateRow,
} from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { updatePeerCursor } from "../peer-cursor.js";
import { mergeRecoveryPage, mergeRecoveryState } from "../recovery-merge.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { readRecoveryState, verifyRecoverySnapshot } from "../recovery-state.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const FROM_HUB = { role: "hub", siteId: "hub" } as const;
const FROM_SPOKE = { role: "spoke", siteId: "spoke" } as const;
const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-01T00:00:01.000Z";
const LATEST = "2026-01-01T00:00:02.000Z";

function database(path = ":memory:") {
	const db = new Database(path);
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function putFile(db: Database, id: string, site: string, path: string, modifiedAt = OLD) {
	insertRow(
		db,
		"files",
		{
			id,
			path,
			content: id,
			is_binary: 0,
			size_bytes: id.length,
			created_at: OLD,
			modified_at: modifiedAt,
			deleted: 0,
			created_by: null,
			host_origin: site,
		},
		site,
	);
}

async function digest(db: Database) {
	return verifyRecoverySnapshot(db.filename, {}).digest;
}

function lastHlc(db: Database) {
	const last = db
		.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1")
		.get();
	if (!last) throw new Error("Expected an outbox entry");
	return last.hlc;
}

async function pull(
	source: Database,
	target: Database,
	from: Parameters<typeof mergeRecoveryPage>[2],
) {
	await mergeRecoveryState(source, target, from, { pageSize: 1 });
}

test("two passes converge after pruning, preserve unsent writes, and honor tombstones before replacements", async () => {
	using wal = recoveryWalFixture();
	using hub = wal.open("hub");
	using peer = wal.open("spoke");
	for (const db of [hub, peer]) {
		putFile(db, "z-old", "hub", "shared.txt");
		putFile(db, "changed", "hub", "changed.txt");
	}
	updatePeerCursor(hub, "spoke", { last_confirmed: lastHlc(hub) });
	softDelete(hub, "files", "z-old", "hub", { modifiedAt: NEW });
	putFile(hub, "a-replacement", "hub", "shared.txt", NEW);
	const through = lastHlc(hub);
	putFile(hub, "retained", "hub", "retained.txt", NEW);
	const retained = lastHlc(hub);
	expect(pruneWithRecoveryForTest(hub, through, () => true).deleted).toBe(4);
	updateRow(peer, "files", "changed", { content: "unsent modification" }, "spoke", {
		modifiedAt: LATEST,
	});
	putFile(peer, "unsent", "spoke", "unsent.txt", LATEST);
	const pending = lastHlc(peer);
	await pull(hub, peer, FROM_HUB);
	await pull(peer, hub, FROM_SPOKE);
	expect(await digest(hub)).toBe(await digest(peer));
	expect(peer.query("SELECT deleted FROM files WHERE id = 'z-old'").get()).toEqual({ deleted: 1 });
	expect(hub.query("SELECT content FROM files WHERE id = 'changed'").get()).toEqual({
		content: "unsent modification",
	});
	expect(hub.query("SELECT site_id FROM change_log WHERE row_id = 'unsent'").get()).toEqual({
		site_id: "spoke",
	});
	expect(
		peer
			.query(
				"SELECT modified_at FROM snapshot_applied_rows WHERE table_name = 'files' AND row_id = 'z-old'",
			)
			.get(),
	).toEqual({ modified_at: NEW });
	expect(lastHlc(peer)).toBe(pending);
	expect(hub.query("SELECT hlc FROM change_log WHERE hlc = ?").get(retained)).not.toBeNull();
	expect(getRecoveryObligation(hub, "spoke")?.pruned_through_hlc).toBe(through);
});

test("a row that cannot apply rolls back its page, including provenance and outbox writes", async () => {
	using wal = recoveryWalFixture();
	using source = wal.open("source");
	using receiver = wal.open("receiver");
	putFile(source, "a", "spoke", "a.txt");
	putFile(source, "b", "spoke", "b.txt");
	receiver.exec(
		"CREATE TRIGGER fail_row BEFORE INSERT ON files WHEN new.id = 'b' BEGIN SELECT RAISE(IGNORE); END",
	);
	for await (const page of readRecoveryState(source)) {
		if (page.table !== "files") continue;
		for (const origin of [FROM_HUB, FROM_SPOKE]) {
			expect(() => mergeRecoveryPage(receiver, page, origin)).toThrow("row-constraint-conflict");
			expect(conflicts(receiver)).toContainEqual({
				peer_site_id: origin.siteId,
				table_name: "files",
				row_key: "b",
				reason: "row-constraint-conflict",
				first_seen_at: expect.any(String),
			});
			expect(receiver.query("SELECT id FROM files").all()).toEqual([]);
			expect(receiver.query("SELECT hlc FROM change_log").all()).toEqual([]);
			expect(receiver.query("SELECT row_id FROM snapshot_applied_rows").all()).toEqual([]);
		}
	}
	expect(await digest(receiver)).not.toBe(await digest(source));
});

test("equal-version tombstones win without fabricating new versions", async () => {
	using wal = recoveryWalFixture();
	using hub = wal.open("hub");
	using peer = wal.open("spoke");
	putFile(hub, "x", "hub", "x.txt");
	putFile(peer, "x", "hub", "x.txt");
	softDelete(peer, "files", "x", "spoke", { modifiedAt: OLD });
	await pull(hub, peer, FROM_HUB);
	await pull(peer, hub, FROM_SPOKE);
	expect(await digest(hub)).toBe(await digest(peer));
	expect(hub.query("SELECT deleted, modified_at FROM files WHERE id = 'x'").get()).toEqual({
		deleted: 1,
		modified_at: OLD,
	});
});

test("transfer streams all tombstones before any live row and fences both phases", async () => {
	using source = database();
	putFile(source, "a", "hub", "a.txt");
	putFile(source, "z", "hub", "z.txt");
	softDelete(source, "files", "z", "hub", { modifiedAt: NEW });
	const scan = readRecoveryState(source, { pageSize: 1, order: "tombstones-first" });
	let firstRow: Record<string, unknown> | undefined;
	while (!firstRow) {
		const page = await scan.next();
		if (page.done) throw new Error("Expected a tombstone");
		firstRow = page.value.rows[0];
	}
	expect(firstRow).toMatchObject({ id: "z", deleted: 1 });
	putFile(source, "new", "hub", "new.txt");
	await expect(scan.next()).rejects.toThrow("Recovery state changed during scan");
});

test("partial transfer can be repeated after both databases reopen without moving the cursor", async () => {
	using wal = recoveryWalFixture();
	let through: string;
	let confirmed: string;
	{
		using hub = wal.open("hub");
		using peer = wal.open("spoke");
		putFile(hub, "initial", "hub", "initial.txt");
		confirmed = lastHlc(hub);
		updatePeerCursor(hub, "spoke", { last_sent: confirmed, last_confirmed: confirmed });
		putFile(hub, "a", "hub", "a.txt");
		putFile(hub, "b", "hub", "b.txt");
		through = lastHlc(hub);
		expect(pruneWithRecoveryForTest(hub, through, () => true).deleted).toBe(3);
		putFile(peer, "local", "spoke", "local.txt");
		const controller = new AbortController();
		const pages = readRecoveryState(hub, { pageSize: 1, signal: controller.signal });
		for await (const page of pages) {
			if (page.table !== "files") continue;
			mergeRecoveryPage(peer, page, FROM_HUB);
			controller.abort(new Error("disconnected"));
			await expect(pages.next()).rejects.toThrow("disconnected");
			break;
		}
	}
	{
		using hub = wal.open("hub");
		using peer = wal.open("spoke");
		expect(getRecoveryObligation(hub, "spoke")?.pruned_through_hlc).toBe(through);
		expect(peer.query("SELECT id FROM files ORDER BY id").all()).toEqual([
			{ id: "a" },
			{ id: "local" },
		]);
		await pull(hub, peer, FROM_HUB);
		await pull(peer, hub, FROM_SPOKE);
		expect(await digest(hub)).toBe(await digest(peer));
		expect(getRecoveryObligation(hub, "spoke")?.pruned_through_hlc).toBe(through);
		expect(hub.query("SELECT last_sent, last_confirmed FROM sync_state").get()).toEqual({
			last_sent: confirmed,
			last_confirmed: confirmed,
		});
	}
});

test.each([FROM_HUB, FROM_SPOKE])(
	"a newer $role restore wins over an older tombstone in both directions",
	async (origin) => {
		using restored = database();
		using deleted = database();
		for (const db of [restored, deleted]) {
			putFile(db, "x", "hub", "x.txt");
			softDelete(db, "files", "x", "hub", { modifiedAt: NEW });
		}
		updateRow(restored, "files", "x", { content: "restored", deleted: 0 }, origin.siteId, {
			modifiedAt: LATEST,
		});
		const reverse = origin.role === "hub" ? FROM_SPOKE : FROM_HUB;
		await pull(deleted, restored, reverse);
		await pull(restored, deleted, origin);
		for (const db of [restored, deleted]) {
			expect(
				db.query("SELECT deleted, content, modified_at FROM files WHERE id = 'x'").get(),
			).toEqual({
				deleted: 0,
				content: "restored",
				modified_at: LATEST,
			});
		}
	},
);

async function pageFor(db: Database, table: Parameters<typeof mergeRecoveryPage>[1]["table"]) {
	for await (const page of readRecoveryState(db)) {
		if (page.table === table) return page;
	}
	throw new Error(`Missing test page for ${table}`);
}

function conflicts(db: Database) {
	return db
		.query(
			`SELECT peer_site_id, table_name, row_key, reason, first_seen_at
		FROM sync_recovery_conflicts ORDER BY peer_site_id, table_name, row_key, reason`,
		)
		.all();
}

function putCredential(db: Database, ciphertext: string) {
	db.run(
		`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id,
		updated_by, created_at, modified_at) VALUES ('credential', 'oauth_bundle', 'mcp', 'srv', ?,
		'fixture-nonce', 'fixture-key', 'hub', ?, ?)`,
		[ciphertext, OLD, NEW],
	);
}

test("equal credential versions fail closed with metadata only, then higher generation resolves", async () => {
	using hub = database();
	using peer = database();
	putCredential(hub, "sealed-hub-fixture");
	putCredential(peer, "sealed-spoke-fixture");
	const page = await pageFor(peer, "credentials");
	expect(() => mergeRecoveryPage(hub, page, FROM_SPOKE)).toThrow("credential-version-conflict");
	expect(conflicts(hub)).toEqual([
		{
			peer_site_id: "spoke",
			table_name: "credentials",
			row_key: "credential",
			reason: "credential-version-conflict",
			first_seen_at: expect.any(String),
		},
	]);
	expect(hub.query("SELECT ciphertext FROM credentials").get()).toEqual({
		ciphertext: "sealed-hub-fixture",
	});
	expect(hub.query("SELECT hlc FROM change_log").all()).toEqual([]);
	peer.run("UPDATE credentials SET generation = 2, modified_at = ?", [OLD]);
	mergeRecoveryPage(hub, await pageFor(peer, "credentials"), FROM_SPOKE);
	expect(hub.query("SELECT generation, ciphertext FROM credentials").get()).toEqual({
		generation: 2,
		ciphertext: "sealed-spoke-fixture",
	});
	expect(conflicts(hub)).toEqual([]);
});

test("equal versions use tombstone then hub authority for a non-id PK after schema repair", async () => {
	using hub = database();
	using spoke = database();
	hub.run(
		`INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES
		('tie', 'hub value', ?, 0), ('deleted', 'hub tombstone', ?, 1), ('restore', 'hub live', ?, 0)`,
		[NEW, NEW, NEW],
	);
	spoke.run(
		`INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES
		('tie', 'spoke value', ?, 0), ('deleted', 'spoke live', ?, 0), ('restore', 'spoke tombstone', ?, 1)`,
		[NEW, NEW, OLD],
	);
	spoke.exec("ALTER TABLE cluster_config ADD COLUMN extra TEXT");
	const page = await pageFor(hub, "cluster_config");
	expect(() => mergeRecoveryPage(spoke, page, FROM_HUB)).toThrow("schema-mismatch");
	expect(conflicts(spoke)).toEqual([
		{
			peer_site_id: "hub",
			table_name: "cluster_config",
			row_key: "",
			reason: "schema-mismatch",
			first_seen_at: expect.any(String),
		},
	]);
	spoke.exec("ALTER TABLE cluster_config DROP COLUMN extra");
	mergeRecoveryPage(spoke, page, FROM_HUB);
	expect(conflicts(spoke)).toEqual([]);
	const applied = [
		{ key: "deleted", value: "hub tombstone", deleted: 1 },
		{ key: "restore", value: "hub live", deleted: 0 },
		{ key: "tie", value: "hub value", deleted: 0 },
	];
	expect(spoke.query("SELECT key, value, deleted FROM cluster_config ORDER BY key").all()).toEqual(
		applied,
	);
	spoke.run(
		"UPDATE cluster_config SET value = 'other spoke tie', deleted = 0 WHERE key != 'restore'",
	);
	mergeRecoveryPage(hub, await pageFor(spoke, "cluster_config"), FROM_SPOKE);
	expect(hub.query("SELECT key, value, deleted FROM cluster_config ORDER BY key").all()).toEqual(
		applied,
	);
});

test("a secondary unique collision is durable across rollback and reopen, and only a committed retry clears it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-recovery-conflict-"));
	const path = join(dir, "hub.sqlite");
	using spoke = database();
	putFile(spoke, "a", "spoke", "first.txt");
	putFile(spoke, "b", "spoke", "shared.txt");
	const page = await pageFor(spoke, "files");
	try {
		let firstSeen: unknown;
		{
			using hub = database(path);
			putFile(hub, "local", "hub", "shared.txt");
			const through = lastHlc(hub);
			hub.run("INSERT INTO sync_recovery_obligations VALUES ('spoke', ?, ?)", [through, through]);
			expect(() => mergeRecoveryPage(hub, page, FROM_SPOKE)).toThrow("secondary-unique-conflict");
			const expected = [
				{
					peer_site_id: "spoke",
					table_name: "files",
					row_key: "b",
					reason: "secondary-unique-conflict",
					first_seen_at: expect.any(String),
				},
			];
			expect(conflicts(hub)).toEqual(expected);
			firstSeen = conflicts(hub)[0];
			expect(hub.query("SELECT id FROM files").all()).toEqual([{ id: "local" }]);
			expect(hub.query("SELECT hlc FROM change_log").all()).toEqual([{ hlc: through }]);
		}
		{
			using hub = database(path);
			const gap = getRecoveryObligation(hub, "spoke");
			expect(conflicts(hub)).toEqual([firstSeen]);
			expect(() => mergeRecoveryPage(hub, page, FROM_SPOKE)).toThrow("secondary-unique-conflict");
			expect(conflicts(hub)).toEqual([firstSeen]);
			softDelete(hub, "files", "local", "hub", { modifiedAt: NEW });
			mergeRecoveryPage(hub, page, { role: "spoke", siteId: "other-spoke" });
			expect(conflicts(hub)).toEqual([firstSeen]);
			mergeRecoveryPage(hub, page, FROM_SPOKE);
			expect(conflicts(hub)).toEqual([]);
			expect(getRecoveryObligation(hub, "spoke")).toEqual(gap);
			expect(hub.query("SELECT peer_site_id FROM sync_state").all()).toEqual([]);
		}
	} finally {
		cleanupTmpDirSync(dir);
	}
});

function putMessage(db: Database, content: string, modifiedAt: string | null) {
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, modified_at)
		VALUES ('message', 'thread', 'assistant', ?, ?, 'hub', ?)`,
		[content, OLD, modifiedAt],
	);
}

test("divergent null-version append-only images must not overwrite an existing row", async () => {
	using hub = database();
	using spoke = database();
	putMessage(hub, "hub original", null);
	putMessage(spoke, "spoke original", null);
	const page = await pageFor(hub, "messages");
	expect(() => mergeRecoveryPage(spoke, page, FROM_HUB)).toThrow("append-only-conflict");
	expect(spoke.query("SELECT content FROM messages").get()).toEqual({ content: "spoke original" });
	spoke.run("UPDATE messages SET content = 'redacted', modified_at = ?", [NEW]);
	mergeRecoveryPage(spoke, page, FROM_HUB);
	mergeRecoveryPage(hub, await pageFor(spoke, "messages"), FROM_SPOKE);
	expect(hub.query("SELECT content, modified_at FROM messages").get()).toEqual({
		content: "redacted",
		modified_at: NEW,
	});
	expect(conflicts(spoke)).toEqual([]);
});

test("an absent target schema records a table-wide conflict and matching empty pages clear it", async () => {
	using hub = database();
	using spoke = database();
	const page = await pageFor(hub, "files");
	spoke.exec("DROP TABLE files");
	expect(() => mergeRecoveryPage(spoke, page, FROM_HUB)).toThrow("schema-mismatch");
	expect(conflicts(spoke)).toEqual([
		{
			peer_site_id: "hub",
			table_name: "files",
			row_key: "",
			reason: "schema-mismatch",
			first_seen_at: expect.any(String),
		},
	]);
	applySchema(spoke);
	mergeRecoveryPage(spoke, page, FROM_HUB);
	expect(conflicts(spoke)).toEqual([]);
});

test("diagnostic pressure never evicts details and a committed scan clears overflow", async () => {
	using db = database();
	recordSyncRecoveryConflict(db, "first", "files", "blocked", "secondary-unique-conflict");
	const first = conflicts(db)[0];
	for (let i = 0; i < 70; i++) {
		recordSyncRecoveryConflict(db, `peer-${i}`, "files", "", "schema-mismatch");
		recordSyncRecoveryConflict(db, "busy", "files", `key-${i}`, "secondary-unique-conflict");
	}
	recordSyncRecoveryConflict(db, "first", "files", "blocked", "secondary-unique-conflict");
	expect(conflicts(db)).toContainEqual(first);
	const lines = listSyncRecoveryConflictLines(db);
	expect(lines.size).toBe(72);
	expect(lines.get("busy")?.join("\n")).toContain("files: additional conflict details omitted");
	expect(
		db.query("SELECT count(*) AS n FROM sync_recovery_conflicts WHERE peer_site_id = 'busy'").get(),
	).toEqual({ n: 64 });
	using source = database();
	for (let i = 0; i < 70; i++) putFile(source, `key-${i}`, "busy", `file-${i}.txt`);
	await pull(source, db, { role: "spoke", siteId: "busy" });
	expect(listSyncRecoveryConflictLines(db).has("busy")).toBe(false);
	expect(db.query("SELECT * FROM sync_state").all()).toEqual([]);
	expect(db.query("SELECT * FROM sync_recovery_obligations").all()).toEqual([]);
});

function fillDetails(db: Database) {
	for (let i = 0; i < 64; i++)
		recordSyncRecoveryConflict(db, "hub", "files", `detail-${i}`, "row-constraint-conflict");
}

test("retrying an omitted key leaves the same stored summary and does not claim a count", () => {
	using db = database();
	fillDetails(db);
	const record = () =>
		recordSyncRecoveryConflict(db, "hub", "files", "x", "row-constraint-conflict");
	record();
	const before = db.query("SELECT * FROM sync_recovery_conflict_overflow").all();
	// A freed detail slot must not make the same omitted observation count twice.
	db.run("DELETE FROM sync_recovery_conflicts WHERE row_key = 'detail-0'");
	record();
	expect(db.query("SELECT * FROM sync_recovery_conflict_overflow").all()).toEqual(before);
	expect(conflicts(db)).toHaveLength(63);
	expect(listSyncRecoveryConflictLines(db).get("hub")?.at(-1)).toContain(
		"files: additional conflict details omitted: row-constraint-conflict",
	);
});

test("sparse pages and the tombstone pass cannot skip an omitted live blocker", async () => {
	using db = database();
	using source = database();
	fillDetails(db);
	for (const id of ["a", "b", "c"]) {
		putFile(source, id, "hub", `${id}.txt`);
		recordSyncRecoveryConflict(db, "hub", "files", id, "row-constraint-conflict");
	}
	softDelete(source, "files", "a", "hub", { modifiedAt: NEW });
	softDelete(source, "files", "c", "hub", { modifiedAt: NEW });
	const full = await pageFor(source, "files");
	mergeRecoveryPage(db, { ...full, rows: full.rows.filter((row) => row.id !== "b") }, FROM_HUB);
	const hasOverflow = () =>
		db.query("SELECT 1 FROM sync_recovery_conflict_overflow").get() !== null;
	expect(hasOverflow()).toBe(true);
	db.exec(
		"CREATE TRIGGER block_b BEFORE INSERT ON files WHEN new.id = 'b' BEGIN SELECT RAISE(IGNORE); END",
	);
	await expect(pull(source, db, FROM_HUB)).rejects.toThrow("row-constraint-conflict");
	expect(hasOverflow()).toBe(true);
	db.exec("DROP TRIGGER block_b");
	await pull(source, db, FROM_HUB);
	expect(hasOverflow()).toBe(false);
});

test("ordered live coverage retires absent details, but sparse pages and a failed scan cannot skip a blocker", async () => {
	using db = database();
	using source = database();
	for (const id of ["a-gone", "b-live", "c-blocked", "d-tombstone"]) {
		putFile(source, id, "hub", `${id}.txt`);
	}
	softDelete(source, "files", "d-tombstone", "hub", { modifiedAt: NEW });
	db.exec(`CREATE TRIGGER block_files BEFORE INSERT ON files
		WHEN new.id IN ('a-gone', 'c-blocked') BEGIN SELECT RAISE(IGNORE); END`);
	const full = await pageFor(source, "files");
	for (const id of ["a-gone", "c-blocked"]) {
		expect(() =>
			mergeRecoveryPage(db, { ...full, rows: full.rows.filter((row) => row.id === id) }, FROM_HUB),
		).toThrow("row-constraint-conflict");
	}
	source.run("DELETE FROM files WHERE id = 'a-gone'");
	recordSyncRecoveryConflict(db, "hub", "files", "z-gone", "row-constraint-conflict");
	const before = conflicts(db);
	mergeRecoveryPage(
		db,
		{ ...full, rows: full.rows.filter((row) => row.id === "d-tombstone") },
		FROM_HUB,
	);
	expect(conflicts(db)).toEqual(before);
	await expect(pull(source, db, FROM_HUB)).rejects.toThrow("row-constraint-conflict");
	// Only the prefix ending at b-live committed. Keep the original blocker and the tail.
	expect(conflicts(db)).toEqual(before.slice(1));
	db.exec("DROP TRIGGER block_files");
	await pull(source, db, FROM_HUB);
	expect(listSyncRecoveryConflictLines(db).has("hub")).toBe(false);
});

test("a complete ordered scan retires a detail for a filtered system message", async () => {
	using db = database();
	using source = database();
	putMessage(source, "filtered fixture", NEW);
	const full = await pageFor(source, "messages");
	expect(() =>
		mergeRecoveryPage(db, { ...full, rows: [{ ...full.rows[0], role: "system" }] }, FROM_HUB),
	).toThrow("invalid-row-image");
	source.run("UPDATE messages SET role = 'system'");
	mergeRecoveryPage(db, await pageFor(source, "messages"), FROM_HUB);
	expect(conflicts(db)).toHaveLength(1);
	await pull(source, db, FROM_HUB);
	expect(conflicts(db)).toEqual([]);
	expect(db.query("SELECT id FROM messages").all()).toEqual([]);
});

test("a matching empty page retires omitted schema diagnostics for that table only", async () => {
	using db = database();
	using source = database();
	fillDetails(db);
	for (const table of ["files", "messages"] as const) {
		recordSyncRecoveryConflict(db, "hub", table, "", "schema-mismatch");
	}
	mergeRecoveryPage(db, await pageFor(source, "files"), FROM_HUB);
	expect(db.query("SELECT table_name FROM sync_recovery_conflict_overflow").all()).toEqual([
		{ table_name: "messages" },
	]);
});

test.each([
	{ label: "bad tombstone", patch: { deleted: 7 }, omit: "", key: "message" },
	{ label: "system role", patch: { role: "system" }, omit: "", key: "message" },
	{ label: "bad version", patch: { modified_at: 7 }, omit: "", key: "message" },
	{
		label: "unsupported field",
		patch: { content: { secret: "private fixture" } },
		omit: "",
		key: "message",
	},
	{
		label: "missing column with equal cardinality",
		patch: { extra: "private fixture" },
		omit: "content",
		key: "message",
	},
	{ label: "unusable key", patch: { id: { secret: "private fixture" } }, omit: "", key: null },
	{ label: "missing key", patch: {}, omit: "id", key: null },
])("$label is a sanitized invalid-row-image conflict", async ({ patch, omit, key }) => {
	using db = database();
	using source = database();
	putMessage(source, "private fixture", NEW);
	const page = await pageFor(source, "messages");
	const invalid = { ...page.rows[0], ...patch };
	delete invalid[omit];
	expect(() => mergeRecoveryPage(db, { ...page, rows: [invalid] }, FROM_HUB)).toThrow(
		/^Recovery merge blocked: invalid-row-image$/,
	);
	expect(conflicts(db)).toEqual([
		{
			peer_site_id: "hub",
			table_name: "messages",
			row_key: key,
			reason: "invalid-row-image",
			first_seen_at: expect.any(String),
		},
	]);
	expect(listSyncRecoveryConflictLines(db).get("hub")?.join("\n")).not.toContain("private fixture");
	await pull(source, db, FROM_HUB);
	expect(conflicts(db)).toEqual([]);
});

test.each([
	{
		field: "key",
		key: null,
		sourceSchema:
			"DROP TABLE cluster_config; CREATE TABLE cluster_config (key INTEGER PRIMARY KEY, value TEXT, modified_at TEXT, deleted INTEGER)",
		insert: "INSERT INTO cluster_config VALUES (42, 'private fixture', ?, 0)",
	},
	{
		field: "deleted",
		key: "fixture",
		insert:
			"INSERT INTO cluster_config VALUES ('fixture', 'private fixture', ?, 1152921504606846976)",
	},
	{
		field: "payload",
		key: "fixture",
		sourceSchema: "ALTER TABLE cluster_config ADD COLUMN extra INTEGER",
		receiverSchema: "ALTER TABLE cluster_config ADD COLUMN extra INTEGER",
		insert:
			"INSERT INTO cluster_config (key, value, modified_at, deleted, extra) VALUES ('fixture', 'private fixture', ?, 0, 1152921504606846976)",
	},
])(
	"records malformed sender $field while scanning, without row contents",
	async ({ key, sourceSchema, receiverSchema, insert }) => {
		using source = database();
		using db = database();
		if (sourceSchema) source.exec(sourceSchema);
		if (receiverSchema) db.exec(receiverSchema);
		source.run(insert, [NEW]);
		await expect(pull(source, db, FROM_HUB)).rejects.toThrow(
			/^Recovery merge blocked: invalid-row-image$/,
		);
		expect(conflicts(db)).toEqual([
			{
				peer_site_id: "hub",
				table_name: "cluster_config",
				row_key: key,
				reason: "invalid-row-image",
				first_seen_at: expect.any(String),
			},
		]);
		expect(listSyncRecoveryConflictLines(db).get("hub")?.join("\n")).not.toContain(
			"private fixture",
		);
	},
);

test("records an unsafe local deleted value when breaking a version tie", async () => {
	using source = database();
	using db = database();
	source.run("INSERT INTO cluster_config VALUES ('fixture', 'incoming fixture', ?, 0)", [NEW]);
	db.run(
		"INSERT INTO cluster_config VALUES ('fixture', 'private fixture', ?, 1152921504606846976)",
		[NEW],
	);
	await expect(pull(source, db, FROM_HUB)).rejects.toThrow(
		/^Recovery merge blocked: invalid-row-image$/,
	);
	expect(conflicts(db)).toEqual([
		{
			peer_site_id: "hub",
			table_name: "cluster_config",
			row_key: "fixture",
			reason: "invalid-row-image",
			first_seen_at: expect.any(String),
		},
	]);
	expect(listSyncRecoveryConflictLines(db).get("hub")?.join("\n")).not.toContain("private fixture");
});

test("an invalid credential image is recorded without its contents", async () => {
	using db = database();
	using source = database();
	putCredential(source, "sealed fixture");
	const page = await pageFor(source, "credentials");
	const invalid = {
		...page,
		rows: [{ ...page.rows[0], ciphertext: { secret: "sealed fixture" } }],
	};
	expect(() => mergeRecoveryPage(db, invalid, FROM_HUB)).toThrow(
		/^Recovery merge blocked: invalid-row-image$/,
	);
	expect(conflicts(db)).toEqual([
		{
			peer_site_id: "hub",
			table_name: "credentials",
			row_key: "credential",
			reason: "invalid-row-image",
			first_seen_at: expect.any(String),
		},
	]);
});

test("a credential write rejected with SQLITE_MISMATCH records the credential key only", async () => {
	using db = database();
	using source = database();
	putCredential(source, "sealed fixture");
	db.exec(`CREATE TABLE recovery_fixture (id INTEGER PRIMARY KEY);
		CREATE TRIGGER reject_credential BEFORE INSERT ON credentials
		BEGIN INSERT INTO recovery_fixture VALUES (new.ciphertext); END`);
	const page = await pageFor(source, "credentials");
	expect(() => mergeRecoveryPage(db, page, FROM_HUB)).toThrow(
		/^Recovery merge blocked: invalid-row-image$/,
	);
	expect(conflicts(db)).toEqual([
		{
			peer_site_id: "hub",
			table_name: "credentials",
			row_key: "credential",
			reason: "invalid-row-image",
			first_seen_at: expect.any(String),
		},
	]);
	expect(db.query("SELECT id FROM credentials").all()).toEqual([]);
});

test("a credential write storage error is not diagnosed as a malformed row", async () => {
	using db = database();
	using source = database();
	putCredential(source, "sealed fixture");
	db.exec(`CREATE TRIGGER fail_credential_storage BEFORE INSERT ON credentials
		BEGIN INSERT INTO unavailable_storage VALUES (1); END`);
	const page = await pageFor(source, "credentials");
	expect(() => mergeRecoveryPage(db, page, FROM_HUB)).toThrow(
		"no such table: main.unavailable_storage",
	);
	expect(conflicts(db)).toEqual([]);
});

test("failure to persist a diagnostic does not replace the original merge error", async () => {
	using db = database();
	using source = database();
	putMessage(source, "fixture", NEW);
	const page = await pageFor(source, "messages");
	db.exec("DROP TABLE sync_recovery_conflicts");
	expect(() => mergeRecoveryPage(db, { ...page, columns: [] }, FROM_HUB)).toThrow(
		/^Recovery merge blocked: schema-mismatch$/,
	);
});

test.each([FROM_HUB, FROM_SPOKE])(
	"heals a legacy edge from the $role without changing its version",
	async (origin) => {
		using wal = recoveryWalFixture();
		using source = wal.open("source");
		using receiver = wal.open("receiver");
		source.exec("DROP TRIGGER memory_edges_canonical_relation_insert");
		source.run(
			`INSERT INTO memory_edges (id, source_key, target_key, relation, context, created_at, modified_at)
		VALUES ('edge', 'a', 'b', 'legacy phrase', 'extra context', ?, ?)`,
			[OLD, NEW],
		);
		const page = await pageFor(source, "memory_edges");
		mergeRecoveryPage(receiver, page, origin);
		mergeRecoveryPage(receiver, page, origin);
		expect(receiver.query("SELECT relation, context, modified_at FROM memory_edges").get()).toEqual(
			{
				relation: "related_to",
				context: "legacy phrase | extra context",
				modified_at: NEW,
			},
		);
		expect(conflicts(receiver)).toEqual([]);
		if (origin.role === "spoke") {
			const entries = receiver
				.query<{ row_data: string }, []>("SELECT row_data FROM change_log WHERE row_id = 'edge'")
				.all();
			expect(entries).toHaveLength(1);
			expect(JSON.parse(entries[0].row_data)).toMatchObject({
				relation: "related_to",
				context: "legacy phrase | extra context",
			});
		}
		const reverse = origin.role === "hub" ? FROM_SPOKE : FROM_HUB;
		mergeRecoveryPage(source, await pageFor(receiver, "memory_edges"), reverse);
		expect(source.query("SELECT relation, context, modified_at FROM memory_edges").get()).toEqual({
			relation: "related_to",
			context: "legacy phrase | extra context",
			modified_at: NEW,
		});
		expect(await digest(receiver)).toBe(await digest(source));
	},
);

test.each([
	"SELECT RAISE(ABORT, 'fixture row contents')",
	"UPDATE files SET size_bytes = NULL WHERE id = new.id",
	"UPDATE files SET content = 'fixture row contents' WHERE id = new.id",
])("records a rejected or rewritten row without exposing its contents (%s)", async (statement) => {
	using source = database();
	using receiver = database();
	putFile(source, "a", "spoke", "a.txt");
	putFile(source, "b", "spoke", "b.txt");
	receiver.exec(
		`CREATE TRIGGER reject_file AFTER INSERT ON files WHEN new.id = 'b' BEGIN ${statement}; END`,
	);
	const page = await pageFor(source, "files");
	expect(() => mergeRecoveryPage(receiver, page, FROM_SPOKE)).toThrow(
		/^Recovery merge blocked: row-constraint-conflict$/,
	);
	expect(conflicts(receiver)).toEqual([
		{
			peer_site_id: "spoke",
			table_name: "files",
			row_key: "b",
			reason: "row-constraint-conflict",
			first_seen_at: expect.any(String),
		},
	]);
	expect(receiver.query("SELECT id FROM files").all()).toEqual([]);
	expect(receiver.query("SELECT hlc FROM change_log").all()).toEqual([]);
	receiver.exec("DROP TRIGGER reject_file");
	mergeRecoveryPage(receiver, page, FROM_SPOKE);
	expect(conflicts(receiver)).toEqual([]);
});

test.each(["0", "9223372036854775807"])(
	"reports invalid local credential generation %s without exposing row contents",
	async (generation) => {
		using hub = database();
		using peer = database();
		putCredential(hub, "local fixture");
		putCredential(peer, "remote fixture");
		hub.exec(`UPDATE credentials SET generation = ${generation}`);
		const page = await pageFor(peer, "credentials");
		expect(() => mergeRecoveryPage(hub, page, FROM_SPOKE)).toThrow(
			/^Recovery merge blocked: credential-version-conflict$/,
		);
		expect(conflicts(hub)).toEqual([
			{
				peer_site_id: "spoke",
				table_name: "credentials",
				row_key: "credential",
				reason: "credential-version-conflict",
				first_seen_at: expect.any(String),
			},
		]);
		expect(hub.query("SELECT hlc FROM change_log").all()).toEqual([]);
	},
);
