import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import {
	cleanupEmptyThreads,
	cleanupOutboxAuditEntries,
	cleanupStaleFiles,
} from "../cleanup-stale-files";

describe("cleanupStaleFiles", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `cleanup-stale-${randomBytes(4).toString("hex")}-`));
		const dbPath = join(tmpDir, "test.db");
		db = createDatabase(dbPath);
		applySchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		db.run("DELETE FROM files");
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	it("soft-deletes tool-results files older than 48h", () => {
		const old = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
		const recent = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();

		insertRow(
			db,
			"files",
			{
				id: randomUUID(),
				path: "/home/user/.tool-results/old.txt",
				content: "x",
				is_binary: 0,
				size_bytes: 1,
				created_at: old,
				modified_at: old,
				deleted: 0,
			},
			siteId,
		);
		insertRow(
			db,
			"files",
			{
				id: randomUUID(),
				path: "/home/user/.tool-results/recent.txt",
				content: "y",
				is_binary: 0,
				size_bytes: 1,
				created_at: recent,
				modified_at: recent,
				deleted: 0,
			},
			siteId,
		);

		const { pruned } = cleanupStaleFiles(db, siteId);
		expect(pruned).toBe(1);

		const remaining = db
			.prepare("SELECT path FROM files WHERE deleted = 0 ORDER BY path")
			.all() as Array<{ path: string }>;
		expect(remaining.map((r) => r.path)).toEqual(["/home/user/.tool-results/recent.txt"]);
	});

	it("soft-deletes /tmp files older than 48h", () => {
		const old = new Date(Date.now() - 50 * 60 * 60 * 1000).toISOString();

		insertRow(
			db,
			"files",
			{
				id: randomUUID(),
				path: "/tmp/old-cache.txt",
				content: "x",
				is_binary: 0,
				size_bytes: 1,
				created_at: old,
				modified_at: old,
				deleted: 0,
			},
			siteId,
		);

		const { pruned } = cleanupStaleFiles(db, siteId);
		expect(pruned).toBe(1);
	});

	it("does not touch workspace files regardless of age", () => {
		const old = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();

		insertRow(
			db,
			"files",
			{
				id: randomUUID(),
				path: "/home/user/notes.md",
				content: "x",
				is_binary: 0,
				size_bytes: 1,
				created_at: old,
				modified_at: old,
				deleted: 0,
			},
			siteId,
		);

		const { pruned } = cleanupStaleFiles(db, siteId);
		expect(pruned).toBe(0);
	});

	it("does not touch files younger than 48h", () => {
		const recent = new Date(Date.now() - 47 * 60 * 60 * 1000).toISOString();

		insertRow(
			db,
			"files",
			{
				id: randomUUID(),
				path: "/tmp/recent.txt",
				content: "x",
				is_binary: 0,
				size_bytes: 1,
				created_at: recent,
				modified_at: recent,
				deleted: 0,
			},
			siteId,
		);

		const { pruned } = cleanupStaleFiles(db, siteId);
		expect(pruned).toBe(0);
	});

	it("skips already-deleted files", () => {
		const old = new Date(Date.now() - 50 * 60 * 60 * 1000).toISOString();

		insertRow(
			db,
			"files",
			{
				id: randomUUID(),
				path: "/tmp/already-deleted.txt",
				content: "x",
				is_binary: 0,
				size_bytes: 1,
				created_at: old,
				modified_at: old,
				deleted: 0,
			},
			siteId,
		);
		// Soft-delete it
		db.prepare("UPDATE files SET deleted = 1 WHERE path = ?").run("/tmp/already-deleted.txt");

		const { pruned } = cleanupStaleFiles(db, siteId);
		expect(pruned).toBe(0);
	});
});

describe("cleanupOutboxAuditEntries", () => {
	let db: Database;
	const siteId = "cleanup-site";

	function seed(key: string, deleted = 0): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"semantic_memory",
			{
				id: randomUUID(),
				key,
				value: "{}",
				tier: "default",
				source: "validation:outbox-audit",
				created_at: now,
				modified_at: now,
				deleted,
			},
			siteId,
		);
	}

	function liveKeys(): string[] {
		return (
			db.prepare("SELECT key FROM semantic_memory WHERE deleted = 0 ORDER BY key").all() as Array<{
				key: string;
			}>
		).map((r) => r.key);
	}

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
	});

	it("soft-deletes legacy per-row findings and keeps the cadence marker", () => {
		seed("_validation:outbox-audit:semantic_memory:a");
		seed("_validation:outbox-audit:tasks:b");
		seed("_validation:outbox-audit-last-run");
		seed("_validation:r-vc9-last-run");
		seed("Xvalidation:outbox-audit:not-a-match");

		const { pruned } = cleanupOutboxAuditEntries(db, siteId);
		expect(pruned).toBe(2);
		expect(liveKeys()).toEqual([
			"Xvalidation:outbox-audit:not-a-match",
			"_validation:outbox-audit-last-run",
			"_validation:r-vc9-last-run",
		]);
		const tombstones = db
			.prepare(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'semantic_memory' AND row_data LIKE '%\"deleted\":1%'",
			)
			.get() as { n: number };
		expect(tombstones.n).toBe(2);
	});

	it("drains in bounded batches", () => {
		for (let i = 0; i < 5; i++) seed(`_validation:outbox-audit:semantic_memory:row-${i}`);
		expect(cleanupOutboxAuditEntries(db, siteId, 2).pruned).toBe(2);
		expect(cleanupOutboxAuditEntries(db, siteId, 2).pruned).toBe(2);
		expect(cleanupOutboxAuditEntries(db, siteId, 2).pruned).toBe(1);
		expect(cleanupOutboxAuditEntries(db, siteId, 2).pruned).toBe(0);
	});
});

describe("cleanupEmptyThreads", () => {
	let db: Database;
	const siteId = "cleanup-site";
	const NOW = Date.parse("2026-06-02T12:00:00.000Z");
	const OLD = new Date(NOW - 25 * 60 * 60 * 1000).toISOString();
	const FRESH = new Date(NOW - 23 * 60 * 60 * 1000).toISOString();

	function seedThread(id: string, ts = OLD, extra: Record<string, unknown> = {}): void {
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "user",
				interface: "web",
				host_origin: siteId,
				color: 0,
				title: null,
				summary: null,
				summary_through: null,
				summary_model_id: null,
				extracted_through: null,
				created_at: ts,
				last_message_at: ts,
				modified_at: ts,
				deleted: 0,
				...extra,
			} as Parameters<typeof insertRow<"threads">>[2],
			siteId,
		);
	}

	function liveThreadIds(): string[] {
		return (
			db.prepare("SELECT id FROM threads WHERE deleted = 0 ORDER BY id").all() as Array<{
				id: string;
			}>
		).map((r) => r.id);
	}

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
	});

	it("soft-deletes empty threads older than 24h and emits outbox tombstones", () => {
		seedThread("old-empty");
		seedThread("fresh-empty", FRESH);
		seedThread("old-with-msg");
		insertRow(
			db,
			"messages",
			{
				id: "m1",
				thread_id: "old-with-msg",
				role: "user",
				content: "hi",
				model_id: null,
				tool_name: null,
				created_at: OLD,
				modified_at: OLD,
				host_origin: "host",
				deleted: 0,
			} as Parameters<typeof insertRow<"messages">>[2],
			siteId,
		);

		const { pruned } = cleanupEmptyThreads(db, siteId, { now: NOW });
		expect(pruned).toBe(1);
		expect(liveThreadIds()).toEqual(["fresh-empty", "old-with-msg"]);

		const tombstone = db
			.prepare(
				"SELECT site_id, row_data FROM change_log WHERE table_name = 'threads' AND row_id = 'old-empty' ORDER BY hlc DESC LIMIT 1",
			)
			.get() as { site_id: string; row_data: string } | null;
		expect(tombstone).not.toBeNull();
		expect(tombstone?.site_id).toBe(siteId);
		expect(JSON.parse(tombstone?.row_data ?? "{}").deleted).toBe(1);
	});

	it("respects a custom maxAgeMs cutoff", () => {
		seedThread("fresh-empty", FRESH);
		expect(cleanupEmptyThreads(db, siteId, { now: NOW, maxAgeMs: 60 * 60 * 1000 }).pruned).toBe(1);
		expect(liveThreadIds()).toEqual([]);
	});

	it("never prunes a peer-originated thread whose messages may not have synced (#550)", () => {
		seedThread("peer-empty", OLD, { host_origin: "peer-site" });
		seedThread("local-empty", OLD, { host_origin: siteId });
		expect(cleanupEmptyThreads(db, siteId, { now: NOW }).pruned).toBe(1);
		expect(liveThreadIds()).toEqual(["peer-empty"]);
	});

	it("skips threads still referenced by a live client session", () => {
		seedThread("attached");
		insertRow(
			db,
			"client_sessions",
			{
				id: "s1",
				connection_id: "c1",
				thread_id: "attached",
				site_id: siteId,
				created_at: OLD,
				deleted: 0,
				modified_at: OLD,
			} as Parameters<typeof insertRow<"client_sessions">>[2],
			siteId,
		);
		expect(cleanupEmptyThreads(db, siteId, { now: NOW }).pruned).toBe(0);
		expect(liveThreadIds()).toEqual(["attached"]);
	});

	it("drains in bounded batches", () => {
		for (let i = 0; i < 5; i++) seedThread(`t-${i}`);
		expect(cleanupEmptyThreads(db, siteId, { now: NOW, limit: 2 }).pruned).toBe(2);
		expect(cleanupEmptyThreads(db, siteId, { now: NOW, limit: 2 }).pruned).toBe(2);
		expect(cleanupEmptyThreads(db, siteId, { now: NOW, limit: 2 }).pruned).toBe(1);
		expect(cleanupEmptyThreads(db, siteId, { now: NOW, limit: 2 }).pruned).toBe(0);
	});
});
