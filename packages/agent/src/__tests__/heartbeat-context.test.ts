/**
 * Heartbeat context builder tests.
 *
 * Verifies that buildHeartbeatContext queries all data sources correctly
 * and formats them into a usable prompt for the heartbeat task.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyMetricsSchema,
	applySchema,
	buildDeferredIndexesOffThread,
	createDatabase,
	DEFERRED_INDEXES,
	insertRow,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { buildHeartbeatContext, runHeartbeatValidations } from "../heartbeat-context";

describe("buildHeartbeatContext", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `heartbeat-ctx-${randomBytes(4).toString("hex")}-`));
		const dbPath = join(tmpDir, "test.db");
		db = createDatabase(dbPath);
		applySchema(db);
		applyMetricsSchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		// Clean up synced tables
		db.run("DELETE FROM semantic_memory");
		db.run("DELETE FROM advisories");
		db.run("DELETE FROM tasks");
		db.run("DELETE FROM threads");
		db.run("DELETE FROM messages");
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	// AC2.1: Standing instructions loaded from _heartbeat_instructions memory key
	it("loads standing instructions from semantic_memory key", async () => {
		const customInstructions = "Check disk space and report.";
		insertRow(
			db,
			"semantic_memory",
			{
				id: randomUUID(),
				key: "_heartbeat_instructions",
				value: customInstructions,
				source: "test",
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				deleted: 0,
			},
			siteId,
		);

		const context = await buildHeartbeatContext(db, null);
		expect(context).toContain("## Standing Instructions");
		expect(context).toContain(customInstructions);
	});

	// AC2.2: Default prompt used when _heartbeat_instructions key is missing
	it("uses default instructions when key is missing", async () => {
		const context = await buildHeartbeatContext(db, null);
		expect(context).toContain("## Standing Instructions");
		expect(context).toContain("Review system state");
	});

	// AC2.3: Pending advisory titles listed in context
	it("lists pending advisories in context", async () => {
		insertRow(
			db,
			"advisories",
			{
				id: randomUUID(),
				type: "general",
				status: "proposed",
				title: "High CPU Usage",
				detail: "CPU is at 90%",
				action: null,
				impact: null,
				evidence: null,
				proposed_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				created_by: siteId,
				defer_until: null,
				resolved_at: null,
				deleted: 0,
			},
			siteId,
		);

		insertRow(
			db,
			"advisories",
			{
				id: randomUUID(),
				type: "general",
				status: "proposed",
				title: "Low Disk Space",
				detail: "Disk is 95% full",
				action: null,
				impact: null,
				evidence: null,
				proposed_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				created_by: siteId,
				defer_until: null,
				resolved_at: null,
				deleted: 0,
			},
			siteId,
		);

		const context = await buildHeartbeatContext(db, null);
		expect(context).toContain("Pending (2):");
		expect(context).toContain("High CPU Usage");
		expect(context).toContain("Low Disk Space");
	});

	// AC2.4: Advisory status changes since last run shown (approved/dismissed/applied)
	it("shows advisory status changes since last run", async () => {
		const lastRunAt = new Date(Date.now() - 3600_000).toISOString(); // 1 hour ago
		const now = new Date().toISOString();

		insertRow(
			db,
			"advisories",
			{
				id: randomUUID(),
				type: "general",
				status: "approved",
				title: "Issue Fixed",
				detail: "The issue has been resolved",
				action: null,
				impact: null,
				evidence: null,
				proposed_at: lastRunAt,
				modified_at: now,
				created_by: siteId,
				defer_until: null,
				resolved_at: now,
				deleted: 0,
			},
			siteId,
		);

		const context = await buildHeartbeatContext(db, lastRunAt);
		expect(context).toContain("Since last check:");
		expect(context).toContain("Issue Fixed");
		expect(context).toContain("approved");
	});

	// AC2.5: Recent task completions with status and error snippets included
	it("includes recent task completions with status and error snippets", async () => {
		const lastRunAt = new Date(Date.now() - 3600_000).toISOString();
		const completedAt = new Date().toISOString();

		insertRow(
			db,
			"tasks",
			{
				id: randomUUID(),
				type: "deferred",
				status: "completed",
				trigger_spec: JSON.stringify({ type: "once", at: completedAt }),
				payload: null,
				thread_id: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: null,
				last_run_at: completedAt,
				run_count: 1,
				max_runs: 1,
				requires: null,
				model_hint: null,
				no_history: 0,
				inject_mode: null,
				depends_on: null,
				require_success: 0,
				alert_threshold: null,
				consecutive_failures: 0,
				event_depth: 0,
				no_quiescence: 0,
				heartbeat_at: null,
				result: null,
				error: null,
				created_at: completedAt,
				created_by: siteId,
				modified_at: completedAt,
				deleted: 0,
			},
			siteId,
		);

		insertRow(
			db,
			"tasks",
			{
				id: randomUUID(),
				type: "deferred",
				status: "failed",
				trigger_spec: JSON.stringify({ type: "daily", at: "10:00" }),
				payload: null,
				thread_id: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: null,
				last_run_at: completedAt,
				run_count: 3,
				max_runs: 3,
				requires: null,
				model_hint: null,
				no_history: 0,
				inject_mode: null,
				depends_on: null,
				require_success: 0,
				alert_threshold: null,
				consecutive_failures: 3,
				event_depth: 0,
				no_quiescence: 0,
				heartbeat_at: null,
				result: null,
				error: "Connection timeout after 30 seconds",
				created_at: completedAt,
				created_by: siteId,
				modified_at: completedAt,
				deleted: 0,
			},
			siteId,
		);

		const context = await buildHeartbeatContext(db, lastRunAt);
		expect(context).toContain("## Recent Tasks");
		expect(context).toContain("[completed]");
		expect(context).toContain("[failed]");
		expect(context).toContain("Connection timeout after 30 seconds");
	});

	// AC2.6: Per-thread activity counts since last run included
	it("includes per-thread activity counts since last run", async () => {
		const lastRunAt = new Date(Date.now() - 3600_000).toISOString();
		const now = new Date().toISOString();

		const threadId = randomUUID();
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: randomUUID(),
				interface: "web",
				host_origin: "local",
				color: 0,
				title: "Debug Session",
				summary: null,
				summary_through: null,
				summary_model_id: null,
				extracted_through: null,
				created_at: lastRunAt,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			siteId,
		);

		// Insert 3 messages after lastRunAt
		for (let i = 0; i < 3; i++) {
			insertRow(
				db,
				"messages",
				{
					id: randomUUID(),
					thread_id: threadId,
					role: i === 0 ? "user" : "assistant",
					content: `Message ${i}`,
					model_id: null,
					tool_name: null,
					created_at: new Date(Date.now() - 1000 * (3 - i)).toISOString(),
					modified_at: new Date(Date.now() - 1000 * (3 - i)).toISOString(),
					host_origin: "local",
					deleted: 0,
				},
				siteId,
			);
		}

		const context = await buildHeartbeatContext(db, lastRunAt);
		expect(context).toContain("## Thread Activity");
		expect(context).toContain("Debug Session");
		expect(context).toContain("3 new message(s)");
	});

	// AC2.7: Edge case - gracefully handle zero advisories/tasks/threads
	it("gracefully handles empty database state", async () => {
		const context = await buildHeartbeatContext(db, new Date().toISOString());
		expect(context).toContain("Pending (0): None");
		expect(context).toContain("No recent task completions.");
		expect(context).toContain("No thread activity since last check.");
	});

	// Additional: Soft-deleted advisory not included in pending count
	it("excludes soft-deleted advisories from pending count", async () => {
		insertRow(
			db,
			"advisories",
			{
				id: randomUUID(),
				type: "general",
				status: "proposed",
				title: "Active Advisory",
				detail: "This is active",
				action: null,
				impact: null,
				evidence: null,
				proposed_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				created_by: siteId,
				defer_until: null,
				resolved_at: null,
				deleted: 0,
			},
			siteId,
		);

		insertRow(
			db,
			"advisories",
			{
				id: randomUUID(),
				type: "general",
				status: "proposed",
				title: "Deleted Advisory",
				detail: "This is deleted",
				action: null,
				impact: null,
				evidence: null,
				proposed_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				created_by: siteId,
				defer_until: null,
				resolved_at: null,
				deleted: 1,
			},
			siteId,
		);

		const context = await buildHeartbeatContext(db, null);
		expect(context).toContain("Pending (1):");
		expect(context).toContain("Active Advisory");
		expect(context).not.toContain("Deleted Advisory");
	});

	// Additional: Error snippet truncation
	it("truncates long error messages to 150 characters", async () => {
		const lastRunAt = new Date(Date.now() - 3600_000).toISOString();
		const now = new Date().toISOString();
		const longError = "A".repeat(200); // 200 chars

		insertRow(
			db,
			"tasks",
			{
				id: randomUUID(),
				type: "deferred",
				status: "failed",
				trigger_spec: JSON.stringify({ type: "manual" }),
				payload: null,
				thread_id: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: null,
				last_run_at: now,
				run_count: 1,
				max_runs: 1,
				requires: null,
				model_hint: null,
				no_history: 0,
				inject_mode: null,
				depends_on: null,
				require_success: 0,
				alert_threshold: null,
				consecutive_failures: 1,
				event_depth: 0,
				no_quiescence: 0,
				heartbeat_at: null,
				result: null,
				error: longError,
				created_at: now,
				created_by: siteId,
				modified_at: now,
				deleted: 0,
			},
			siteId,
		);

		const context = await buildHeartbeatContext(db, lastRunAt);
		const errorInContext = context.match(/Error: (.+?)(?:\n|-|$)/)?.[1] ?? "";
		expect(errorInContext.length).toBeLessThanOrEqual(150);
	});

	// Additional: Thread activity cap at 10
	it("caps thread activity display at 10 threads", async () => {
		const lastRunAt = new Date(Date.now() - 3600_000).toISOString();

		// Insert 15 threads with recent messages
		for (let i = 0; i < 15; i++) {
			const threadId = randomUUID();
			const msgTime = new Date(Date.now() - 1000 * (15 - i)).toISOString();
			insertRow(
				db,
				"threads",
				{
					id: threadId,
					user_id: randomUUID(),
					interface: "web",
					host_origin: "local",
					color: 0,
					title: `Thread ${i}`,
					summary: null,
					summary_through: null,
					summary_model_id: null,
					extracted_through: null,
					created_at: lastRunAt,
					last_message_at: msgTime,
					modified_at: msgTime,
					deleted: 0,
				},
				siteId,
			);

			insertRow(
				db,
				"messages",
				{
					id: randomUUID(),
					thread_id: threadId,
					role: "user",
					content: "Message",
					model_id: null,
					tool_name: null,
					created_at: msgTime,
					modified_at: msgTime,
					host_origin: "local",
					deleted: 0,
				},
				siteId,
			);
		}

		const context = await buildHeartbeatContext(db, lastRunAt);
		const threadMatches = context.match(/- Thread \d+:/g);
		expect(threadMatches?.length ?? 0).toBeLessThanOrEqual(10);
	});

	// Additional: First run (null lastRunAt) shows appropriate messages
	it("shows first run messages when lastRunAt is null", async () => {
		const context = await buildHeartbeatContext(db, null);
		expect(context).toContain("First heartbeat run - no previous check to compare against.");
	});

	it("does not stamp cadence when the firing stops during validation", async () => {
		let checks = 0;
		await runHeartbeatValidations(db, { siteId }, () => ++checks === 1);
		expect(checks).toBeGreaterThan(1);
		const count = db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM semantic_memory WHERE key IN ('_validation:outbox-audit-last-run', '_validation:stable-prefix-drift-last-run')",
			)
			.get()?.n;
		expect(count).toBe(0);
	});

	for (const index of DEFERRED_INDEXES.filter(({ table }) => table === "change_log")) {
		it(`defers both change_log validations while ${index.name} is missing, including after a build failure`, async () => {
			const path = join(tmpDir, `${index.name}.db`);
			using validationDb = createDatabase(path);
			applySchema(validationDb);
			applyMetricsSchema(validationDb);
			validationDb.run(`DROP INDEX ${index.name}`);
			const logs: unknown[][] = [];
			const logger = {
				info: (...args: unknown[]) => logs.push(args),
				warn: (...args: unknown[]) => logs.push(args),
			} as unknown as Logger;
			using queries = spyOn(validationDb, "query");
			using prepares = spyOn(validationDb, "prepare");
			const statements = () => [...queries.mock.calls, ...prepares.mock.calls].map(([sql]) => sql);
			const auditQuery = /MIN\("?timestamp"?\).*FROM "?change_log"?/i;
			const driftQuery = /SELECT MAX\(rowid\) AS n FROM turns/i;
			const opts = { siteId, logger };
			const markers = () =>
				validationDb
					.query<{ key: string }, []>(
						`SELECT key FROM semantic_memory
					WHERE key IN ('_validation:outbox-audit-last-run', '_validation:stable-prefix-drift-last-run')
					ORDER BY key`,
					)
					.all()
					.map(({ key }) => key);

			await runHeartbeatValidations(validationDb, opts, () => true);
			const failed = buildDeferredIndexesOffThread(path, {
				indexes: [{ name: index.name, sql: "CREATE INDEX broken_index ON missing_table (id)" }],
			});
			// The timed read fails, so the worker skips the index and leaves it missing.
			expect((await failed.done).skipped.map(({ name }) => name)).toEqual([index.name]);
			const context = buildHeartbeatContext(validationDb, null, opts);
			await runHeartbeatValidations(validationDb, opts, () => true);
			expect(context).toContain("## Anomaly Detection");
			expect(statements().some((sql) => auditQuery.test(sql) || driftQuery.test(sql))).toBe(false);
			expect(markers()).toEqual([]);
			expect(logs.filter(([message]) => String(message).includes("validations skipped"))).toEqual([
				[
					"[heartbeat] change_log validations skipped: required indexes missing",
					{ indexes: [index.name] },
				],
				[
					"[heartbeat] change_log validations skipped: required indexes missing",
					{ indexes: [index.name] },
				],
			]);

			await buildDeferredIndexesOffThread(path, { indexes: [index] }).done;
			await runHeartbeatValidations(validationDb, opts, () => true);
			// A validation logs its error and goes on, so show it here instead of a missing marker.
			expect(logs.filter(([message]) => String(message).includes("error"))).toEqual([]);
			expect(statements().some((sql) => auditQuery.test(sql))).toBe(true);
			expect(statements().some((sql) => driftQuery.test(sql))).toBe(true);
			expect(markers()).toEqual([
				"_validation:outbox-audit-last-run",
				"_validation:stable-prefix-drift-last-run",
			]);
		});
	}
});
