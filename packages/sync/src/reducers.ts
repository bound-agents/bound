import { type Database, SQLiteError, type SQLQueryBindings } from "bun:sqlite";
import {
	compareCredentialVersion,
	createChangeLogEntry,
	findOutdatedSummaryReplacement,
	getPkColumn as getCorePkColumn,
	getSiteId,
	hasPermanentRedaction,
	isKeyedTaskMergeOn,
	isRedactedRow,
	isStoredRowRedacted,
	isStoredSummaryAbsent,
	mergeStoredRedaction,
	mergeTaskRows,
	normalizeRelationValue,
	notifyChangeLogWritten,
	redactedTextColumn,
} from "@bound/core";
import type { ChangeLogEntry, Logger, SyncedTableName, TypedEventEmitter } from "@bound/shared";
import { parseJsonUntyped, TABLE_REDUCER_MAP } from "@bound/shared";
import {
	isUniquenessConflict,
	recordReplayHole,
	type SettledChange,
	settleReplayBatch,
} from "./replay-holes.js";

type RowData = Record<string, SQLQueryBindings>;

/** Ordering keys of a `tasks` row (#1112, core task-row-merge.ts). */
const TASK_KEY_COLUMNS = [
	"settings_modified_at",
	"run_epoch",
	"run_gen",
	"run_gen_key",
	"run_modified_at",
] as const;

/**
 * The column that records when a row was created (#1096). Every host seeds the heartbeat
 * and consolidation tasks and its allowlist users under the same ids, so a host that has
 * not synced yet creates its own copy of a row the cluster already has. Copies with
 * different creation stamps keep the earlier one whatever their modified_at, so a joining
 * host cannot replace the cluster's row and its history. Copies of one creation merge by
 * modified_at as before.
 */
const CREATION_COLUMN: Partial<Record<string, string>> = {
	tasks: "created_at",
	users: "first_seen_at",
};

/**
 * Negative when `incoming` was created first, positive when `stored` was, otherwise 0.
 * A missing or empty stamp never outranks a real one: the pair then merges by modified_at.
 */
export function compareCreation(
	table: string,
	stored: Record<string, unknown>,
	incoming: Record<string, unknown>,
): number {
	const column = CREATION_COLUMN[table];
	if (!column) return 0;
	const s = stored[column];
	const i = incoming[column];
	if (typeof s !== "string" || typeof i !== "string" || s === "" || i === "" || s === i) return 0;
	return i < s ? -1 : 1;
}

/**
 * A `tasks` copy from a release that does not write the ordering keys carries none of
 * them. When it wins, the stored keys no longer describe the row, and hosts would keep
 * different hashes at the same modified_at. Such a copy clears them instead (#1112).
 * Which copy wins is decided before this and does not change.
 */
function withClearedTaskKeys<T extends Record<string, unknown>>(table: string, row: T): T {
	if (table !== "tasks" || TASK_KEY_COLUMNS.some((c) => Object.hasOwn(row, c))) return row;
	return { ...row, ...Object.fromEntries(TASK_KEY_COLUMNS.map((c) => [c, null])) };
}

const sameTaskValue = (a: unknown, b: unknown): boolean =>
	a === b ||
	((a === null || a === undefined) && (b === null || b === undefined)) ||
	((typeof a === "bigint" || typeof b === "bigint") && Number(a) === Number(b));

/**
 * Keyed task merging (#1112): a copy stored where no copy was, in the form every
 * host stores. A copy without keys takes the keys the merge reads it as, so a host
 * that only inserted it and a host that merged it hold the same row.
 */
export function canonicalTaskCopy<T extends Record<string, unknown>>(row: T): T {
	try {
		return { ...row, ...mergeTaskRows(row, row) } as T;
	} catch {
		// A partial copy (an insert that left columns to their defaults) is stored as sent.
		return row;
	}
}

/**
 * Keyed task merging (#1112): `stored` merged with `incoming` over the stored
 * columns, or null when the merge leaves `stored` as it is. A column `incoming`
 * does not carry keeps its stored value, as an update of only the columns sent
 * does. Throws on a copy the keyed merge cannot read (some keys set, some not).
 */
export function mergeStoredTaskCopy(
	stored: Record<string, unknown>,
	incoming: Record<string, unknown>,
): Record<string, unknown> | null {
	const keys: readonly string[] = TASK_KEY_COLUMNS;
	const complete: Record<string, unknown> = { ...incoming };
	for (const c of Object.keys(stored)) {
		if (!Object.hasOwn(complete, c) && !keys.includes(c)) complete[c] = stored[c];
	}
	const merged = mergeTaskRows(stored, complete);
	const out = Object.fromEntries(
		Object.keys(stored).map((c) => [c, Object.hasOwn(merged, c) ? merged[c] : stored[c]]),
	);
	return Object.keys(stored).every((c) => sameTaskValue(stored[c], out[c])) ? null : out;
}

/**
 * Snapshot and row-pull apply of one `tasks` copy under keyed merging (#1112).
 * Returns the rows written: 0 when the stored copy already wins both groups.
 */
function upsertKeyedTaskCopy(db: Database, row: Record<string, unknown>): number {
	const stored = db.query("SELECT * FROM tasks WHERE id = ?").get(row.id as string) as Record<
		string,
		unknown
	> | null;
	if (!stored) {
		const copy = canonicalTaskCopy(row);
		const columns = Object.keys(copy);
		return db.run(
			`INSERT INTO tasks (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			coerceRowValues(columns, copy),
		).changes;
	}
	const merged = mergeStoredTaskCopy(stored, row);
	if (!merged) return 0;
	const columns = Object.keys(merged).filter((c) => c !== "id");
	return db.run(`UPDATE tasks SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [
		...coerceRowValues(columns, merged),
		stored.id as string,
	]).changes;
}

export interface ReducerOptions {
	/** Optional logger. Used to surface invariant violations on replay. */
	logger?: Logger;
	/** Per-batch bounded warning samples, keyed by table and error class. */
	diagnosticSamples?: Set<string>;
}

/** A failed ROLLBACK must not mask the error that aborted the transaction. */
export function rollbackKeepingOriginalError(db: Database): void {
	try {
		db.exec("ROLLBACK");
	} catch {}
}

/**
 * Invariant #19: role='system' is forbidden in the `messages` table.
 * insertRow() enforces this at the write boundary, but sync reducers
 * replay rows produced by remote peers — a peer running pre-fix code
 * (or a buggy fork) can still emit role='system'. Stage 2.5 of context
 * assembly silently drops such rows, producing the "agent received a
 * notification but didn't respond" symptom. Reject here so the defense
 * matches insertRow(), and log a warning so operators can trace the
 * source (site_id + row_id) and redeploy the offending peer.
 */
function violatesMessageRoleInvariant(
	event: ChangeLogEntry,
	rowData: RowData,
	logger: Logger | undefined,
): boolean {
	if (event.table_name !== "messages") return false;
	if (rowData.role !== "system") return false;
	logger?.warn("[reducers] Dropping incoming messages row with role='system' (invariant #19)", {
		row_id: event.row_id,
		site_id: event.site_id,
		hlc: event.hlc,
		host_origin: rowData.host_origin ?? null,
	});
	return true;
}

/**
 * The row image itself is unusable: a required column is missing or has the wrong
 * type. Every other error (uniqueness, storage, trigger, bad SQL) must propagate.
 */
function isUnusableRowImage(error: unknown): boolean {
	return (
		error instanceof SQLiteError &&
		(error.code === "SQLITE_CONSTRAINT_NOTNULL" || error.code === "SQLITE_CONSTRAINT_DATATYPE")
	);
}

const columnCache: Record<string, string[]> = {};

function warnSkippedApply(
	logger: Logger | undefined,
	samples: Set<string> | undefined,
	tableName: string,
	reason: "constraint" | "database",
): void {
	const key = `${tableName}:${reason}`;
	if (samples?.has(key)) return;
	samples?.add(key);
	logger?.warn("[reducers] Skipped remote apply", { tableName, reason });
}

interface TableInfo {
	name: string;
	type: string;
	notnull: number;
	dflt_value: string | null;
	pk: number;
}

export const getPkColumn = getCorePkColumn as (tableName: string) => string;

// Validate table name - must be a known synced table
export function validateTableName(tableName: unknown): tableName is SyncedTableName {
	const validTables = Object.keys(TABLE_REDUCER_MAP);
	return typeof tableName === "string" && validTables.includes(tableName);
}

// Validate column name - must match /^[a-z_]+$/ pattern
function validateColumnName(colName: string): boolean {
	return /^[a-z_]+$/.test(colName);
}

function getTableColumns(db: Database, tableName: string): string[] {
	if (!validateTableName(tableName)) {
		throw new Error(`Invalid table name: ${tableName}`);
	}

	if (columnCache[tableName]) {
		return columnCache[tableName];
	}

	const columns = db.query(`PRAGMA table_info(${tableName})`).all() as TableInfo[];

	const columnNames = columns.map((row) => row.name);

	columnCache[tableName] = columnNames;
	return columnNames;
}

// Export for testing - clears the column cache to avoid state leakage between tests
export function clearColumnCache(): void {
	for (const key of Object.keys(columnCache)) {
		delete columnCache[key];
	}
}

function parseReducerRowData(event: ChangeLogEntry): RowData | undefined {
	if (!validateTableName(event.table_name)) return;

	const parseResult = parseJsonUntyped(event.row_data, `${event.table_name}.${event.row_id}`);
	if (!parseResult.ok) return;

	const value = parseResult.value;
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as RowData)
		: undefined;
}

export function applyAppendOnlyReducer(
	db: Database,
	event: ChangeLogEntry,
	options?: ReducerOptions,
): { applied: boolean } {
	const rowData = parseReducerRowData(event);
	if (!rowData) return { applied: false };

	if (violatesMessageRoleInvariant(event, rowData, options?.logger)) {
		return { applied: false };
	}

	const hasModifiedAt = rowData.modified_at !== null && rowData.modified_at !== undefined;

	// Drop any column the receiving schema does not have, mirroring
	// applyLWWReducer. A newer peer may ship a row_data key for a column this
	// (older) host hasn't migrated yet; including it in the INSERT/UPDATE would
	// throw "table X has no column named ...", and applyEvents rolls back and
	// re-throws the whole batch on any reducer exception, poisoning all sync
	// from that peer. Forward-compat: keep the known columns, drop the rest.
	const schemaColumns = getTableColumns(db, event.table_name);
	const columns = Object.keys(rowData).filter(
		(col) => validateColumnName(col) && schemaColumns.includes(col),
	);

	if (columns.length === 0) {
		return { applied: false };
	}

	const placeholders = columns.map(() => "?").join(", ");
	const values = columns.map((k) => rowData[k]);

	if (hasModifiedAt) {
		// Hybrid reducer: if row exists, apply LWW update (for redaction). If not, insert normally.
		const existing = db
			.query(`SELECT * FROM ${event.table_name} WHERE id = ?`)
			.get(rowData.id) as Record<string, unknown> | null;

		if (!existing) {
			// Row doesn't exist — insert it (standard append-only behavior)
			db.run(
				`INSERT INTO ${event.table_name} (${columns.join(", ")})
				VALUES (${placeholders})
				ON CONFLICT(id) DO NOTHING`,
				values,
			);
			const changes = db.query("SELECT changes() as count").get() as Record<string, number>;
			return { applied: changes.count > 0 };
		}

		const existingModifiedAt = existing.modified_at;

		// Only update if incoming is newer
		if (existingModifiedAt && rowData.modified_at && rowData.modified_at <= existingModifiedAt) {
			return { applied: false };
		}

		const updateClauses = columns.filter((k) => k !== "id").map((k) => `${k} = ?`);
		const updateValues = columns.filter((k) => k !== "id").map((k) => rowData[k]);
		updateValues.push(rowData.id);

		db.run(`UPDATE ${event.table_name} SET ${updateClauses.join(", ")} WHERE id = ?`, updateValues);
	} else {
		// Standard append-only: insert or do nothing on conflict
		db.run(
			`INSERT INTO ${event.table_name} (${columns.join(", ")})
			VALUES (${placeholders})
			ON CONFLICT(id) DO NOTHING`,
			values,
		);
	}

	const changes = db.query("SELECT changes() as count").get() as Record<string, number>;
	return { applied: changes.count > 0 };
}

export function applyLWWReducer(
	db: Database,
	event: ChangeLogEntry,
	options?: ReducerOptions,
): {
	applied: boolean;
	previousRow?: Record<string, unknown>;
	/** The stored row, created before the incoming copy; the caller sends it back as this host's write. */
	resend?: Record<string, unknown>;
} {
	const rowData = parseReducerRowData(event);
	if (!rowData) return { applied: false };

	// Heal-on-receive (issue #105): a peer may push a memory_edges row whose
	// `relation` is not in the canonical set — legacy data, a relation that was
	// later removed from the set, or a soft-deleted tombstone that kept its
	// pre-enforcement relation. The canonical-relation trigger RAISE(ABORT)s on any
	// INSERT (and on UPDATE OF relation), so the row is rejected and the receiver
	// re-warns on every reconnection. Normalize the relation here so the receiver's
	// copy self-heals instead. This write does not create a change_log entry (replay
	// path), so it neither echoes nor loops; the source converges via its own startup
	// normalize.
	if (event.table_name === "memory_edges" && typeof rowData.relation === "string") {
		const healed = normalizeRelationValue(
			rowData.relation,
			typeof rowData.context === "string" ? rowData.context : null,
		);
		if (healed.changed) {
			rowData.relation = healed.relation;
			rowData.context = healed.context;
		}
	}

	if (violatesMessageRoleInvariant(event, rowData, options?.logger)) {
		return { applied: false };
	}

	const schemaColumns = getTableColumns(db, event.table_name);
	const keyedTasks = event.table_name === "tasks" && isKeyedTaskMergeOn(db);

	const pkColumn = getPkColumn(event.table_name);
	const pkValue = rowData[pkColumn] ?? event.row_id;

	const existing = db
		.query(`SELECT * FROM ${event.table_name} WHERE ${pkColumn} = ?`)
		.get(pkValue) as Record<string, unknown> | null;

	// If row doesn't exist, do a simple insert with all provided columns.
	// Partial row_data (e.g. heartbeat-only updates missing NOT NULL fields) may fail —
	// skip gracefully since a later event with full data will succeed.
	if (!existing) {
		const inserted = keyedTasks ? canonicalTaskCopy(rowData) : rowData;
		const columnsToInsert = Object.keys(inserted).filter(
			(col) => validateColumnName(col) && schemaColumns.includes(col),
		);
		if (columnsToInsert.length === 0) return { applied: false };
		const valuesToInsert = columnsToInsert.map((col) => inserted[col]);
		try {
			db.run(
				`INSERT INTO ${event.table_name} (${columnsToInsert.join(", ")})
				VALUES (${columnsToInsert.map(() => "?").join(", ")})`,
				valuesToInsert,
			);
			const changes = db.query("SELECT changes() as count").get() as Record<string, number>;
			return { applied: changes.count > 0 };
		} catch (error) {
			if (!isUnusableRowImage(error)) throw error;
			// Partial row_data missing NOT NULL columns — skip, a later event will have full data.
			warnSkippedApply(
				options?.logger,
				options?.diagnosticSamples,
				event.table_name,
				classifySqliteError(error),
			);
			return { applied: false };
		}
	}

	// A later creation of the same id never replaces this one (#1096); an earlier one
	// replaces it whatever its modified_at.
	const creation = compareCreation(event.table_name, existing, rowData);
	if (creation > 0) return { applied: false, resend: existing };

	// Keyed task merging (#1112): for the same creation, each column group is kept
	// from the copy whose key for it is greater, whatever the two modified_at, and
	// keys are never cleared.
	if (keyedTasks && creation === 0) {
		const known = Object.fromEntries(
			Object.entries(rowData).filter(
				([col]) => validateColumnName(col) && schemaColumns.includes(col),
			),
		);
		let merged: Record<string, unknown> | null;
		try {
			merged = mergeStoredTaskCopy(existing, known);
		} catch {
			warnSkippedApply(options?.logger, options?.diagnosticSamples, event.table_name, "constraint");
			return { applied: false };
		}
		if (!merged) return { applied: false };
		const columns = Object.keys(merged).filter((col) => col !== pkColumn);
		const { changes } = db.run(
			`UPDATE tasks SET ${columns.map((col) => `${col} = ?`).join(", ")} WHERE ${pkColumn} = ?`,
			[...coerceRowValues(columns, merged), pkValue as SqlValue],
		);
		return { applied: changes > 0, previousRow: existing };
	}

	// Otherwise apply LWW: only update if incoming modified_at > existing modified_at.
	if (creation === 0 && rowData.modified_at !== undefined && rowData.modified_at !== null) {
		const existingModifiedAt = existing.modified_at;

		// Only proceed if incoming is newer
		if (existingModifiedAt && rowData.modified_at && rowData.modified_at <= existingModifiedAt) {
			return { applied: false };
		}
	}

	const columnsToUpdate = Object.keys(withClearedTaskKeys(event.table_name, rowData)).filter(
		(col) => validateColumnName(col) && schemaColumns.includes(col) && col !== pkColumn,
	);
	const winning = withClearedTaskKeys(event.table_name, rowData);

	if (columnsToUpdate.length === 0) {
		return { applied: false };
	}

	const updateSetClauses = columnsToUpdate.map((col) => `${col} = ?`);
	const valuesToUpdate = columnsToUpdate.map((col) => winning[col]);
	valuesToUpdate.push(pkValue);

	db.run(
		`UPDATE ${event.table_name} SET ${updateSetClauses.join(", ")} WHERE ${pkColumn} = ?`,
		valuesToUpdate,
	);

	const changes = db.query("SELECT changes() as count").get() as Record<string, number>;
	return { applied: changes.count > 0, previousRow: existing };
}

function credentialVersionOf(row: Record<string, unknown>): {
	generation: number;
	modified_at: string;
	updated_by: string;
} | null {
	const generation = Number(row.generation);
	if (!Number.isSafeInteger(generation) || generation < 1) return null;
	if (typeof row.modified_at !== "string" || typeof row.updated_by !== "string") return null;
	return { generation, modified_at: row.modified_at, updated_by: row.updated_by };
}

/**
 * Generation-monotonic reducer for `credentials` (R-CS27): the incoming row
 * overwrites the local row iff `(generation, modified_at, updated_by)` is
 * strictly greater. Any lower generation is discarded regardless of
 * `modified_at`, and a row missing an ordering column is rejected outright.
 */
function applyCredentialGenerationReducer(
	db: Database,
	event: ChangeLogEntry,
	options?: ReducerOptions,
): { applied: boolean; previousRow?: Record<string, unknown> } {
	const rowData = parseReducerRowData(event);
	if (!rowData) return { applied: false };
	const incoming = credentialVersionOf(rowData);
	if (!incoming) {
		warnSkippedApply(options?.logger, options?.diagnosticSamples, event.table_name, "constraint");
		return { applied: false };
	}

	const schemaColumns = getTableColumns(db, event.table_name);
	const pkColumn = getPkColumn(event.table_name);
	const pkValue = rowData[pkColumn] ?? event.row_id;
	const existing = db
		.query(`SELECT * FROM ${event.table_name} WHERE ${pkColumn} = ?`)
		.get(pkValue) as Record<string, unknown> | null;

	if (existing) {
		const local = credentialVersionOf(existing);
		if (local && compareCredentialVersion(incoming, local) <= 0) return { applied: false };
	}

	const columns = Object.keys(rowData).filter(
		(col) => validateColumnName(col) && schemaColumns.includes(col),
	);
	if (!columns.includes(pkColumn)) {
		columns.push(pkColumn);
		rowData[pkColumn] = pkValue;
	}
	const updateColumns = columns.filter((col) => col !== pkColumn);
	try {
		db.run(
			`INSERT INTO ${event.table_name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
			ON CONFLICT(${pkColumn}) DO UPDATE SET ${updateColumns.map((col) => `${col} = excluded.${col}`).join(", ")}`,
			columns.map((col) => rowData[col]),
		);
	} catch (error) {
		if (!isUnusableRowImage(error)) throw error;
		warnSkippedApply(
			options?.logger,
			options?.diagnosticSamples,
			event.table_name,
			classifySqliteError(error),
		);
		return { applied: false };
	}
	const changes = db.query("SELECT changes() as count").get() as Record<string, number>;
	return existing
		? { applied: changes.count > 0, previousRow: existing }
		: { applied: changes.count > 0 };
}

/**
 * Settle an incoming row where exactly one side is redacted (#914). Undefined
 * leaves it to the table's own reducer; a null row means `incoming` was discarded.
 */
function applyRedactionMerge(
	db: Database,
	table: SyncedTableName,
	incoming: Record<string, unknown>,
): { row: Record<string, unknown> | null; stored: Record<string, unknown> } | undefined {
	const merged = mergeStoredRedaction(db, table, incoming.id, incoming);
	if (!merged?.row) return merged;
	// A newer peer may send columns this host does not have yet.
	const row = Object.fromEntries(
		Object.entries(merged.row).filter(([column]) => Object.hasOwn(merged.stored, column)),
	);
	const columns = Object.keys(row).filter((column) => column !== "id");
	db.run(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [
		...coerceRowValues(columns, row),
		incoming.id as string,
	]);
	return { row, stored: merged.stored };
}

/** Replace a stored thread row whose summary is outdated; null when it is not (#914). */
function replaceOutdatedSummary(
	db: Database,
	threadId: unknown,
	incoming?: Record<string, unknown>,
): Record<string, unknown> | null {
	const row = findOutdatedSummaryReplacement(db, threadId, incoming);
	if (!row) return null;
	const columns = Object.keys(row).filter((column) => column !== "id");
	db.run(`UPDATE threads SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [
		...coerceRowValues(columns, row),
		threadId as string,
	]);
	return row;
}

/**
 * After `message` was stored: if it is redacted, drop its thread's summary when
 * that was built from the text, as this host's own write (#914).
 */
export function dropOutdatedSummary(
	db: Database,
	message: Record<string, unknown>,
	remoteHlc?: string,
): { hlc: string; tableName: SyncedTableName } | null {
	if (!isRedactedRow("messages", message)) return null;
	const row = replaceOutdatedSummary(db, message.thread_id);
	if (!row) return null;
	const id = message.thread_id as string;
	const hlc = createChangeLogEntry(db, "threads", id, getSiteId(db), row, remoteHlc);
	return { hlc, tableName: "threads" };
}

export function applyEvent(
	db: Database,
	event: ChangeLogEntry,
	options?: ReducerOptions,
): {
	applied: boolean;
	previousRow?: Record<string, unknown>;
	/** The row stored instead of the incoming one; the caller must send it as this host's own write. */
	mergedRow?: Record<string, unknown>;
	/** A stored row that wins by creation; the caller must send it as this host's own write. */
	resend?: Record<string, unknown>;
} {
	if (hasPermanentRedaction(event.table_name)) {
		const rowData = parseReducerRowData(event);
		if (rowData && !violatesMessageRoleInvariant(event, rowData, undefined)) {
			// As in the reducers below, a null id falls back to the event's.
			const merged = applyRedactionMerge(db, event.table_name, {
				...rowData,
				id: rowData.id ?? event.row_id,
			});
			if (merged?.row) return { applied: true, previousRow: merged.stored, mergedRow: merged.row };
			if (merged) return { applied: false };
		}
	}

	const reducerType = TABLE_REDUCER_MAP[event.table_name];

	if (reducerType === "append-only") {
		return applyAppendOnlyReducer(db, event, options);
	}

	if (reducerType === "credential-generation") {
		return applyCredentialGenerationReducer(db, event, options);
	}

	const result = applyLWWReducer(db, event, options);
	if (event.table_name !== "threads" || !result.applied) return result;
	const rowData = parseReducerRowData(event);
	const cleared = replaceOutdatedSummary(db, rowData?.id ?? event.row_id, rowData);
	return cleared ? { ...result, mergedRow: cleared } : result;
}

/**
 * Information about a single event that was successfully applied during replay.
 * Used by transport-layer callers to emit local event-bus notifications so
 * UI subscribers (TUI / web) see synced-in rows without needing to poll.
 */
export interface AppliedEventInfo {
	table_name: string;
	row_id: string;
	site_id: string;
	hlc: string;
	row_data: RowData;
	/**
	 * The row that existed before an LWW overwrite, when one did (#348). Absent
	 * on a fresh insert or an append-only apply. Lets transport callers tell a
	 * genuine status transition (e.g. an `applied -> proposed` reopen) from a
	 * backfill/snapshot seed where no prior row was observed.
	 */
	previousRowData?: Record<string, unknown>;
}

interface ReplayResult {
	applied: number;
	skipped: number;
	/** Present when `peerSiteId` was given (#933). */
	inbound?: {
		/** Highest HLC of this batch that may be acknowledged; null for none. */
		ackHlc: string | null;
		/** Tables in this batch with a change that could not be stored. */
		heldTables: string[];
		newHoles: number;
	};
}

export function replayEvents(
	db: Database,
	events: ChangeLogEntry[],
	options?: {
		/**
		 * The peer that sent this batch. A change that loses a unique value to another
		 * row is then set aside durably and the rest is stored; `last_received` moves in
		 * the same transaction. Without it, such a conflict fails the whole batch.
		 */
		peerSiteId?: string;
		onApplied?: (info: AppliedEventInfo) => void;
		eventBus?: TypedEventEmitter;
		/** Optional logger, forwarded to reducers to surface invariant violations. */
		logger?: Logger;
	},
): ReplayResult {
	const peerSiteId = options?.peerSiteId;
	const settled: SettledChange[] = [];
	const heldTables = new Set<string>();
	let newHoles = 0;
	let inbound: ReplayResult["inbound"];
	let applied = 0;
	let skipped = 0;
	// Queue applied-event notifications and fire them AFTER COMMIT so that
	// subscribers querying the DB in response see the committed state (and a
	// reducer exception can't mislead listeners about rows that got rolled back).
	const appliedInfos: AppliedEventInfo[] = [];
	const diagnosticSamples = new Set<string>();
	const changelogHlcs: Array<{ hlc: string; tableName: SyncedTableName; siteId: string }> = [];
	const resent = new Set<string>();

	// One transaction per batch. Each event also gets a savepoint, so a uniqueness
	// conflict undoes that event alone; any other error undoes the whole batch.
	db.exec("BEGIN");
	try {
		for (const event of events) {
			const rowData = parseReducerRowData(event);
			if (!rowData) {
				skipped++;
				continue; // Skip malformed events rather than crashing the batch
			}

			const pk = rowData[getPkColumn(event.table_name)];
			const rowId = typeof pk === "string" ? pk : event.row_id;
			const queuedLogs = changelogHlcs.length;
			const queuedInfos = appliedInfos.length;
			let wrote: boolean;
			db.exec("SAVEPOINT replay_event");
			try {
				const result = applyEvent(db, event, { logger: options?.logger, diagnosticSamples });
				wrote = result.applied;
				if (result.applied) {
					// Create a change_log entry preserving the original site_id
					// Pass remoteHlc so the local HLC advances past the remote event.
					// A merged redaction is this host's own write, so it also returns
					// to the peer that sent the text (#914).
					const siteId = result.mergedRow ? getSiteId(db) : event.site_id;
					const localHlc = createChangeLogEntry(
						db,
						event.table_name,
						event.row_id,
						siteId,
						result.mergedRow ?? rowData,
						event.hlc,
					);
					changelogHlcs.push({
						hlc: localHlc,
						tableName: event.table_name as SyncedTableName,
						siteId,
					});
					const dropped =
						event.table_name === "messages"
							? dropOutdatedSummary(db, result.mergedRow ?? rowData, event.hlc)
							: null;
					if (dropped) changelogHlcs.push({ ...dropped, siteId: getSiteId(db) });
					if (options?.onApplied) {
						appliedInfos.push({
							table_name: event.table_name,
							row_id: event.row_id,
							site_id: event.site_id,
							hlc: event.hlc,
							row_data: (result.mergedRow as RowData | undefined) ?? rowData,
							previousRowData: result.previousRow,
						});
					}
				}
				// The sender holds a later creation of this row: send ours once per batch.
				const resendKey = `${event.table_name}:${rowId}`;
				if (result.resend && !resent.has(resendKey)) {
					resent.add(resendKey);
					const ownSite = getSiteId(db);
					const hlc = createChangeLogEntry(
						db,
						event.table_name,
						event.row_id,
						ownSite,
						result.resend,
						event.hlc,
					);
					changelogHlcs.push({
						hlc,
						tableName: event.table_name as SyncedTableName,
						siteId: ownSite,
					});
				}
				db.exec("RELEASE replay_event");
			} catch (error) {
				if (peerSiteId === undefined || !isUniquenessConflict(error)) throw error;
				db.exec("ROLLBACK TO replay_event");
				db.exec("RELEASE replay_event");
				changelogHlcs.length = queuedLogs;
				appliedInfos.length = queuedInfos;
				const isNew = recordReplayHole(db, {
					peer_site_id: peerSiteId,
					incoming_hlc: event.hlc,
					table_name: event.table_name,
					row_id: rowId,
					// The reducers treat an empty version as none.
					incoming_modified_at:
						typeof rowData.modified_at === "string" && rowData.modified_at !== ""
							? rowData.modified_at
							: null,
				});
				if (isNew) newHoles++;
				heldTables.add(event.table_name);
				skipped++;
				continue;
			}
			if (wrote) applied++;
			else skipped++;
			settled.push({ hlc: event.hlc, table: event.table_name, rowId });
		}
		if (peerSiteId !== undefined && events.length > 0) {
			const ackHlc = settleReplayBatch(db, peerSiteId, events, settled);
			inbound = { ackHlc, heldTables: [...heldTables], newHoles };
		}
		db.exec("COMMIT");
	} catch (error) {
		rollbackKeepingOriginalError(db);
		throw error;
	}

	// Emit changelog:written events AFTER COMMIT so the WsTransport coalescer
	// picks up replayed entries and forwards them to other connected peers.
	// Without this, entries from spoke A replayed on the hub never reach spoke B
	// until the next drainChangelog (reconnect), causing stale host heartbeats.
	if (options?.eventBus && changelogHlcs.length > 0) {
		for (const entry of changelogHlcs) {
			try {
				options.eventBus.emit("changelog:written", entry);
			} catch {
				options.logger?.warn("[reducers] Changelog listener failed", { reason: "listener" });
			}
		}
	}

	// Fire applied-event notifications AFTER successful commit. Individual
	// listener failures must not poison the batch result or other listeners.
	if (options?.onApplied && appliedInfos.length > 0) {
		for (const info of appliedInfos) {
			try {
				options.onApplied(info);
			} catch {
				options.logger?.warn("[reducers] Applied listener failed", { reason: "listener" });
			}
		}
	}

	return inbound ? { applied, skipped, inbound } : { applied, skipped };
}

/**
 * Bulk-apply snapshot rows directly into the DB without creating changelog entries.
 *
 * Used when a new spoke joins the cluster and the hub seeds it with a full copy
 * of the synced tables. These rows represent historical state that predates the
 * spoke's existence — they MUST NOT generate change_log entries (which would
 * cause the hub to echo them back and create an infinite replication loop).
 * The exception is a row merged with a redaction, or a thread whose outdated
 * summary was dropped (#914): the peer does not have it, so it is logged as this
 * host's own write.
 *
 * Each row is upserted via INSERT OR REPLACE so replayed chunks are idempotent
 * (safe on reconnect / resume after partial application).
 *
 * @returns Number of rows successfully applied.
 */
type SqlValue = string | number | bigint | boolean | Uint8Array | null;

function classifySqliteError(error: unknown): "constraint" | "database" {
	return error instanceof Error &&
		/constraint|not null|unique|primary key|trigger/i.test(error.message)
		? "constraint"
		: "database";
}

function coerceRowValues(columns: string[], row: Record<string, unknown>): SqlValue[] {
	return columns.map((k) => {
		const v = row[k];
		if (v === null || v === undefined) return null;
		if (
			typeof v === "string" ||
			typeof v === "number" ||
			typeof v === "bigint" ||
			typeof v === "boolean" ||
			v instanceof Uint8Array
		) {
			return v;
		}
		return JSON.stringify(v);
	});
}

export function applySnapshotRows(
	db: Database,
	tableName: string,
	rows: Array<Record<string, unknown>>,
	logger?: Logger,
): number {
	return applySnapshotRowsWithCounts(db, tableName, rows, logger).applied;
}

export type RowApplyCounts = { applied: number; skipped: number; failed: number };

export function applySnapshotRowsWithCounts(
	db: Database,
	tableName: string,
	rows: Array<Record<string, unknown>>,
	logger?: Logger,
	/** Receives the pk of each row written as the peer sent it (#1083): not failed,
	 * version-skipped, redaction-merged or rewritten by a summary fix-up. */
	appliedPks?: Set<string>,
): RowApplyCounts {
	const counts = { applied: 0, skipped: 0, failed: 0 };
	if (rows.length === 0) return counts;
	const failAll = () => ({ applied: 0, skipped: 0, failed: rows.length });
	if (!validateTableName(tableName)) {
		logger?.warn("[snapshot] Invalid table name in snapshot chunk");
		return failAll();
	}

	// Invariant #19: role='system' is forbidden in the `messages` table. The
	// changelog-replay path drops these via `violatesMessageRoleInvariant`, but
	// the snapshot/row-pull apply path is a separate raw upsert that bypassed
	// that guard — which is how a peer advertising role='system' rows could seed
	// them locally, where they then loop forever as remoteOnly (the sending side
	// must also filter; see `syncableRowPredicate`). Drop them here too so the
	// two apply paths enforce the invariant identically.
	let applicableRows = rows;
	if (tableName === "messages") {
		applicableRows = rows.filter((row) => row.role !== "system");
		const dropped = rows.length - applicableRows.length;
		counts.failed += dropped;
		if (dropped > 0) {
			logger?.warn(
				"[snapshot] Dropping incoming messages rows with role='system' (invariant #19)",
				{ tableName, dropped },
			);
		}
		if (applicableRows.length === 0) return counts;
	}

	// Heal-on-receive (issue #105): rewrite non-canonical memory_edges relations
	// before the INSERT OR REPLACE. Otherwise the canonical-relation trigger
	// RAISE(ABORT)s, the whole batch rolls back to the slow per-row fallback, and
	// the invalid rows are skipped + warned on every reseed.
	if (tableName === "memory_edges") {
		for (const row of applicableRows) {
			if (typeof row.relation === "string") {
				const healed = normalizeRelationValue(
					row.relation,
					typeof row.context === "string" ? row.context : null,
				);
				if (healed.changed) {
					row.relation = healed.relation;
					row.context = healed.context;
				}
			}
		}
	}

	// Each row keeps its own columns: rows in one chunk can come from peers or
	// versions with different schemas. A name that is not a valid identifier is a
	// malformed chunk. A valid name this host's table lacks belongs to a newer
	// peer's migration and is dropped, as the incremental reducers do (#1068).
	for (const row of applicableRows) {
		if (!Object.keys(row).every(validateColumnName)) {
			logger?.warn("[snapshot] Invalid column name in snapshot row", { tableName });
			return failAll();
		}
	}
	const mergeTasksByKeys = tableName === "tasks" && isKeyedTaskMergeOn(db);
	const schemaColumns = new Set(getTableColumns(db, tableName));
	let droppedColumns = false;
	const knownRows = applicableRows.map((row) => {
		const known = Object.fromEntries(
			Object.entries(row).filter(([column]) => schemaColumns.has(column)),
		);
		if (Object.keys(known).length !== Object.keys(row).length) droppedColumns = true;
		// Keyed merging never clears keys (#1112).
		if (mergeTasksByKeys) return known;
		// Applied only where the upsert's modified_at check lets the copy win.
		return schemaColumns.has("run_gen") ? withClearedTaskKeys(tableName, known) : known;
	});
	if (droppedColumns) {
		logger?.debug("[snapshot] Dropped columns this host does not have", { tableName });
	}

	// Column-preserving upsert. INSERT OR REPLACE rebuilds the whole row, so any
	// column NOT present in the incoming row_data reverts to its DEFAULT — which
	// silently nulls a column a newer node knows about but the sending (older)
	// peer's schema omits. During a rolling deploy that round-trips a synced row
	// through a lagging peer, the upgraded node loses the new column. Instead,
	// INSERT ... ON CONFLICT DO UPDATE sets only the columns the incoming row
	// actually carries, leaving locally-present-but-absent columns intact. A
	// present-but-null value still applies, so a peer can still null a field on
	// purpose. On a fresh insert (no conflict) absent columns take DEFAULT, the
	// same as before — correct for first-time seeding.
	const pkColumn = getPkColumn(tableName);
	// Snapshots carry a peer's current row image. If it is older than this
	// node's copy, an unconditional upsert regresses fields such as message
	// metadata. Apply the same modified_at ordering as `mergeDiffEntries`
	// (packages/core/src/consistency.ts) whenever both sides expose that
	// column: the remote image wins when the local `modified_at` is NULL or
	// when the remote `modified_at` is equal or newer (ties go to the peer).
	// A strict `>` here made every tied or NULL-local row a silent no-op, so a
	// backfill pull of a diverged table never converged and re-fired forever.
	// A NULL remote `modified_at` against a non-NULL local compares NULL and
	// is skipped, so a strictly newer local row is never clobbered.
	// `credentials` orders on (generation, modified_at, updated_by) instead
	// (R-CS27): an older-generation image never overwrites, whatever its
	// modified_at, and an identical version is a no-op.
	const isCredentialGeneration = TABLE_REDUCER_MAP[tableName] === "credential-generation";
	if (
		isCredentialGeneration &&
		!knownRows.every((row) =>
			["generation", "modified_at", "updated_by"].every((col) => Object.hasOwn(row, col)),
		)
	) {
		logger?.warn("[snapshot] credentials rows missing ordering columns", { tableName });
		return failAll();
	}
	const sqlByColumns = new Map<string, string>();
	const upsertSql = (columns: string[], force = false): string => {
		const key = `${force ? "force:" : ""}${columns.join(",")}`;
		const cached = sqlByColumns.get(key);
		if (cached !== undefined) return cached;
		const updateColumns = columns.filter((col) => col !== pkColumn);
		const lwwWhere = force
			? ""
			: isCredentialGeneration
				? ` WHERE (excluded.generation, excluded.modified_at, excluded.updated_by) > (${tableName}.generation, ${tableName}.modified_at, ${tableName}.updated_by)`
				: columns.includes("modified_at")
					? ` WHERE ${tableName}.modified_at IS NULL OR excluded.modified_at >= ${tableName}.modified_at`
					: "";
		const conflictClause =
			updateColumns.length > 0
				? `ON CONFLICT(${pkColumn}) DO UPDATE SET ${updateColumns
						.map((col) => `${col} = excluded.${col}`)
						.join(", ")}${lwwWhere}`
				: `ON CONFLICT(${pkColumn}) DO NOTHING`;
		const sql = `INSERT INTO ${tableName} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ${conflictClause}`;
		sqlByColumns.set(key, sql);
		return sql;
	};

	// Provenance marker for the outbox audit: a row that arrived through the
	// snapshot / row-pull path legitimately has no local change_log entry.
	// Recording `(table, pk, modified_at)` lets the audit exempt exactly this
	// image while still flagging a later raw write that moves `modified_at`.
	const provenanceSql =
		"INSERT INTO snapshot_applied_rows (table_name, row_id, modified_at) VALUES (?, ?, ?) ON CONFLICT(table_name, row_id) DO UPDATE SET modified_at = excluded.modified_at";
	// Partial test schemas may omit the local-only marker table; production
	// always has it via `applySchema`. Skip the marker rather than failing the
	// apply when it is absent.
	const recordProvenance =
		db
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'snapshot_applied_rows'")
			.get() !== null;
	const provenanceParams = (row: Record<string, unknown>): SqlValue[] => [
		tableName,
		String(row[pkColumn]),
		typeof row.modified_at === "string" ? row.modified_at : null,
	];

	const own: Array<{ hlc: string; tableName: SyncedTableName }> = [];
	const logOwn = (id: string, row: Record<string, unknown>) =>
		own.push({ hlc: createChangeLogEntry(db, tableName, id, getSiteId(db), row), tableName });
	const plainPks = new Set<string>();
	const creationColumn = CREATION_COLUMN[tableName];
	const applyRow = (row: Record<string, unknown>, upsert: (force: boolean) => number): boolean => {
		const id = String(row[pkColumn]);
		// #1096: the earlier creation of a row wins whatever its modified_at. When ours is
		// earlier, the peer keeps its copy until it gets ours, so log ours for sending.
		let force = false;
		if (creationColumn) {
			const stored = db.query(`SELECT * FROM ${tableName} WHERE ${pkColumn} = ?`).get(id) as Record<
				string,
				unknown
			> | null;
			const creation = stored ? compareCreation(tableName, stored, row) : 0;
			if (stored && creation > 0) {
				logOwn(id, stored);
				return false;
			}
			force = creation < 0;
		}
		const merged = applyRedactionMerge(db, tableName, row);
		if (merged && !merged.row) {
			// Backfill always pulls a copy without a version and never pushes ours,
			// so queue the redaction or that peer keeps the text.
			if (typeof row.modified_at !== "string" && typeof merged.stored.modified_at === "string")
				logOwn(id, merged.stored);
			return false;
		}
		if (merged?.row) logOwn(id, merged.row);
		else if ((mergeTasksByKeys && !force ? upsertKeyedTaskCopy(db, row) : upsert(force)) === 0)
			return false;
		let rewritten = merged?.row !== undefined;
		if (tableName === "threads") {
			const cleared = replaceOutdatedSummary(db, id, row);
			if (cleared) {
				logOwn(id, cleared);
				rewritten = true;
			}
		} else if (tableName === "messages") {
			const dropped = dropOutdatedSummary(db, merged?.row ?? row);
			if (dropped) own.push(dropped);
		}
		if (!rewritten) plainPks.add(id);
		return true;
	};
	const announceMerged = () => {
		for (const entry of own) {
			try {
				notifyChangeLogWritten(db, { ...entry, siteId: getSiteId(db) });
			} catch {
				logger?.warn("[snapshot] Changelog listener failed", { reason: "listener" });
			}
		}
	};

	db.exec("BEGIN IMMEDIATE");
	try {
		const statements = new Map<string, ReturnType<Database["prepare"]>>();
		const provenanceStmt = recordProvenance ? db.prepare(provenanceSql) : null;
		for (const row of knownRows) {
			const columns = Object.keys(row);
			const prepare = (force: boolean) => {
				const sql = upsertSql(columns, force);
				let stmt = statements.get(sql);
				if (!stmt) {
					stmt = db.prepare(sql);
					statements.set(sql, stmt);
				}
				return stmt;
			};
			// Count only rows the upsert actually wrote: an LWW-skipped conflict
			// reports zero changes and must not inflate `applied`.
			if (applyRow(row, (force) => prepare(force).run(...coerceRowValues(columns, row)).changes)) {
				counts.applied++;
				provenanceStmt?.run(...provenanceParams(row));
			} else {
				counts.skipped++;
			}
		}
		for (const stmt of statements.values()) stmt.finalize();
		provenanceStmt?.finalize();
		db.exec("COMMIT");
	} catch (err) {
		rollbackKeepingOriginalError(db);
		logger?.warn("[snapshot] Batch apply failed, retrying per-row", {
			tableName,
			rowCount: knownRows.length,
			reason: classifySqliteError(err),
		});
		own.length = 0;
		counts.applied = 0;
		counts.skipped = 0;
		let failed = 0;
		plainPks.clear();
		let skipReason: "constraint" | "database" = "database";
		for (const row of knownRows) {
			try {
				const wrote = db.transaction(() => {
					const columns = Object.keys(row);
					const changed = applyRow(
						row,
						(force) => db.run(upsertSql(columns, force), coerceRowValues(columns, row)).changes,
					);
					if (changed && recordProvenance) db.run(provenanceSql, provenanceParams(row));
					return changed;
				})();
				if (wrote) counts.applied++;
				else counts.skipped++;
			} catch (error) {
				failed++;
				skipReason = classifySqliteError(error);
			}
		}
		counts.failed += failed;
		if (failed > 0) {
			logger?.warn("[snapshot] Skipped snapshot rows", {
				tableName,
				reason: skipReason,
				skipped: failed,
			});
		}
		announceMerged();
		for (const pk of plainPks) appliedPks?.add(pk);
		return counts;
	}

	announceMerged();
	for (const pk of plainPks) appliedPks?.add(pk);
	logger?.debug("[snapshot] Applied snapshot chunk", { tableName, ...counts });
	return counts;
}

export function applyColumnChunk(
	db: Database,
	tableName: string,
	pkValue: string,
	columnName: string,
	chunkIndex: number,
	chunkData: string,
	logger?: Logger,
): void {
	if (!validateTableName(tableName)) {
		logger?.warn("[snapshot] Invalid table name in column chunk", { tableName });
		return;
	}
	if (!validateColumnName(columnName)) {
		logger?.warn("[snapshot] Invalid column name in column chunk", { tableName, columnName });
		return;
	}
	// A newer peer may chunk a column this host does not have yet (#1068).
	if (!getTableColumns(db, tableName).includes(columnName)) {
		logger?.debug("[snapshot] Dropped column chunk for a column this host lacks", {
			tableName,
			columnName,
		});
		return;
	}
	const pkColumn = getPkColumn(tableName);
	// The skeleton row was already merged; its text must not follow (#914).
	if (columnName === redactedTextColumn(tableName) && isStoredRowRedacted(db, tableName, pkValue))
		return;
	if (
		tableName === "threads" &&
		columnName.startsWith("summary") &&
		isStoredSummaryAbsent(db, pkValue)
	)
		return;
	if (chunkIndex === 0) {
		db.run(`UPDATE ${tableName} SET ${columnName} = ? WHERE ${pkColumn} = ?`, [chunkData, pkValue]);
	} else {
		db.run(`UPDATE ${tableName} SET ${columnName} = ${columnName} || ? WHERE ${pkColumn} = ?`, [
			chunkData,
			pkValue,
		]);
	}
}
