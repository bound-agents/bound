/**
 * The cluster-wide switch to keyed `tasks` merging (#1112): legacy modified_at
 * merging in a mixed cluster, keyed merging across changelog, snapshot/row-pull
 * and recovery apply once every live host writes the keys, and refusal of a
 * peer that does not write them once the switch is on.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	computeRowStateHash,
	createDatabase,
	isKeyedTaskMergeOn,
	KEYED_TASK_MERGE_KEY,
	switchOnKeyedTaskMerge,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { mergeRecoveryPage } from "../recovery-merge.js";
import { readRecoveryState } from "../recovery-state.js";
import { applyLWWReducer, applySnapshotRows, clearColumnCache } from "../reducers.js";
import { WsTransport } from "../ws-transport.js";

const T0 = "2026-12-30T20:00:00.000Z";
const T1 = "2026-12-30T20:01:00.000Z";
const T15 = "2026-12-30T20:01:30.000Z";
const T2 = "2026-12-30T20:02:00.000Z";
const ID = "task-1";

const opened: Database[] = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.close();
	clearColumnCache();
});

function makeDb(site: string): Database {
	const db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [site]);
	opened.push(db);
	return db;
}

function host(db: Database, site: string, capable: 0 | 1, version = "0.0.395"): void {
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, task_row_keys_capable)
		 VALUES (?, ?, ?, ?, 0, ?)
		 ON CONFLICT(site_id) DO UPDATE SET task_row_keys_capable = excluded.task_row_keys_capable,
		   version = excluded.version`,
		[site, site, version, T0, capable],
	);
}

function keyedOn(db: Database): void {
	db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, 'on', ?, 0)", [
		KEYED_TASK_MERGE_KEY,
		T0,
	]);
}

type Row = Record<string, unknown>;

function task(overrides: Row = {}): Row {
	return {
		id: ID,
		type: "cron",
		status: "running",
		trigger_spec: '{"type":"cron","expression":"* * * * *"}',
		payload: "watch",
		created_at: T0,
		created_by: "system",
		thread_id: null,
		claimed_by: "site-a",
		claimed_at: T0,
		lease_id: "lease-a",
		next_run_at: T0,
		last_run_at: null,
		run_count: 0,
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
		no_quiescence: 1,
		allow_fallback: 0,
		owner_user_id: "system",
		heartbeat_at: T0,
		result: null,
		error: "",
		modified_at: T0,
		deleted: 0,
		origin_thread_id: null,
		system_prompt_addition: null,
		settings_modified_at: T0,
		run_epoch: 0,
		run_gen: 1,
		run_gen_key: "gen-a",
		run_modified_at: T0,
		external_wake: null,
		...overrides,
	};
}

/** A's copy while cut off: a settings edit at T2 on top of its own old run. */
const editOnA = task({
	alert_threshold: 7,
	settings_modified_at: T2,
	heartbeat_at: T1,
	run_modified_at: T1,
	modified_at: T2,
});
/** B's copy: it evicted A and claimed the task at T1.5. */
const claimOnB = task({
	claimed_by: "site-b",
	lease_id: "lease-b",
	claimed_at: T15,
	heartbeat_at: T15,
	consecutive_failures: 1,
	run_gen: 2,
	run_gen_key: "gen-b",
	run_modified_at: T15,
	modified_at: T15,
});

let hlcSeq = 0;
function event(row: Row, site: string): ChangeLogEntry {
	hlcSeq++;
	return {
		hlc: `${T2}_${String(hlcSeq).padStart(4, "0")}_${site}`,
		table_name: "tasks",
		row_id: ID,
		site_id: site,
		timestamp: T2,
		row_data: JSON.stringify(row),
	} as ChangeLogEntry;
}

function stored(db: Database): Row {
	return db.query("SELECT * FROM tasks WHERE id = ?").get(ID) as Row;
}

function seed(db: Database, row: Row): void {
	const columns = Object.keys(row);
	db.run(
		`INSERT INTO tasks (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		columns.map((c) => row[c] as string | number | null),
	);
}

async function tasksPage(db: Database) {
	for await (const page of readRecoveryState(db)) if (page.table === "tasks") return page;
	throw new Error("no tasks page");
}

/** A later modified_at, so a recovery copy of the host row wins the merge. */
function db_touch(db: Database, site: string): void {
	db.run("UPDATE hosts SET modified_at = ? WHERE site_id = ?", [T2, site]);
}

describe("keyed task merge switch (#1112)", () => {
	it("a mixed cluster stays on modified_at merging and clears keys a keyless winner lacks", () => {
		const db = makeDb("hub");
		host(db, "hub", 1);
		host(db, "old", 0);
		expect(switchOnKeyedTaskMerge(db, "hub")).toBe(false);
		expect(isKeyedTaskMergeOn(db)).toBe(false);

		seed(db, claimOnB);
		expect(applyLWWReducer(db, event(editOnA, "site-a")).applied).toBe(true);
		// Legacy: A's newer modified_at takes the whole row, B's lease is lost.
		expect(stored(db)).toMatchObject({ claimed_by: "site-a", alert_threshold: 7 });

		const keyless = Object.fromEntries(
			Object.entries(task({ modified_at: "2026-12-30T20:09:00.000Z" })).filter(
				([c]) =>
					![
						"settings_modified_at",
						"run_epoch",
						"run_gen",
						"run_gen_key",
						"run_modified_at",
					].includes(c),
			),
		);
		expect(applyLWWReducer(db, event(keyless, "old")).applied).toBe(true);
		expect(stored(db)).toMatchObject({
			run_gen: null,
			run_gen_key: null,
			settings_modified_at: null,
		});
	});

	it("the switch turns on once every live host writes the keys, and stays on", () => {
		const db = makeDb("hub");
		host(db, "hub", 1);
		host(db, "b", 1);
		expect(switchOnKeyedTaskMerge(db, "hub")).toBe(true);
		expect(isKeyedTaskMergeOn(db)).toBe(true);
		// A stale host reappearing without the capability cannot switch it back.
		host(db, "old", 0);
		expect(switchOnKeyedTaskMerge(db, "hub")).toBe(true);
		db.run("UPDATE cluster_config SET deleted = 1 WHERE key = ?", [KEYED_TASK_MERGE_KEY]);
		expect(isKeyedTaskMergeOn(db)).toBe(true);
	});

	it("changelog apply keeps the settings edit and the new claim, in either order", () => {
		for (const order of ["a-first", "b-first"] as const) {
			const db = makeDb("hub");
			keyedOn(db);
			seed(db, task());
			const first = order === "a-first" ? editOnA : claimOnB;
			const second = order === "a-first" ? claimOnB : editOnA;
			applyLWWReducer(db, event(first, "x"));
			applyLWWReducer(db, event(second, "y"));
			expect(stored(db)).toMatchObject({
				claimed_by: "site-b",
				lease_id: "lease-b",
				alert_threshold: 7,
				run_gen: 2,
				settings_modified_at: T2,
				modified_at: T2,
			});
			// A copy that loses both groups writes nothing.
			expect(applyLWWReducer(db, event(task(), "z")).applied).toBe(false);
		}
	});

	it("changelog apply reads a keyless insert as epoch 0, generation 0, and keeps keys", () => {
		const db = makeDb("hub");
		keyedOn(db);
		const keyless = Object.fromEntries(
			Object.entries(task()).filter(
				([c]) =>
					![
						"settings_modified_at",
						"run_epoch",
						"run_gen",
						"run_gen_key",
						"run_modified_at",
					].includes(c),
			),
		);
		applyLWWReducer(db, event(keyless, "old"));
		expect(stored(db)).toMatchObject({
			run_epoch: 0,
			run_gen: 0,
			run_gen_key: "",
			run_modified_at: T0,
		});
		applyLWWReducer(db, event(claimOnB, "b"));
		expect(stored(db)).toMatchObject({ claimed_by: "site-b", run_gen_key: "gen-b" });
	});

	it("snapshot and row-pull apply merge tasks by their keys", () => {
		const db = makeDb("spoke");
		keyedOn(db);
		seed(db, editOnA);
		expect(applySnapshotRows(db, "tasks", [claimOnB])).toBe(1);
		expect(stored(db)).toMatchObject({ claimed_by: "site-b", alert_threshold: 7 });
		// The older copy loses both groups: skipped, not applied.
		expect(applySnapshotRows(db, "tasks", [task()])).toBe(0);
	});

	it("snapshot apply keeps the keys a copy carries", () => {
		const db = makeDb("spoke");
		keyedOn(db);
		expect(applySnapshotRows(db, "tasks", [claimOnB])).toBe(1);
		expect(stored(db)).toMatchObject({ run_gen: 2, run_gen_key: "gen-b", run_modified_at: T15 });
		const later = task({ ...claimOnB, run_gen: 3, run_gen_key: "gen-c", run_modified_at: T2 });
		expect(applySnapshotRows(db, "tasks", [later])).toBe(1);
		expect(stored(db)).toMatchObject({
			run_gen: 3,
			run_gen_key: "gen-c",
			settings_modified_at: T0,
		});
	});

	it("snapshot apply of a keyless copy reads it as epoch 0, generation 0, and keeps stored keys", () => {
		const keys = ["settings_modified_at", "run_epoch", "run_gen", "run_gen_key", "run_modified_at"];
		const keyless = (row: Row) =>
			Object.fromEntries(Object.entries(row).filter(([c]) => !keys.includes(c)));
		const fresh = makeDb("spoke");
		keyedOn(fresh);
		applySnapshotRows(fresh, "tasks", [keyless(task())]);
		expect(stored(fresh)).toMatchObject({
			run_epoch: 0,
			run_gen: 0,
			run_gen_key: "",
			run_modified_at: T0,
		});
		const db = makeDb("spoke2");
		keyedOn(db);
		seed(db, claimOnB);
		applySnapshotRows(db, "tasks", [keyless(task({ alert_threshold: 9, modified_at: T2 }))]);
		expect(stored(db)).toMatchObject({ claimed_by: "site-b", run_gen: 2, run_gen_key: "gen-b" });
	});

	it("recovery apply merges tasks by their keys", async () => {
		const source = makeDb("src");
		const receiver = makeDb("dst");
		for (const db of [source, receiver]) {
			keyedOn(db);
			host(db, "src", 1);
		}
		seed(source, claimOnB);
		seed(receiver, editOnA);
		mergeRecoveryPage(receiver, await tasksPage(source), { role: "hub", siteId: "src" });
		expect(stored(receiver)).toMatchObject({ claimed_by: "site-b", alert_threshold: 7 });
	});

	it("once on, recovery from a host without the keys is refused", async () => {
		const source = makeDb("old");
		const receiver = makeDb("dst");
		keyedOn(receiver);
		host(receiver, "old", 0);
		seed(source, claimOnB);
		const page = await tasksPage(source);
		expect(() => mergeRecoveryPage(receiver, page, { role: "hub", siteId: "old" })).toThrow(
			"task_row_keys_capable",
		);
		expect(stored(receiver)).toBeNull();
	});

	it("a rolled-back host (flag 1, version below the minimum) blocks the switch", () => {
		const db = makeDb("hub");
		host(db, "hub", 1);
		host(db, "back", 1, "0.0.394");
		expect(switchOnKeyedTaskMerge(db, "hub")).toBe(false);
		expect(isKeyedTaskMergeOn(db)).toBe(false);
		host(db, "back", 1, "v0.0.395");
		expect(switchOnKeyedTaskMerge(db, "hub")).toBe(true);
	});

	it("once on, recovery from a rolled-back host is refused", async () => {
		const source = makeDb("back");
		const receiver = makeDb("dst");
		keyedOn(receiver);
		host(receiver, "back", 1, "0.0.394");
		seed(source, claimOnB);
		const page = await tasksPage(source);
		expect(() => mergeRecoveryPage(receiver, page, { role: "hub", siteId: "back" })).toThrow(
			"task_row_keys_capable",
		);
		expect(stored(receiver)).toBeNull();
	});

	it("two hosts hold the same row and hash after exchanging concurrent edits", () => {
		const a = makeDb("site-a");
		const b = makeDb("site-b");
		for (const db of [a, b]) keyedOn(db);
		seed(a, editOnA);
		seed(b, claimOnB);
		applyLWWReducer(a, event(claimOnB, "site-b"));
		applyLWWReducer(b, event(editOnA, "site-a"));
		expect(stored(a)).toEqual(stored(b));
		expect(computeRowStateHash(stored(a), "tasks")).toBe(computeRowStateHash(stored(b), "tasks"));
		// Snapshot apply converges to the same row too.
		const c = makeDb("site-c");
		keyedOn(c);
		applySnapshotRows(c, "tasks", [editOnA]);
		applySnapshotRows(c, "tasks", [claimOnB]);
		expect(computeRowStateHash(stored(c), "tasks")).toBe(computeRowStateHash(stored(a), "tasks"));
	});
});

describe("keyless peer refusal on the transport (#1112)", () => {
	function hubTransport(db: Database): WsTransport {
		return new WsTransport({ db, siteId: "hub", eventBus: new TypedEventEmitter(), isHub: true });
	}

	function push(transport: WsTransport, peer: string, entries: ChangeLogEntry[]): void {
		transport.handleChangelogPush(peer, {
			entries: entries.map((e) => ({ ...e, row_data: JSON.parse(e.row_data) })),
		} as never);
	}

	function hostEntry(site: string, capable: 0 | 1, version = "0.0.395"): ChangeLogEntry {
		hlcSeq++;
		return {
			hlc: `${T2}_${String(hlcSeq).padStart(4, "0")}_${site}`,
			table_name: "hosts",
			row_id: site,
			site_id: site,
			timestamp: T2,
			row_data: JSON.stringify({
				site_id: site,
				host_name: site,
				version,
				modified_at: `2026-12-30T20:03:${String(hlcSeq % 60).padStart(2, "0")}.000Z`,
				deleted: 0,
				task_row_keys_capable: capable,
			}),
		} as ChangeLogEntry;
	}

	it("the hub switches on after a push once every live host writes the keys", () => {
		const db = makeDb("hub");
		host(db, "hub", 1);
		host(db, "b", 0);
		const transport = hubTransport(db);
		try {
			push(transport, "b", [hostEntry("b", 0)]);
			expect(isKeyedTaskMergeOn(db)).toBe(false);
			push(transport, "b", [hostEntry("b", 1)]);
			expect(isKeyedTaskMergeOn(db)).toBe(true);
		} finally {
			transport.stop();
		}
	});

	it("once on, a keyless peer's push is refused until its host row advertises the keys", () => {
		const db = makeDb("hub");
		keyedOn(db);
		host(db, "hub", 1);
		host(db, "old", 0);
		const transport = hubTransport(db);
		try {
			push(transport, "old", [event(claimOnB, "old")]);
			expect(stored(db)).toBeNull();
			push(transport, "old", [hostEntry("old", 0), event(claimOnB, "old")]);
			expect(stored(db)).toBeNull();
			// The upgraded host's first push carries its new host row.
			push(transport, "old", [hostEntry("old", 1), event(claimOnB, "old")]);
			expect(stored(db)).toMatchObject({ claimed_by: "site-b" });
			expect(isKeyedTaskMergeOn(db)).toBe(true);
		} finally {
			transport.stop();
		}
	});

	it("once on, a rolled-back peer's push is refused even though its host row keeps the flag", () => {
		const db = makeDb("hub");
		keyedOn(db);
		host(db, "hub", 1);
		host(db, "back", 1);
		const transport = hubTransport(db);
		try {
			// Its pushed host row image still says task_row_keys_capable = 1, at 0.0.394.
			push(transport, "back", [hostEntry("back", 1, "0.0.394"), event(claimOnB, "back")]);
			expect(stored(db)).toBeNull();
			// The stored row, once it reads 0.0.394, refuses a push without a host row.
			host(db, "back", 1, "0.0.394");
			push(transport, "back", [event(claimOnB, "back")]);
			expect(stored(db)).toBeNull();
			push(transport, "back", [hostEntry("back", 1, "0.0.395"), event(claimOnB, "back")]);
			expect(stored(db)).toMatchObject({ claimed_by: "site-b" });
		} finally {
			transport.stop();
		}
	});

	it("a refused push does not run the switch", () => {
		const db = makeDb("hub");
		keyedOn(db);
		host(db, "hub", 1);
		host(db, "old", 0);
		const transport = hubTransport(db);
		const calls: number[] = [];
		const original = transport.switchOnKeyedTaskMergeIfReady.bind(transport);
		transport.switchOnKeyedTaskMergeIfReady = () => {
			calls.push(1);
			original();
		};
		try {
			push(transport, "old", [event(claimOnB, "old")]);
			expect(calls.length).toBe(0);
			push(transport, "old", [hostEntry("old", 1), event(claimOnB, "old")]);
			expect(calls.length).toBe(1);
		} finally {
			transport.stop();
		}
	});

	it("a hub switches on at start when every live host already writes the keys", () => {
		const db = makeDb("hub");
		host(db, "hub", 1);
		host(db, "b", 1);
		const transport = hubTransport(db);
		try {
			expect(isKeyedTaskMergeOn(db)).toBe(false);
			transport.start();
			expect(isKeyedTaskMergeOn(db)).toBe(true);
		} finally {
			transport.stop();
		}
	});

	it("recovery of host rows from a spoke can complete the switch on the hub", async () => {
		const spoke = makeDb("b");
		const hub = makeDb("hub");
		host(hub, "hub", 1);
		host(hub, "b", 0);
		host(spoke, "b", 1);
		db_touch(spoke, "b");
		for await (const page of readRecoveryState(spoke))
			if (page.table === "hosts") mergeRecoveryPage(hub, page, { role: "spoke", siteId: "b" });
		expect(isKeyedTaskMergeOn(hub)).toBe(true);
	});

	it("once on, a keyless peer is served no row-pull or consistency stream", async () => {
		const db = makeDb("hub");
		keyedOn(db);
		host(db, "hub", 1);
		host(db, "old", 0);
		seed(db, claimOnB);
		const transport = hubTransport(db);
		const frames: Uint8Array[] = [];
		transport.addPeer(
			"old",
			(frame: Uint8Array) => {
				frames.push(frame);
				return true;
			},
			new Uint8Array(32),
		);
		const serve = async () => {
			frames.length = 0;
			transport.handleRowPullRequest("old", {
				request_id: `rp-${hlcSeq++}`,
				tables: [{ table: "tasks", pks: [ID] }],
			} as never);
			transport.handleConsistencyRequest("old", {
				tables: ["tasks"],
				request_id: `cr-${hlcSeq++}`,
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			return frames.length;
		};
		try {
			expect(await serve()).toBe(0);
			// Once its host row advertises the keys, it is served again.
			host(db, "old", 1);
			expect(await serve()).toBeGreaterThan(0);
		} finally {
			transport.stop();
		}
	});
});
