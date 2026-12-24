import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, saveOutboxAuditCursors } from "@bound/core";
import {
	outboxAuditSteps,
	runOutboxAuditValidation,
	shouldRunOutboxAuditValidation,
} from "../run-outbox-audit-validation";
import { drainValidation } from "../validation-batches";

const SITE_ID = "test-site";

// `change_log.timestamp` is stamped with real `Date.now()` inside
// `createChangeLogEntry` (HLC source), independent of the validator's
// `nowMs` parameter. Anchor test fixture timestamps to real time so
// the evidence horizon (= MIN(change_log.timestamp)) correctly
// orders against the test rows' `modified_at` values.
//
// FIXED_NOW is pinned 2 hours in the future so the validator's
// 30-min stability cutoff (FIXED_NOW - 30min) lands AFTER the
// change_log entries written during the test (at real now), which
// keeps freshly-seeded outbox rows out of the audit window only
// when they're explicitly stamped with a "recent" modified_at.
const FIXED_NOW = Date.now() + 2 * 60 * 60 * 1000;

// Pick a row created/modified far enough in the past that the audit's
// 30-min stability threshold lets it through, but recent enough
// (relative to real wall-clock now) that the evidence horizon does
// NOT exclude it.
const STABLE_PAST = new Date(FIXED_NOW - 60 * 60 * 1000).toISOString();

// Even older relative to FIXED_NOW, but still after real wall-clock
// now — used to seed a baseline outbox row whose change_log
// timestamp anchors the audit's evidence horizon at or before
// STABLE_PAST so subsequent test rows fall inside the audit window.
const HORIZON_ANCHOR_PAST = new Date(FIXED_NOW - 90 * 60 * 1000).toISOString();

/**
 * Seed one outbox-routed row so `change_log` is non-empty and the
 * audit has a horizon old enough to include rows at STABLE_PAST.
 * Without this anchor, the audit short-circuits with no claim space
 * and reports zero violations regardless of bypassed rows.
 */
function seedHorizonAnchor(db: Database): void {
	insertRow(
		db,
		"semantic_memory",
		{
			id: "horizon-anchor-id",
			key: "horizon-anchor-key",
			value: "v",
			tier: "default",
			source: "test",
			modified_at: HORIZON_ANCHOR_PAST,
			last_accessed_at: HORIZON_ANCHOR_PAST,
			created_at: HORIZON_ANCHOR_PAST,
			deleted: 0,
		},
		SITE_ID,
	);
}

/**
 * Mirrors what `applySnapshotRows` (@bound/sync) leaves behind for a peer row
 * image: the row itself with no local change_log entry, plus a
 * `snapshot_applied_rows` provenance marker for its `modified_at`.
 */
function seedSnapshotAppliedMemory(db: Database, id: string, modifiedAt: string): void {
	db.prepare(
		`INSERT INTO semantic_memory (id, key, value, tier, source, modified_at, last_accessed_at, created_at, deleted)
		VALUES (?, ?, 'v', 'default', 'peer', ?, ?, ?, 0)`,
	).run(id, `${id}-key`, modifiedAt, modifiedAt, modifiedAt);
	db.prepare(
		"INSERT INTO snapshot_applied_rows (table_name, row_id, modified_at) VALUES ('semantic_memory', ?, ?)",
	).run(id, modifiedAt);
}

describe("runOutboxAuditValidation (integration)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	afterEach(() => db.close());

	it("returns zero violations on empty corpus", () => {
		// Empty change_log → no evidence horizon → audit cleanly skips.
		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violationsFound).toBe(0);
		expect(report.evidenceHorizon).toBeNull();
		expect(report.tablesScanned).toBe(0);
	});

	it("finds no violations for rows inserted via the outbox helpers", () => {
		// Use the real outbox helper — produces a change_log entry.
		insertRow(
			db,
			"semantic_memory",
			{
				id: "good-row-id",
				key: "good-key",
				value: "v",
				tier: "default",
				source: "test",
				modified_at: STABLE_PAST,
				last_accessed_at: STABLE_PAST,
				created_at: STABLE_PAST,
				deleted: 0,
			},
			SITE_ID,
		);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violationsFound).toBe(0);
		expect(report.rowsExamined).toBeGreaterThan(0);
	});

	it("flags a row inserted via raw SQL (bypassing the outbox)", () => {
		// Anchor the evidence horizon BEFORE the bypass row's
		// modified_at so the audit will examine it.
		seedHorizonAnchor(db);

		// Direct INSERT with no corresponding change_log entry —
		// the exact bug class the audit exists to detect.
		db.prepare(
			`INSERT INTO semantic_memory (id, key, value, tier, source, modified_at, last_accessed_at, created_at, deleted)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			"bypass-row-id",
			"bypass-key",
			"v",
			"default",
			"test",
			STABLE_PAST,
			STABLE_PAST,
			STABLE_PAST,
			0,
		);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violationsFound).toBeGreaterThan(0);
		expect(report.evidenceHorizon).not.toBeNull();

		// Findings ride on the report and are NOT persisted to semantic_memory.
		expect(report.violations).toContainEqual({
			table: "semantic_memory",
			row_id: "bypass-row-id",
			modified_at: STABLE_PAST,
		});
		expect(report.violationsFound).toBe(report.violations.length);
		const persisted = db
			.prepare(
				"SELECT COUNT(*) AS n FROM semantic_memory WHERE key LIKE '\\_validation:outbox-audit:%' ESCAPE '\\'",
			)
			.get() as { n: number };
		expect(persisted.n).toBe(0);
	});

	it("exempts rows whose current image was written by the snapshot apply path", () => {
		seedHorizonAnchor(db);
		seedSnapshotAppliedMemory(db, "snapshot-row-id", STABLE_PAST);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violations.map((v) => v.row_id)).not.toContain("snapshot-row-id");
	});

	it("still flags a raw write that moves modified_at after a snapshot apply", () => {
		seedHorizonAnchor(db);
		const SNAPSHOT_AT = new Date(FIXED_NOW - 80 * 60 * 1000).toISOString();
		seedSnapshotAppliedMemory(db, "snapshot-then-raw", SNAPSHOT_AT);
		db.prepare("UPDATE semantic_memory SET value = ?, modified_at = ? WHERE id = ?").run(
			"bypassed",
			STABLE_PAST,
			"snapshot-then-raw",
		);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violations).toContainEqual({
			table: "semantic_memory",
			row_id: "snapshot-then-raw",
			modified_at: STABLE_PAST,
		});
	});

	it("does NOT flag rows within the 30-minute stability window", () => {
		seedHorizonAnchor(db);

		// Recently-inserted row with no change_log entry. In a real
		// snapshot-seeding scenario, the change_log replay would arrive
		// shortly after; the stability gate prevents false positives
		// during that window.
		const recent = new Date(FIXED_NOW - 5 * 60 * 1000).toISOString();
		db.prepare(
			`INSERT INTO semantic_memory (id, key, value, tier, source, modified_at, last_accessed_at, created_at, deleted)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run("recent-row", "k", "v", "default", "test", recent, recent, recent, 0);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violationsFound).toBe(0);
	});

	it("does NOT flag rows older than the evidence horizon (pruned change_log)", () => {
		// Simulates a node with active changelog pruning: a row was
		// originally written via the outbox, but its change_log entry
		// has since been deleted. The row's modified_at is older than
		// every surviving change_log.timestamp. The audit must NOT
		// claim this is a bypass — provenance is ambiguous (legitimate
		// outbox write with pruned entry vs. true bypass), so the row
		// falls outside the audit's claim space.
		const ANCIENT = new Date(FIXED_NOW - 24 * 60 * 60 * 1000).toISOString();
		db.prepare(
			`INSERT INTO semantic_memory (id, key, value, tier, source, modified_at, last_accessed_at, created_at, deleted)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run("ancient-row", "k", "v", "default", "test", ANCIENT, ANCIENT, ANCIENT, 0);

		// Anchor the horizon AFTER the ancient row — the only
		// surviving change_log entry is from a much later write.
		seedHorizonAnchor(db);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violationsFound).toBe(0);
		// Sanity: horizon exists and is after the ancient row's modified_at.
		const horizon = report.evidenceHorizon;
		expect(horizon).not.toBeNull();
		expect(horizon !== null && horizon > ANCIENT).toBe(true);
	});

	it("caps qualifying rows, not visited rows or snapshot-exempt rows", () => {
		seedHorizonAnchor(db);
		db.run(
			`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
			INSERT INTO semantic_memory (id, key, value, created_at, modified_at)
			SELECT 'candidate-' || i, 'candidate-' || i, 'v', ?, ? FROM n`,
			[STABLE_PAST, STABLE_PAST],
		);
		db.run(`INSERT INTO snapshot_applied_rows (table_name, row_id, modified_at)
			SELECT 'semantic_memory', id, modified_at FROM semantic_memory WHERE id LIKE 'candidate-%' AND rowid < 201`);
		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.rowsExamined).toBe(1000);
		expect(report.violationsFound).toBe(999);
	});

	it("does not page through old rows when a modified_at index is available", () => {
		seedHorizonAnchor(db);
		const old = new Date(FIXED_NOW - 24 * 60 * 60 * 1000).toISOString();
		const batches = () => {
			let count = 0;
			const steps = outboxAuditSteps(db, SITE_ID, FIXED_NOW, (step) => {
				if (step === "outbox-audit-batch:semantic_memory") count++;
			});
			let result = steps.next();
			while (!result.done) result = steps.next();
			return { count, examined: result.value.rowsExamined };
		};
		const baseline = batches();
		db.run(
			`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 768)
			INSERT INTO semantic_memory (id, key, value, created_at, modified_at)
			SELECT 'old-' || i, 'old-' || i, 'v', ?, ? FROM n`,
			[old, old],
		);
		db.run("DELETE FROM semantic_memory WHERE key = '_validation:outbox-audit-last-run'");
		expect(batches()).toEqual(baseline);
		expect(baseline.examined).toBe(1);
	});

	for (const table of ["messages", "files"] as const) {
		it(`bounds ${table} pages over old history and resumes the saved position`, () => {
			seedHorizonAnchor(db);
			const old = new Date(FIXED_NOW - 24 * 60 * 60 * 1000).toISOString();
			const insert = (count: number, prefix: string, modified: string) => {
				// One digest bucket, deterministic order. Give both the old and the
				// changed rows old creation dates; include soft-deleted candidates.
				const sequence = `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ?)`;
				const id = `printf('%s-%08d-same', ?, i)`;
				if (table === "messages") {
					db.run(
						`${sequence} INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
						SELECT ${id}, 'test-thread', 'user', 'test', ?, ?, 'test-site', i % 2 FROM n`,
						[count, prefix, old, modified],
					);
				} else {
					db.run(
						`${sequence} INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted)
						SELECT ${id}, printf('/fixture/%s/%d', ?, i), hex(zeroblob(CASE WHEN i % 8 = 0 THEN 32768 ELSE 1 END)),
							CASE WHEN i % 8 = 0 THEN 65536 ELSE 2 END, ?, ?, 1 FROM n`,
						[count, prefix, prefix, old, modified],
					);
				}
			};
			const run = () => {
				let pages = 0;
				const steps = outboxAuditSteps(db, SITE_ID, FIXED_NOW, (step) => {
					if (step === `outbox-audit-batch:${table}`) pages++;
				});
				let step = steps.next();
				while (!step.done) step = steps.next();
				return { pages, findings: step.value.violations.filter((row) => row.table === table) };
			};

			insert(2, "z-changed", STABLE_PAST);
			expect(run().findings).toHaveLength(2);
			insert(100, "a-changed", STABLE_PAST);
			insert(4352, "b-old", old);
			const first = run();
			expect(first.pages).toBeLessThanOrEqual(16);
			// The old population exceeds even origin/main's 256-row page budget.
			// Descending makes the first slice start at z; later runs must resume
			// through the old rows to reach a rather than restarting at z.
			expect(first.findings).toHaveLength(2);
			// Remove the actual cursor row. Restart must use its ordering key, not
			// look the row up. A completed rotation can subsequently wrap to z.
			db.run(
				table === "messages"
					? "DELETE FROM messages WHERE id = ?"
					: "DELETE FROM files WHERE id = ?",
				["b-old-00003843-same"],
			);
			for (let pass = 0; pass < 7; pass++) {
				const next = run();
				expect(next.pages).toBeLessThanOrEqual(16);
				expect(next.findings).toHaveLength(0);
			}
			const resumed = run();
			expect(resumed.pages).toBeLessThanOrEqual(16);
			expect(resumed.findings).toHaveLength(100);
			expect(resumed.findings.every(({ row_id }) => row_id.startsWith("a-changed-"))).toBe(true);
		});
	}

	it("resumes rotation to find an old live file outside the recent seek window", () => {
		applyMetricsSchema(db);
		seedHorizonAnchor(db);
		expect(runOutboxAuditValidation(db, SITE_ID, FIXED_NOW).violations).toEqual([]);

		// All live files are older than the completed seek's cutoff. Only the
		// backdated candidate is inside the evidence window, behind a full slice.
		const old = new Date(FIXED_NOW - 24 * 60 * 60 * 1000).toISOString();
		db.run(
			`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 512),
			fixture(id, modified) AS (
				SELECT printf('z-history-%08d-same', i), ? FROM n
				UNION ALL VALUES ('a-backdated-same', ?)
			)
			INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted)
			SELECT id, id, 'v', 1, ?, modified, 0 FROM fixture`,
			[old, STABLE_PAST, old],
		);

		const hour = 60 * 60 * 1000;
		expect(runOutboxAuditValidation(db, SITE_ID, FIXED_NOW + hour).violations).toEqual([]);
		expect(runOutboxAuditValidation(db, SITE_ID, FIXED_NOW + 2 * hour).violations).toEqual([
			{ table: "files", row_id: "a-backdated-same", modified_at: STABLE_PAST },
		]);
	});

	for (const [table, index, timeColumn, columns, values] of [
		[
			"messages",
			"idx_messages_created_host",
			"created_at",
			"thread_id, role, content, host_origin",
			"'thread', 'user', 'test', 'test-site'",
		],
		[
			"turns",
			"idx_turns_created_at",
			"created_at",
			"model_id, tokens_in, tokens_out",
			"'test-model', 1, 1",
		],
		["files", "idx_files_modified", "modified_at", "path, size_bytes", "id, 1"],
	] as const) {
		it(`seeks stable ${table} outside rotation and bounds visits as old history grows`, () => {
			if (table === "turns") applyMetricsSchema(db);
			seedHorizonAnchor(db);
			const old = new Date(FIXED_NOW - 24 * 60 * 60 * 1000).toISOString();
			const missed = "a-missed-same";
			const duplicate = "zz-overlap-same";
			const snapshot = "a-snapshot-same";
			const tooNew = new Date(FIXED_NOW - 5 * 60 * 1000).toISOString();
			// The recent range overflows the seek budget. The newest stable rows
			// include a finding, an overlap with rotation, and a snapshot exemption.
			// For created_at seeks, old modified_at rows still consume the limit.
			db.run(
				`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 64),
				fixture(id, created, modified) AS (
					SELECT printf('a-residual-%08d-same', i), ?, ? FROM n
					UNION ALL VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?), ('a-unstable-same', ?, ?)
				)
				INSERT INTO ${table} (id, created_at, modified_at, ${columns})
				SELECT id, created, modified, ${values} FROM fixture`,
				[
					HORIZON_ANCHOR_PAST,
					timeColumn === "modified_at" ? HORIZON_ANCHOR_PAST : old,
					missed,
					STABLE_PAST,
					STABLE_PAST,
					duplicate,
					STABLE_PAST,
					STABLE_PAST,
					snapshot,
					STABLE_PAST,
					STABLE_PAST,
					tooNew,
					tooNew,
				],
			);
			db.run(
				`INSERT INTO snapshot_applied_rows (table_name, row_id, modified_at)
				SELECT ?, id, modified_at FROM ${table} WHERE id = ? OR id LIKE 'a-residual-%'`,
				[table, snapshot],
			);

			const measure = (count: number, prefix: string) => {
				db.run(
					`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ?),
					fixture(id) AS (SELECT printf('%s-%08d-same', ?, i) FROM n)
					INSERT INTO ${table} (id, created_at, modified_at, ${columns})
					SELECT id, ?, ?, ${values} FROM fixture`,
					[count, prefix, old, old],
				);
				saveOutboxAuditCursors(db, {});
				db.run("DELETE FROM semantic_memory WHERE key = '_validation:outbox-audit-last-run'");
				return runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
			};
			const statements = spyOn(db, "query");
			try {
				const first = measure(2_048, "z-old");
				const grown = measure(20_000, "z-more-old");
				const findings = [missed, duplicate].sort();
				expect(first.violations.map(({ row_id }) => row_id).sort()).toEqual(findings);
				expect(grown.violations.map(({ row_id }) => row_id).sort()).toEqual(findings);
				expect(grown.rowsVisited).toBe(first.rowsVisited);
				// 512 rotation visits + 32 seek visits + the semantic-memory anchor.
				expect(first.rowsVisited).toBe(545);
				const seek = statements.mock.calls
					.map(([sql]) => sql)
					.find((sql) => sql.startsWith("WITH page AS MATERIALIZED") && sql.includes(index));
				if (!seek) throw new Error(`Missing audit seek for ${table}`);
				const plan = db
					.prepare<{ detail: string }, null[]>(`EXPLAIN QUERY PLAN ${seek}`)
					.all(...Array<null>(seek.match(/\?/g)?.length ?? 0).fill(null))
					.map(({ detail }) => detail);
				expect(plan).toContain(
					`SEARCH ${table} USING INDEX ${index} (${timeColumn}>? AND ${timeColumn}<?)`,
				);
				expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
			} finally {
				statements.mockRestore();
			}
		});
	}

	it.each(["delayed", "failed", "skipped seek", "missing marker", "malformed marker"] as const)(
		"seeks a row that became stable during a %s interval",
		(mode) => {
			applyMetricsSchema(db);
			seedHorizonAnchor(db);
			const minute = 60_000;
			const coveredAt = new Date(FIXED_NOW - 45 * minute).toISOString();
			const gapAt = new Date(FIXED_NOW - 15 * minute).toISOString();
			const old = new Date(FIXED_NOW - 24 * 60 * minute).toISOString();
			db.run(
				`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 2048)
				INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin)
				SELECT printf('z-history-%08d-same', i), 'thread', 'user', 'test', ?, ?, 'test-site' FROM n`,
				[old, old],
			);
			db.run(
				`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin)
				VALUES ('a-covered-same', 'thread', 'user', 'test', ?, ?, 'test-site'),
				       ('a-gap-same', 'thread', 'user', 'test', ?, ?, 'test-site')`,
				[coveredAt, coveredAt, gapAt, gapAt],
			);
			const first = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
			expect(first.violations.map(({ row_id }) => row_id)).toEqual(["a-covered-same"]);

			const nextHour = FIXED_NOW + 60 * minute;
			switch (mode) {
				case "failed": {
					const steps = outboxAuditSteps(db, SITE_ID, nextHour, (step) => {
						if (step === "outbox-audit-batch:messages") throw new Error("interrupted audit");
					});
					expect(() => drainValidation(steps)).toThrow("interrupted audit");
					expect(shouldRunOutboxAuditValidation(db, nextHour)).toBe(true);
					break;
				}
				case "skipped seek": {
					db.run("DROP INDEX idx_messages_created_host");
					const skipped = runOutboxAuditValidation(db, SITE_ID, nextHour);
					expect(skipped.violations).toEqual([]);
					db.run("CREATE INDEX idx_messages_created_host ON messages(created_at, host_origin)");
					break;
				}
				case "missing marker":
					db.run("DELETE FROM semantic_memory WHERE key = '_validation:outbox-audit-last-run'");
					break;
				case "malformed marker":
					db.run(
						"UPDATE semantic_memory SET value = 'invalid' WHERE key = '_validation:outbox-audit-last-run'",
					);
					break;
			}

			const elapsed = mode === "delayed" ? 90 : 120;
			const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW + elapsed * minute);
			const findings = report.violations.map(({ row_id }) => row_id);
			expect(findings).toContain("a-gap-same");
			if (mode === "delayed" || mode === "failed") expect(findings).not.toContain("a-covered-same");
		},
	);

	it("keeps rotating without the deferred messages index", () => {
		db.run("DROP INDEX idx_messages_created_host");
		seedHorizonAnchor(db);
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin)
			VALUES ('rotated-message', 'thread', 'user', 'test', ?, ?, 'test-site')`,
			[STABLE_PAST, STABLE_PAST],
		);
		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(report.violations).toEqual([
			{ table: "messages", row_id: "rotated-message", modified_at: STABLE_PAST },
		]);
		expect(report.rowsVisited).toBe(2); // The message and the semantic-memory anchor.
	});

	it("cadence gate fires once per hour", () => {
		expect(shouldRunOutboxAuditValidation(db, FIXED_NOW)).toBe(true);
		runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		expect(shouldRunOutboxAuditValidation(db, FIXED_NOW + 30 * 60 * 1000)).toBe(false);
		expect(shouldRunOutboxAuditValidation(db, FIXED_NOW + 61 * 60 * 1000)).toBe(true);
	});

	it("scans every synced table that exists in the schema", () => {
		seedHorizonAnchor(db);

		const report = runOutboxAuditValidation(db, SITE_ID, FIXED_NOW);
		// applySchema creates the bulk of the synced tables; expect
		// most of them to appear in the scan count.
		expect(report.tablesScanned).toBeGreaterThanOrEqual(10);
	});
});
