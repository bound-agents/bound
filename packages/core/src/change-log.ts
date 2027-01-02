import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	generateHlc,
	HLC_ZERO,
	mergeHlc,
	parseHlc,
	type SyncedTableName,
	type SyncedTableRowMap,
	TABLE_REDUCER_MAP,
	type TypedEventEmitter,
	withEventLoopLabel,
} from "@bound/shared";
import { keepStoredRedaction } from "./redaction-merge";
import { TASK_RUN_COLUMNS, TASK_SETTINGS_COLUMNS } from "./task-row-merge";
import {
	recordChangeLogPostcommitEvent,
	recordChangeLogTransaction,
	withCoreSpan,
} from "./telemetry";

type SqlBinding = string | number | bigint | boolean | null | Uint8Array;

/**
 * What a task write does to the run, when its columns alone cannot say (#1112).
 * A cancel or delete is recognised from the row moving into cancelled or deleted;
 * a claim and a write ending another host's lease must be stated. A host ending its
 * own claim states no kind.
 */
export type TaskWriteKind = "claim" | "lease-end";

const TASK_KEY_COLUMNS = [
	"settings_modified_at",
	"run_epoch",
	"run_gen",
	"run_gen_key",
	"run_modified_at",
] as const;

const sameValue = (a: unknown, b: unknown): boolean =>
	a === b || ((a === null || a === undefined) && (b === null || b === undefined));

/** `wanted`, or a stamp strictly after `stored` when `wanted` is not later. */
function stampAfter(stored: unknown, wanted: string): string {
	if (typeof stored !== "string" || wanted > stored) return wanted;
	const previous = Date.parse(stored);
	const next = Number.isFinite(previous) ? new Date(previous + 1).toISOString() : "";
	// A stored stamp that does not parse, or parses to an earlier canonical form, still
	// gets a successor: the same text with one character appended sorts after it.
	return next > stored ? next : `${stored}0`;
}

/** Keys for a new task row: epoch 0, generation 0, both stamps its modified_at. */
function initialTaskKeys(modifiedAt: unknown): Record<string, string | number> {
	const stamp = typeof modifiedAt === "string" ? modifiedAt : new Date().toISOString();
	return {
		settings_modified_at: stamp,
		run_epoch: 0,
		run_gen: 0,
		run_gen_key: randomUUID(),
		run_modified_at: stamp,
	};
}

/**
 * Raise the ordering keys of the groups a task write changed (#1112), in the
 * writer's transaction. `before` and `after` are the full row around the write.
 * A group whose columns all kept their values keeps its keys. modified_at is
 * never touched, so merging by modified_at is unchanged. A row written before
 * the keys existed first takes the keys the keyed merge reads it as. Returns
 * the row as stored afterwards.
 */
function stampTaskKeys(
	db: Database,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	stamp: string,
	kind?: TaskWriteKind,
): Record<string, unknown> {
	const settings = TASK_SETTINGS_COLUMNS.some((c) => !sameValue(before[c], after[c]));
	const run = TASK_RUN_COLUMNS.some((c) => !sameValue(before[c], after[c]));
	if (!settings && !run) return after;
	const legacy = TASK_KEY_COLUMNS.every((c) => before[c] === null || before[c] === undefined);
	const base: Record<string, unknown> = legacy
		? {
				settings_modified_at: before.modified_at,
				run_epoch: 0,
				run_gen: 0,
				run_gen_key: "",
				run_modified_at: before.modified_at,
			}
		: before;
	const next: Record<string, unknown> = legacy
		? Object.fromEntries(TASK_KEY_COLUMNS.map((c) => [c, base[c]]))
		: {};
	if (settings) next.settings_modified_at = stampAfter(base.settings_modified_at, stamp);
	if (run) {
		const ended =
			(before.status !== "cancelled" && after.status === "cancelled") ||
			(Number(before.deleted ?? 0) === 0 && Number(after.deleted ?? 0) === 1);
		next.run_modified_at = stampAfter(base.run_modified_at, stamp);
		if (ended || kind === "claim" || kind === "lease-end") {
			next.run_gen = Number(base.run_gen ?? 0) + 1;
			next.run_gen_key = randomUUID();
		}
		if (ended) next.run_epoch = Number(base.run_epoch ?? 0) + 1;
	}
	const columns = Object.keys(next);
	db.run(`UPDATE tasks SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [
		...(columns.map((c) => next[c]) as SqlBinding[]),
		after.id as string,
	]);
	return { ...after, ...next };
}

function readTaskRow(db: Database, id: string): Record<string, unknown> | null {
	return db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | null;
}

/**
 * For a raw compare-and-swap UPDATE on `tasks` that already succeeded, in the same
 * transaction (#1112): raise the keys against `before` (the row read before the
 * UPDATE) and log the full row. Returns the change-log HLC.
 */
export function logTaskCasWrite(
	db: Database,
	siteId: string,
	before: Record<string, unknown>,
	stamp: string,
	kind?: TaskWriteKind,
): string {
	if (!db.inTransaction) throw new Error("logTaskCasWrite requires the writer's transaction");
	const id = before.id as string;
	const after = readTaskRow(db, id);
	if (!after) throw new Error(`logTaskCasWrite: task ${id} disappeared after update`);
	return createChangeLogEntry(
		db,
		"tasks",
		id,
		siteId,
		stampTaskKeys(db, before, after, stamp, kind),
	);
}

/** The full stored task row, for {@link logTaskCasWrite}. */
export function readTaskRowForWrite(db: Database, id: string): Record<string, unknown> | null {
	return readTaskRow(db, id);
}

const inWriteTx = <T>(db: Database, fn: () => T): T =>
	db.inTransaction ? fn() : db.transaction(fn).immediate();

/** What {@link writeRestoredRow} wrote. */
export interface RestoredRowWrite {
	/** The change-log HLC. */
	hlc: string;
	/** A cancelled or deleted task kept its whole run group; only its settings were restored. */
	keptRun: boolean;
}

/**
 * `boundctl restore` writing a row back from a change-log snapshot (#1112). For
 * `tasks`, the stored run_epoch, run_gen and run_gen_key are kept (a row stored
 * before the keys reads as 0, 0, ""), whatever the snapshot carries, and both
 * stamps move past the stored ones. A cancelled or deleted task keeps its whole
 * run group and only its settings are restored, so the restore never revives a
 * cancel or delete, even on an epoch tie. A restore that moves the claim raises
 * run_gen under a fresh key, so it cannot tie with a current claim. A missing
 * row gets the keys of a new task. Other tables are written as given. Logs the
 * row as stored.
 */
export function writeRestoredRow(
	db: Database,
	table: SyncedTableName,
	id: string,
	siteId: string,
	rowData: Record<string, unknown>,
): RestoredRowWrite {
	return inWriteTx(db, () => {
		let data = rowData;
		let keptRun = false;
		if (table === "tasks") {
			const stored = readTaskRow(db, id);
			const wanted =
				typeof rowData.modified_at === "string" ? rowData.modified_at : new Date().toISOString();
			if (!stored) {
				data = { ...rowData, ...initialTaskKeys(wanted) };
			} else {
				const legacy = TASK_KEY_COLUMNS.every((c) => stored[c] === null || stored[c] === undefined);
				const base: Record<string, unknown> = legacy
					? {
							settings_modified_at: stored.modified_at,
							run_epoch: 0,
							run_gen: 0,
							run_gen_key: "",
							run_modified_at: stored.modified_at,
						}
					: stored;
				const settings_modified_at = stampAfter(base.settings_modified_at, wanted);
				if (stored.status === "cancelled" || Number(stored.deleted ?? 0) === 1) {
					keptRun = true;
					data = { ...rowData, settings_modified_at };
					for (const c of TASK_RUN_COLUMNS) data[c] = stored[c];
					for (const c of ["run_epoch", "run_gen", "run_gen_key", "run_modified_at"] as const)
						data[c] = base[c];
				} else {
					const claimMoved = (["claimed_by", "lease_id"] as const).some(
						(c) => c in rowData && !sameValue(stored[c], rowData[c]),
					);
					data = {
						...rowData,
						settings_modified_at,
						run_epoch: Number(base.run_epoch ?? 0),
						run_gen: Number(base.run_gen ?? 0) + (claimMoved ? 1 : 0),
						run_gen_key: claimMoved ? randomUUID() : String(base.run_gen_key ?? ""),
						run_modified_at: stampAfter(base.run_modified_at, wanted),
					};
				}
			}
		}
		const pk = getPkColumn(table);
		const columns = Object.keys(data);
		columns.forEach(validateColumnName);
		const update = columns.filter((c) => c !== pk).map((c) => `${c} = excluded.${c}`);
		db.run(
			`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
			ON CONFLICT(${pk}) DO UPDATE SET ${update.join(", ")}`,
			columns.map((c) => data[c] ?? null) as SqlBinding[],
		);
		const logged = table === "tasks" ? (readTaskRow(db, id) ?? data) : data;
		return { hlc: createChangeLogEntry(db, table, id, siteId, logged), keptRun };
	});
}

/**
 * `boundctl restore` removing a row created after the restore point (#1112). A
 * task is tombstoned as a delete: run_epoch and run_gen rise. Logs the full row.
 * Returns the change-log HLC, or null when the row does not exist.
 */
export function tombstoneRestoredRow(
	db: Database,
	table: SyncedTableName,
	id: string,
	siteId: string,
): string | null {
	return inWriteTx(db, () => {
		const now = new Date().toISOString();
		const pk = getPkColumn(table);
		const before = table === "tasks" ? readTaskRow(db, id) : null;
		db.run(`UPDATE ${table} SET deleted = 1, modified_at = ? WHERE ${pk} = ?`, [now, id]);
		let after = db.query(`SELECT * FROM ${table} WHERE ${pk} = ?`).get(id) as Record<
			string,
			unknown
		> | null;
		if (!after) return null;
		if (before) after = stampTaskKeys(db, before, after, now);
		return createChangeLogEntry(db, table, id, siteId, after);
	});
}

// Validate column names to prevent SQL injection
// Only allow lowercase letters, numbers, and underscores
const VALID_COLUMN_NAME = /^[a-z_]+$/;

// Module-level event bus for emitting changelog:written events (optional)
let changelogEventBus: TypedEventEmitter | null = null;

/**
 * Set the event bus for emitting changelog:written events.
 * Called once at startup when WS transport is active.
 */
export function setChangelogEventBus(eventBus: TypedEventEmitter | null): void {
	changelogEventBus = eventBus;
}

export const SYNCED_TABLE_NAMES = Object.keys(TABLE_REDUCER_MAP) as SyncedTableName[];

/**
 * Tables covered by cross-host consistency checks, table-state digests, and
 * auto-backfill. Covers all synced tables; the prefix ending at api_usage
 * is the implicit list requested by older spokes.
 *
 * Order is append-only. A responder streams tables in this order and reports
 * `table_index` / `next_table_index` against it, and a requester echoes that
 * index back as `resume_table_index`, so a table inserted mid-list would shift
 * every later index for a peer running the previous list. New tables go at the
 * end. A peer whose list is shorter simply never streams the trailing tables;
 * the requester skips any table missing from the response and the responder
 * ignores digests for tables it does not know (#437).
 */
export const CONSISTENCY_TABLES: readonly SyncedTableName[] = [
	"users",
	"hosts",
	"cluster_config",
	"threads",
	"messages",
	"turns",
	"semantic_memory",
	"memory_edges",
	"tasks",
	"files",
	"advisories",
	"skills",
	"model_routing_rules",
	"route_drains",
	"model_aliases",
	// R-CS28: appended last so every earlier table index stays invariant.
	"credentials",
	// Appended last for the same reason: a spoke that misses a live `resolved`
	// update must still converge through backfill.
	"mcp_auth_challenges",
	// #615: appended last for the same reason.
	"api_usage",
	"agents",
	"connector_handles",
	"webhooks",
	"rss_feeds",
	"checks",
	"client_sessions",
];

/** Primary key column per synced table. Defaults to "id" for all others. */
const TABLE_PK_COLUMN: Partial<Record<SyncedTableName, string>> = {
	hosts: "site_id",
	cluster_config: "key",
	model_routing_rules: "logical_model",
	route_drains: "route_id",
	model_aliases: "provider_key",
};

export function getPkColumn(table: SyncedTableName): string {
	return TABLE_PK_COLUMN[table] ?? "id";
}

export function validateColumnName(name: string): void {
	if (!VALID_COLUMN_NAME.test(name)) {
		throw new Error(`Invalid column name: ${name}`);
	}
}

// A host-local key, never a row in the outbox or a snapshot. Do not cache its
// value: another connection can advance it while this connection stays open.
const RECOVERY_HLC_FLOOR = "recovery_hlc_floor";

export function getChangeLogHlcFloor(db: Database): string | null {
	return (
		db
			.query<{ value: string }, [string]>("SELECT value FROM host_meta WHERE key = ?")
			.get(RECOVERY_HLC_FLOOR)?.value ?? null
	);
}

/** Call in the same transaction that creates or widens a pruned gap. Never lower it. */
export function raiseChangeLogHlcFloor(db: Database, through: string): void {
	if (!db.inTransaction) throw new Error("Recovery HLC floor requires a write transaction");
	const [timestamp, counter, siteId] = parseHlc(through);
	const millis = Date.parse(timestamp);
	if (
		!Number.isFinite(millis) ||
		new Date(millis).toISOString() !== timestamp ||
		!/^\d{4}-/.test(timestamp) ||
		!/^[0-9a-f]{4,}$/.test(counter) ||
		!siteId ||
		`${timestamp}_${counter}_${siteId}` !== through
	)
		throw new Error("Invalid recovery HLC floor");
	db.run(
		`INSERT INTO host_meta (key, value) VALUES (?, ?)
		ON CONFLICT (key) DO UPDATE SET value = max(host_meta.value, excluded.value)`,
		[RECOVERY_HLC_FLOOR, through],
	);
}

export function createChangeLogEntry(
	db: Database,
	tableName: SyncedTableName,
	rowId: string,
	siteId: string,
	rowData: Record<string, unknown>,
	remoteHlc?: string,
): string {
	const now = new Date().toISOString();
	const rowDataJson = JSON.stringify(rowData);
	const append = () => {
		const tip = db
			.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1")
			.get()?.hlc;
		// Both reads and the insert must share the writer's transaction. A stale
		// SQLite read view cannot be upgraded after another writer raises the floor.
		const floor = getChangeLogHlcFloor(db);
		const lastHlc = tip && (!floor || tip > floor) ? tip : floor;
		const hlc = remoteHlc
			? mergeHlc(lastHlc ?? HLC_ZERO, remoteHlc, siteId)
			: generateHlc(now, lastHlc, siteId);
		if (floor && hlc <= floor) throw new Error("Changelog HLC did not advance past recovery floor");
		db.run(
			`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
			VALUES (?, ?, ?, ?, ?, ?)`,
			[hlc, tableName, rowId, siteId, now, rowDataJson],
		);
		return hlc;
	};
	return db.inTransaction ? append() : db.transaction(append).immediate();
}

export function withChangeLog<T>(
	db: Database,
	siteId: string,
	fn: () => {
		tableName: SyncedTableName;
		rowId: string;
		rowData: Record<string, unknown>;
		result: T;
	},
): T {
	const transaction = db.transaction(() => {
		const result_obj = fn();
		const hlc = createChangeLogEntry(
			db,
			result_obj.tableName,
			result_obj.rowId,
			siteId,
			result_obj.rowData,
		);
		return { result: result_obj.result, hlc, tableName: result_obj.tableName };
	});

	return withCoreSpan("changelog.transaction", (span) => {
		let committed: { result: T; hlc: string; tableName: SyncedTableName };
		try {
			committed = withEventLoopLabel("sqlite.write", () =>
				transaction.immediate(),
			) as typeof committed;
			recordChangeLogTransaction("committed");
			span.addEvent?.("changelog.committed", { table_name: committed.tableName });
		} catch (error) {
			recordChangeLogTransaction("failed");
			throw error;
		}

		if (changelogEventBus) {
			try {
				emitChangeLogEvent(db, { hlc: committed.hlc, tableName: committed.tableName, siteId });
				recordChangeLogPostcommitEvent("succeeded");
			} catch (error) {
				recordChangeLogPostcommitEvent("failed");
				span.addEvent?.("changelog.postcommit_event_failed", {
					table_name: committed.tableName,
				});
				throw error;
			}
		}

		return committed.result;
	});
}

type ChangeLogEvent = { hlc: string; tableName: SyncedTableName; siteId: string };

type ChangeLogDispatchScope = { events: ChangeLogEvent[]; draining: boolean };

// Each database owns its transaction/event-dispatch state. Keeping the outer scope
// installed while it drains makes a listener's committed reentrant write append to
// the same FIFO rather than leapfrogging already-buffered notifications.
const pendingChangeLogEvents = new WeakMap<Database, ChangeLogDispatchScope[]>();

/** Announce an entry written with {@link createChangeLogEntry}, once it is committed. */
export function notifyChangeLogWritten(db: Database, event: ChangeLogEvent): void {
	emitChangeLogEvent(db, event);
}

function emitChangeLogEvent(db: Database, event: ChangeLogEvent): void {
	const scope = pendingChangeLogEvents.get(db)?.at(-1);
	if (scope) {
		scope.events.push(event);
	} else {
		changelogEventBus?.emit("changelog:written", event);
	}
}

function drainChangeLogEvents(scope: ChangeLogDispatchScope): void {
	scope.draining = true;
	let firstError: unknown;
	for (let index = 0; index < scope.events.length; index++) {
		try {
			changelogEventBus?.emit("changelog:written", scope.events[index]);
		} catch (error) {
			// Every committed event gets its notification attempt. Propagate the
			// first listener failure only after later events have been drained.
			firstError ??= error;
		}
	}
	if (firstError !== undefined) throw firstError;
}

function emitWrittenChangeLogEvent(
	db: Database,
	tableName: SyncedTableName,
	siteId: string,
	hlc: string | null,
): void {
	if (hlc !== null) emitChangeLogEvent(db, { hlc, tableName, siteId });
}

export function insertRow<T extends SyncedTableName>(
	db: Database,
	table: T,
	row: SyncedTableRowMap[T],
	siteId: string,
): void {
	const rowData =
		table === "tasks"
			? {
					...initialTaskKeys((row as { modified_at?: unknown }).modified_at),
					...Object.fromEntries(
						Object.entries(row as unknown as Record<string, unknown>).filter(
							([, v]) => v !== undefined,
						),
					),
				}
			: (row as unknown as Record<string, unknown>);

	// Invariant #19: role='system' is reserved for the LLM driver layer
	// (stable-prefix system prompt). Persisting it into `messages` is silently
	// invisible to the agent — Stage 2.5 of context assembly drops such rows.
	// Reject loudly at the write boundary so the failure surfaces in tests/CI.
	if (table === "messages" && rowData.role === "system") {
		throw new Error(
			"Invariant: role='system' is not permitted in the messages table. " +
				"Use role='developer' for injected system-generated context intended for the agent.",
		);
	}

	const pkColumn = getPkColumn(table);
	const rowId = rowData[pkColumn] as string;
	const columns = Object.keys(rowData);
	// Validate all column names to prevent SQL injection
	columns.forEach(validateColumnName);
	const placeholders = columns.map(() => "?").join(", ");
	const values = columns.map((c) => rowData[c] ?? null) as Array<string | number | null | boolean>;

	const txFn = db.transaction(() => {
		db.run(
			`INSERT INTO ${table} (${columns.join(", ")})
			VALUES (${placeholders})`,
			values,
		);

		return createChangeLogEntry(db, table, rowId, siteId, rowData);
	});

	const threadId = typeof rowData.thread_id === "string" ? rowData.thread_id : undefined;
	// Take the write lock first. A deferred transaction can already hold a read view when it
	// asks for the lock, for example after another connection changed the schema, and SQLite
	// then fails at once with SQLITE_BUSY instead of waiting for `busy_timeout`.
	const hlc = withEventLoopLabel("sqlite.write", () => txFn.immediate(), threadId);

	// Emit event after transaction commits.
	emitWrittenChangeLogEvent(db, table, siteId, hlc);
}

/**
 * #1085 R-ET174, §4.2: a task write that moves the run out of `running`, or soft-deletes
 * the task, ends the run, so it clears the mark of the run's external wake unless it names
 * a new one. A refresh that keeps `running`, or one that names no status, keeps the mark.
 */
function withTaskMarkCleared<T extends Record<string, unknown>>(table: string, updates: T): T {
	if (table !== "tasks") return updates;
	if (Object.hasOwn(updates, "external_wake")) return updates;
	const deleted = updates.deleted === 1 || updates.deleted === true;
	const status = updates.status;
	if (!deleted && (typeof status !== "string" || status === "running")) return updates;
	return { ...updates, external_wake: null };
}

/** `now`, or one millisecond past `stored` when that is later, so last-writer-wins peers accept the write. */
function timestampAfter(stored: unknown): string {
	const now = Date.now();
	const previous = typeof stored === "string" ? Date.parse(stored) : Number.NaN;
	return new Date(previous >= now ? previous + 1 : now).toISOString();
}

export function updateRow<T extends SyncedTableName>(
	db: Database,
	table: T,
	id: string,
	updates: Partial<SyncedTableRowMap[T]>,
	siteId: string,
	options?: {
		modifiedAt?: string;
		/** Tasks only (#1112): what this write does to the run. */
		taskWrite?: TaskWriteKind;
		/** Outrank the stored version even if its clock ran ahead of this host's. */
		supersede?: boolean;
	},
): void {
	const txFn = db.transaction(() => {
		let now = options?.modifiedAt ?? new Date().toISOString();
		if (options?.supersede) {
			const stored = db
				.query(`SELECT modified_at FROM ${table} WHERE ${getPkColumn(table)} = ?`)
				.get(id) as { modified_at: string | null } | null;
			now = timestampAfter(stored?.modified_at);
		}
		const updatesWithModified = {
			...keepStoredRedaction(db, table, id, withTaskMarkCleared(table, updates)),
			modified_at: now,
		};

		const updateKeys = Object.keys(updatesWithModified);
		// Validate all column names to prevent SQL injection
		updateKeys.forEach(validateColumnName);

		const setClause = updateKeys.map((k) => `${k} = ?`).join(", ");

		const values = [...Object.values(updatesWithModified), id];

		const pkColumn = getPkColumn(table);
		const before = table === "tasks" ? readTaskRow(db, id) : null;
		db.run(`UPDATE ${table} SET ${setClause} WHERE ${pkColumn} = ?`, values);

		// Fetch the updated row to get the full snapshot
		let updatedRow = db.query(`SELECT * FROM ${table} WHERE ${pkColumn} = ?`).get(id) as Record<
			string,
			unknown
		> | null;
		if (!updatedRow) {
			throw new Error(`updateRow: Row ${id} disappeared from ${table} after update`);
		}
		if (before) updatedRow = stampTaskKeys(db, before, updatedRow, now, options?.taskWrite);

		return createChangeLogEntry(db, table, id, siteId, updatedRow);
	});

	const hlc = withEventLoopLabel("sqlite.write", () => txFn.immediate());

	// Emit event after transaction commits.
	emitWrittenChangeLogEvent(db, table, siteId, hlc);
}

/**
 * Compare-and-swap variant of {@link updateRow}. Only writes if every column in
 * `where` currently matches the given value. Returns true on a successful update,
 * false when the precondition didn't match (no row updated, no change-log entry,
 * no event).
 *
 * Use this when a state transition must be sticky against a concurrent writer
 * (e.g. agent-loop completion racing scheduler heartbeat eviction): pin the
 * expected pre-state in `where`, and the loser of the race no-ops cleanly.
 *
 * `advanceStoredVersion` stamps the write one millisecond past the stored
 * `modified_at` instead of now. Peers then keep any write this host has not
 * seen yet, since that write is newer than every version stored here. Use it
 * for a refresh that must not overturn another host's decision (#1032).
 * `maxLagMs` bounds how far that stamp may trail the wall clock, so the
 * refresh still overtakes a write older than that. Without it, the write is
 * stamped now, or one millisecond past the stored version when that is not
 * older (#1076).
 */
export function updateRowIf<T extends SyncedTableName>(
	db: Database,
	table: T,
	id: string,
	where: Partial<SyncedTableRowMap[T]>,
	updates: Partial<SyncedTableRowMap[T]>,
	siteId: string,
	options?: { advanceStoredVersion?: boolean; maxLagMs?: number; taskWrite?: TaskWriteKind },
): boolean {
	const txFn = db.transaction(() => {
		let now = new Date().toISOString();
		const stored = db
			.query(`SELECT modified_at FROM ${table} WHERE ${getPkColumn(table)} = ?`)
			.get(id) as { modified_at: string | null } | null;
		const previous = stored?.modified_at ? Date.parse(stored.modified_at) : Number.NaN;
		if (Number.isFinite(previous)) {
			if (options?.advanceStoredVersion) {
				const floor = Date.now() - (options.maxLagMs ?? Number.POSITIVE_INFINITY);
				now = new Date(Math.max(previous + 1, floor)).toISOString();
			} else if (Date.parse(now) <= previous) {
				// #1076: never at or below the stored version. Peers apply only a newer
				// version, so such a write would stay here and be lost everywhere else.
				now = new Date(previous + 1).toISOString();
			}
		}
		const updatesWithModified = {
			...keepStoredRedaction(db, table, id, withTaskMarkCleared(table, updates)),
			modified_at: now,
		};

		const updateKeys = Object.keys(updatesWithModified);
		const whereKeys = Object.keys(where);
		// Validate all column names to prevent SQL injection
		updateKeys.forEach(validateColumnName);
		whereKeys.forEach(validateColumnName);

		const setClause = updateKeys.map((k) => `${k} = ?`).join(", ");
		const pkColumn = getPkColumn(table);
		// IS has the same equality behavior as = here, but also matches NULL to NULL.
		const whereExtra = whereKeys.map((k) => `${k} IS ?`).join(" AND ");
		const sql = `UPDATE ${table} SET ${setClause} WHERE ${pkColumn} = ?${
			whereExtra ? ` AND ${whereExtra}` : ""
		}`;

		const values: SqlBinding[] = [
			...(Object.values(updatesWithModified) as SqlBinding[]),
			id,
			...(Object.values(where) as SqlBinding[]),
		];

		const before = table === "tasks" ? readTaskRow(db, id) : null;
		const result = db.run(sql, values);
		if (result.changes === 0) {
			return null;
		}

		// Fetch the updated row to get the full snapshot
		let updatedRow = db.query(`SELECT * FROM ${table} WHERE ${pkColumn} = ?`).get(id) as Record<
			string,
			unknown
		> | null;
		if (!updatedRow) {
			throw new Error(`updateRowIf: Row ${id} disappeared from ${table} after update`);
		}
		if (before) updatedRow = stampTaskKeys(db, before, updatedRow, now, options?.taskWrite);

		return createChangeLogEntry(db, table, id, siteId, updatedRow);
	});

	const hlc = withEventLoopLabel("sqlite.write", () => txFn.immediate());

	// Emit event after transaction commits (only if we actually wrote).
	emitWrittenChangeLogEvent(db, table, siteId, hlc);

	return hlc !== null;
}

/**
 * Run `fn` inside a SQLite transaction. Returns whatever `fn` returns. The transaction
 * commits if `fn` returns normally and rolls back if it throws. Nested transactions use
 * savepoints, and changelog notifications are delayed until the outer commit.
 *
 * A listener that throws makes this throw although the data is committed, unless
 * `onListenerError` is given. `immediate` takes the write lock first, for a `fn` that
 * reads before it writes: a stale read view cannot be upgraded to a write.
 */
export function withTx<T>(
	db: Database,
	fn: () => T,
	options?: { onListenerError?: (error: unknown) => void; immediate?: boolean },
): T {
	const scopes = pendingChangeLogEvents.get(db) ?? [];
	const scope: ChangeLogDispatchScope = { events: [], draining: false };
	scopes.push(scope);
	pendingChangeLogEvents.set(db, scopes);

	try {
		const transaction = db.transaction(fn);
		const result = withEventLoopLabel(
			"sqlite.write",
			options?.immediate ? () => transaction.immediate() : () => transaction(),
		);
		if (scopes.length > 1) {
			scopes.pop();
			scopes.at(-1)?.events.push(...scope.events);
		} else {
			// Keep this scope registered until draining is fully complete so
			// reentrant committed writes join the tail of this FIFO.
			try {
				drainChangeLogEvents(scope);
			} catch (error) {
				if (!options?.onListenerError) throw error;
				options.onListenerError(error);
			} finally {
				pendingChangeLogEvents.delete(db);
			}
		}
		return result;
	} catch (error) {
		if (scopes.at(-1) === scope) scopes.pop();
		if (scopes.length === 0) pendingChangeLogEvents.delete(db);
		throw error;
	}
}

export function softDelete(
	db: Database,
	table: SyncedTableName,
	id: string,
	siteId: string,
	options?: { modifiedAt?: string },
): void {
	const txFn = db.transaction(() => {
		const now = options?.modifiedAt ?? new Date().toISOString();

		const pkColumn = getPkColumn(table);
		const before = table === "tasks" ? readTaskRow(db, id) : null;
		db.run(`UPDATE ${table} SET deleted = 1, modified_at = ? WHERE ${pkColumn} = ?`, [now, id]);

		// Fetch the deleted row to get the full snapshot
		let deletedRow = db.query(`SELECT * FROM ${table} WHERE ${pkColumn} = ?`).get(id) as Record<
			string,
			unknown
		> | null;
		if (!deletedRow) {
			throw new Error(`softDelete: Row ${id} disappeared from ${table} after update`);
		}
		if (before) deletedRow = stampTaskKeys(db, before, deletedRow, now);

		return createChangeLogEntry(db, table, id, siteId, deletedRow);
	});

	const hlc = withEventLoopLabel("sqlite.write", () => txFn.immediate());

	// Emit event after transaction commits.
	emitWrittenChangeLogEvent(db, table, siteId, hlc);
}

/**
 * The single sanctioned escape hatch for raw SQL writes that intentionally
 * bypass the change-log outbox (invariant #1).
 *
 * This does NOT emit a change-log row. Every caller is, by definition, writing
 * a per-host signal with no cross-host correctness invariant: per-host relevance
 * hints (semantic_memory.last_accessed_at), local-only instrumentation columns
 * (turns.relay_target), crash-recovery resets scoped to the booting host, or
 * one-time startup migrations. Routing these through insertRow/updateRow would
 * advance modified_at and cascade into stale-child detection or generate
 * change-log volume for a signal other hosts ignore.
 *
 * The deliberately alarming name and the mandatory `reason` are the point: this
 * is the only call the outbox CI guard (scripts/validate-outbox-invariant.ts)
 * permits as a bypass, so every intentional bypass is funneled through one
 * greppable, self-documenting seam instead of scattered // outbox-exempt
 * annotations. If a write needs to sync, use insertRow/updateRow/softDelete
 * instead — NOT this.
 *
 * `reason` must explain why this write is changelog-exempt; it is recorded at
 * the call site for auditability and is not otherwise consumed.
 */
export function dangerouslyExecuteRawWrite(
	db: Database,
	opts: { sql: string; params?: SqlBinding[]; reason: string },
): void {
	if (!opts.reason || opts.reason.trim().length === 0) {
		throw new Error(
			"dangerouslyExecuteRawWrite: a non-empty `reason` is required to document why this write bypasses the outbox.",
		);
	}
	withEventLoopLabel("sqlite.write", () => db.run(opts.sql, opts.params ?? []));
}

/**
 * Insert a message written on this host, dated after everything already in its
 * thread. Rows sharing a `created_at` are ordered by each host's own insertion
 * order, so a tie can put a tool result before its call on a peer (#917).
 *
 * `row.created_at` is kept when it is already the latest; otherwise the row goes
 * one millisecond past the newest one, deleted rows included. When that row came
 * from a host whose clock runs ahead, the thread therefore advances by 1 ms per
 * row until this clock passes it. `modified_at` is left on this host's clock: a
 * future value would make peers reject later edits to the row.
 *
 * Rows written concurrently on two hosts can still tie.
 */
export function insertMessageRow(
	db: Database,
	row: SyncedTableRowMap["messages"],
	siteId: string,
): void {
	const newest = db
		.query("SELECT created_at FROM messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1")
		.get(row.thread_id) as { created_at: string } | null;
	const created_at = newest ? createdAfter(newest.created_at, row.created_at) : row.created_at;
	insertRow(db, "messages", { ...row, created_at }, siteId);
}

/** `wanted`, or the first millisecond after `newest` when `wanted` does not sort after it. */
function createdAfter(newest: string, wanted: string): string {
	if (wanted > newest) return wanted;
	const newestMs = Date.parse(newest);
	if (Number.isNaN(newestMs)) return wanted;
	const next = new Date(newestMs + 1).toISOString();
	// Past year 9999 the ISO form no longer sorts after its predecessor.
	return next > newest ? next : wanted;
}

export function insertMessage(
	db: Database,
	params: {
		threadId: string;
		role: import("@bound/shared").MessageRole;
		content: string;
		modelId?: string | null;
		toolName?: string | null;
		hostOrigin: string;
	},
	siteId: string,
): string {
	const id = randomUUID();
	const now = new Date().toISOString();
	insertMessageRow(
		db,
		{
			id,
			thread_id: params.threadId,
			role: params.role,
			content: params.content,
			model_id: params.modelId ?? null,
			tool_name: params.toolName ?? null,
			created_at: now,
			modified_at: now,
			host_origin: params.hostOrigin,
			deleted: 0,
			exit_code: null,
			metadata: null,
		},
		siteId,
	);
	return id;
}

/**
 * Read the opaque platform-scoped metadata property bag from a message.
 * Returns null when the message does not exist or has no metadata.
 *
 * Convention: platform connectors prefix their keys (discord_*, slack_*)
 * to avoid collisions. This field is invisible to the agent loop and
 * context assembly; only platform-specific code reads or writes it.
 */
export function readMessageMetadata(
	db: Database,
	messageId: string,
): Record<string, unknown> | null {
	const row = db.query("SELECT metadata FROM messages WHERE id = ?").get(messageId) as {
		metadata: string | null;
	} | null;
	if (!row || row.metadata === null) {
		return null;
	}
	try {
		return JSON.parse(row.metadata) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Merge the given entries into the message's metadata property bag.
 * Existing keys not mentioned in `entries` are preserved; mentioned keys
 * are overwritten. Flows through updateRow() so a change_log entry is
 * created for sync and modified_at is bumped.
 *
 * Throws if the message row does not exist.
 */
export function writeMessageMetadata(
	db: Database,
	messageId: string,
	entries: Record<string, unknown>,
	siteId: string,
): void {
	const existing = readMessageMetadata(db, messageId) ?? {};
	const merged = { ...existing, ...entries };
	updateRow(db, "messages", messageId, { metadata: JSON.stringify(merged) }, siteId);
}
