// #1096: a host that seeds a fixed-id row before it first syncs must not replace
// the cluster's older copy of that row, even after it ran the task on its own.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, softDelete, updateRow } from "@bound/core";
import type { ChangeLogEntry, SyncedTableName } from "@bound/shared";
import { mergeRecoveryPage } from "../recovery-merge.js";
import { type RecoveryPage, readRecoveryState } from "../recovery-state.js";
import {
	applySnapshotRowsWithCounts,
	clearColumnCache,
	compareCreation,
	replayEvents,
} from "../reducers.js";

const OLD = "2026-06-01T00:00:00.000Z";
const RECENT = "2026-12-31T21:20:00.000Z";
const TASK = "heartbeat-id";
const USER = "user-id";

const dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
	clearColumnCache();
});

function host(siteId: string): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	dbs.push(db);
	return db;
}

function heartbeat(at: string, runCount: number, thread: string) {
	return {
		id: TASK,
		type: "heartbeat",
		status: "pending",
		trigger_spec: JSON.stringify({ type: "heartbeat", interval_ms: 1_800_000 }),
		payload: null,
		created_at: at,
		created_by: "system",
		thread_id: thread,
		origin_thread_id: null,
		owner_user_id: "system",
		claimed_by: null,
		claimed_at: null,
		lease_id: null,
		next_run_at: at,
		last_run_at: null,
		run_count: runCount,
		max_runs: null,
		requires: null,
		model_hint: null,
		no_history: 1,
		inject_mode: "status",
		depends_on: null,
		require_success: 0,
		alert_threshold: 5,
		consecutive_failures: 0,
		event_depth: 0,
		no_quiescence: 0,
		allow_fallback: 0,
		system_prompt_addition: null,
		heartbeat_at: null,
		result: null,
		error: null,
		modified_at: at,
		deleted: 0,
	};
}

function seed(
	db: Database,
	site: string,
	at: string,
	runs: number,
	thread: string,
	platforms: string | null,
) {
	insertRow(db, "tasks", heartbeat(at, runs, thread) as never, site);
	insertRow(
		db,
		"users",
		{
			id: USER,
			display_name: "Kara",
			platform_ids: platforms,
			first_seen_at: at,
			modified_at: at,
			deleted: 0,
		},
		site,
	);
}

function log(db: Database): ChangeLogEntry[] {
	return db.query("SELECT * FROM change_log ORDER BY hlc").all() as ChangeLogEntry[];
}

/** Push every entry `from` has that `to` has not seen, as changelog replay does. */
function push(from: Database, to: Database, peer: string, seen: Set<string>): number {
	const fresh = log(from).filter((e) => !seen.has(e.hlc) && e.site_id !== peer);
	for (const e of fresh) seen.add(e.hlc);
	if (fresh.length > 0) replayEvents(to, fresh);
	return fresh.length;
}

function row(db: Database, table: string, id: string) {
	return db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown>;
}

async function page(db: Database, table: SyncedTableName): Promise<RecoveryPage> {
	for await (const p of readRecoveryState(db)) if (p.table === table) return p;
	throw new Error(`Missing page for ${table}`);
}

/** The cluster's heartbeat and user, run 41 times, then a new host's own later seed. */
function clusterAndJoiner() {
	const hub = host("hub");
	const spoke = host("spoke");
	seed(hub, "hub", OLD, 40, "cluster-thread", '{"discord":"1"}');
	updateRow(hub, "tasks", TASK, { run_count: 41 }, "hub", {
		modifiedAt: "2026-12-31T21:00:00.000Z",
	});
	seed(spoke, "spoke", RECENT, 1, "spoke-thread", null);
	return { hub, spoke };
}

function ownEntries(db: Database, table: string, site: string) {
	return log(db).filter((e) => e.table_name === table && e.site_id === site);
}

describe("a new host joining an older cluster (#1096)", () => {
	it("keeps the cluster's heartbeat and user after the new host seeded and ran on its own", () => {
		const hub = host("hub");
		const spoke = host("spoke");
		seed(hub, "hub", OLD, 40, "cluster-thread", '{"discord":"1"}');
		updateRow(hub, "tasks", TASK, { run_count: 41 }, "hub", {
			modifiedAt: "2026-12-31T21:00:00.000Z",
		});

		// The new host seeds, then runs its heartbeat before it first syncs.
		seed(spoke, "spoke", RECENT, 0, "spoke-thread", null);
		updateRow(spoke, "tasks", TASK, { run_count: 1, error: "Hub-only mode" }, "spoke", {
			modifiedAt: "2026-12-31T21:33:19.000Z",
		});

		const seenByHub = new Set<string>();
		const seenBySpoke = new Set<string>();
		for (let i = 0; i < 5; i++) {
			const moved = push(spoke, hub, "hub", seenByHub) + push(hub, spoke, "spoke", seenBySpoke);
			if (moved === 0) break;
		}

		for (const db of [hub, spoke]) {
			const task = row(db, "tasks", TASK);
			expect(task.created_at).toBe(OLD);
			expect(task.run_count).toBe(41);
			expect(task.thread_id).toBe("cluster-thread");
			const user = row(db, "users", USER);
			expect(user.first_seen_at).toBe(OLD);
			expect(user.platform_ids).toBe('{"discord":"1"}');
		}
	});

	it("takes an earlier creation from a snapshot and sends back its own earlier one", () => {
		const spoke = host("spoke");
		seed(spoke, "spoke", RECENT, 1, "spoke-thread", null);
		const before = log(spoke).length;

		const cluster = heartbeat(OLD, 40, "cluster-thread");
		expect(applySnapshotRowsWithCounts(spoke, "tasks", [cluster]).applied).toBe(1);
		expect(row(spoke, "tasks", TASK).run_count).toBe(40);

		const later = heartbeat("2027-01-01T00:00:00.000Z", 0, "other");
		later.modified_at = "2027-01-01T00:00:00.000Z";
		expect(applySnapshotRowsWithCounts(spoke, "tasks", [later]).applied).toBe(0);
		expect(row(spoke, "tasks", TASK).created_at).toBe(OLD);
		const sent = log(spoke).slice(before);
		expect(sent.at(-1)?.site_id).toBe("spoke");
		expect(JSON.parse(sent.at(-1)?.row_data ?? "{}").created_at).toBe(OLD);
	});

	it("still merges copies of one creation by modified_at", () => {
		const a = host("a");
		const b = host("b");
		seed(a, "a", OLD, 1, "t", null);
		const seen = new Set<string>();
		push(a, b, "b", seen);
		updateRow(a, "tasks", TASK, { run_count: 2 }, "a", { modifiedAt: RECENT });
		push(a, b, "b", seen);
		expect(row(b, "tasks", TASK).run_count).toBe(2);
	});

	it("keeps an earlier creation that the cluster soft-deleted", () => {
		const hub = host("hub");
		const spoke = host("spoke");
		seed(hub, "hub", OLD, 40, "cluster-thread", null);
		softDelete(hub, "tasks", TASK, "hub", { modifiedAt: "2026-12-31T21:00:00.000Z" });
		seed(spoke, "spoke", RECENT, 1, "spoke-thread", null);

		const seenByHub = new Set<string>();
		const seenBySpoke = new Set<string>();
		for (let i = 0; i < 5; i++) {
			const moved = push(spoke, hub, "hub", seenByHub) + push(hub, spoke, "spoke", seenBySpoke);
			if (moved === 0) break;
		}
		for (const db of [hub, spoke]) {
			const task = row(db, "tasks", TASK);
			expect(task.created_at).toBe(OLD);
			expect(task.deleted).toBe(1);
		}
	});

	it("never lets an empty creation stamp outrank a real one", () => {
		for (const [stored, incoming] of [
			["", OLD],
			[OLD, ""],
			[null, OLD],
			[OLD, undefined],
		]) {
			expect(compareCreation("tasks", { created_at: stored }, { created_at: incoming })).toBe(0);
		}
		expect(compareCreation("tasks", { created_at: RECENT }, { created_at: OLD })).toBe(-1);
		expect(compareCreation("users", { first_seen_at: OLD }, { first_seen_at: RECENT })).toBe(1);
		expect(compareCreation("threads", { created_at: RECENT }, { created_at: OLD })).toBe(0);
	});
});

describe("recovery-page merge of a seeded row (#1096)", () => {
	it("hub rejects a spoke's later-seeded row and logs its own once", async () => {
		const { hub, spoke } = clusterAndJoiner();
		updateRow(spoke, "tasks", TASK, { run_count: 2 }, "spoke", {
			modifiedAt: "2026-12-31T21:33:19.000Z",
		});
		const before = ownEntries(hub, "tasks", "hub").length;
		const tasks = await page(spoke, "tasks");
		mergeRecoveryPage(hub, tasks, { role: "spoke", siteId: "spoke" });
		mergeRecoveryPage(hub, await page(spoke, "users"), { role: "spoke", siteId: "spoke" });

		const task = row(hub, "tasks", TASK);
		expect(task.created_at).toBe(OLD);
		expect(task.run_count).toBe(41);
		expect(row(hub, "users", USER).platform_ids).toBe('{"discord":"1"}');
		expect(log(hub).filter((e) => e.site_id === "spoke")).toEqual([]);
		const sent = ownEntries(hub, "tasks", "hub").slice(before);
		expect(sent).toHaveLength(1);
		expect(JSON.parse(sent[0]?.row_data ?? "{}")).toMatchObject({ created_at: OLD, run_count: 41 });
		expect(ownEntries(hub, "users", "hub").at(-1)?.row_data).toContain(OLD);

		// A repeated page logs it again only once more, not once per row copy.
		mergeRecoveryPage(
			hub,
			{ ...tasks, rows: [...tasks.rows, ...tasks.rows] },
			{
				role: "spoke",
				siteId: "spoke",
			},
		);
		expect(ownEntries(hub, "tasks", "hub").slice(before)).toHaveLength(2);
	});

	it("spoke adopts the hub's earlier creation despite its older modified_at", async () => {
		const { hub, spoke } = clusterAndJoiner();
		updateRow(spoke, "tasks", TASK, { run_count: 2 }, "spoke", {
			modifiedAt: "2026-12-31T21:33:19.000Z",
		});
		mergeRecoveryPage(spoke, await page(hub, "tasks"), { role: "hub", siteId: "hub" });
		mergeRecoveryPage(spoke, await page(hub, "users"), { role: "hub", siteId: "hub" });

		const task = row(spoke, "tasks", TASK);
		expect(task.created_at).toBe(OLD);
		expect(task.run_count).toBe(41);
		expect(task.thread_id).toBe("cluster-thread");
		const user = row(spoke, "users", USER);
		expect(user.first_seen_at).toBe(OLD);
		expect(user.platform_ids).toBe('{"discord":"1"}');
	});

	it("an earlier local creation also wins over a hub page and is logged for the hub", async () => {
		const { hub, spoke } = clusterAndJoiner();
		const before = ownEntries(hub, "tasks", "hub").length;
		// The receiver applies this page as a spoke applying hub state.
		mergeRecoveryPage(hub, await page(spoke, "tasks"), { role: "hub", siteId: "spoke" });
		expect(row(hub, "tasks", TASK).created_at).toBe(OLD);
		expect(ownEntries(hub, "tasks", "hub").slice(before)).toHaveLength(1);
	});
});
