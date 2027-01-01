import { type Database, SQLiteError } from "bun:sqlite";
import {
	clearSyncRecoveryPageConflicts,
	compareCredentialVersion,
	createChangeLogEntry,
	getSiteId,
	hasPermanentRedaction,
	isKeyedTaskMergeOn,
	mergeRedaction,
	normalizeRelationValue,
	notifyChangeLogWritten,
	prepareRecoveryTable,
	RECOVERY_PAGE_LIMIT,
	RecoverySchemaMismatch,
	readRecoveryRow,
	recordSyncRecoveryConflict,
	refusesTaskRowKeylessPeer,
	switchOnKeyedTaskMerge,
	taskRowKeysUpgradeRequired,
	withoutOutdatedSummary,
} from "@bound/core";
import { type SyncedTableName, TABLE_REDUCER_MAP, type TypedEventEmitter } from "@bound/shared";
import { RECOVERY_TRANSFER_BODY_BYTES } from "./recovery-page-wire.js";
import {
	InvalidRecoveryScanRow,
	type RecoveryPage,
	recoveryValue,
	scanRecoveryStateForMerge,
} from "./recovery-state.js";
import {
	canonicalTaskCopy,
	compareCreation,
	dropOutdatedSummary,
	mergeStoredTaskCopy,
} from "./reducers.js";

type RecoverySource = { siteId: string } & (
	{ role: "hub" } | { role: "spoke"; eventBus?: TypedEventEmitter }
);

type ConflictReason = Parameters<typeof recordSyncRecoveryConflict>[4];

export class RecoveryResidentReadLimit extends Error {
	constructor(
		readonly reason: "resident-row-too-large" | "resident-read-budget",
		readonly key: string,
	) {
		super(`Recovery merge blocked: ${reason}`);
	}
}

class RecoveryConflict extends Error {
	constructor(
		readonly reason: ConflictReason,
		readonly key: string | null,
	) {
		// Never retain the offending SQLite error or row as a cause or in the message.
		super(`Recovery merge blocked: ${reason}`);
	}
}

function credentialVersion(row: Record<string, unknown>, key: string) {
	const generation = typeof row.generation === "bigint" ? Number(row.generation) : row.generation;
	const { modified_at, updated_by } = row;
	if (
		typeof generation !== "number" ||
		!Number.isSafeInteger(generation) ||
		generation < 1 ||
		typeof modified_at !== "string" ||
		typeof updated_by !== "string"
	) {
		throw new RecoveryConflict("credential-version-conflict", key);
	}
	return { generation, modified_at, updated_by };
}

// Same relation/context normalization as incremental LWW and startup healing.
function normalizeRecoveryRow(table: SyncedTableName, row: Record<string, unknown>) {
	if (table !== "memory_edges" || typeof row.relation !== "string") return row;
	const { changed, relation, context } = normalizeRelationValue(
		row.relation,
		typeof row.context === "string" ? row.context : null,
	);
	return changed ? { ...row, relation, context } : row;
}

function matchesValue(stored: unknown, expected: unknown): boolean {
	if (typeof stored !== "bigint") return stored === expected;
	const number = Number(stored);
	return Number.isSafeInteger(number) && number === expected;
}

function modifiedAt(row: Record<string, unknown>, key: string): string | null {
	if (row.modified_at === null || typeof row.modified_at === "string") return row.modified_at;
	throw new RecoveryConflict("invalid-row-image", key);
}

function imageValue(value: unknown, key: string) {
	try {
		return recoveryValue(value);
	} catch {
		throw new RecoveryConflict("invalid-row-image", key);
	}
}

function shouldApply(
	table: SyncedTableName,
	key: string,
	incoming: Record<string, unknown>,
	local: Record<string, unknown>,
	columns: string[],
	source: RecoverySource,
): boolean {
	if (table === "credentials") {
		const order = compareCredentialVersion(
			credentialVersion(incoming, key),
			credentialVersion(local, key),
		);
		if (order !== 0) return order > 0;
		if (columns.every((column) => matchesValue(local[column], incoming[column]))) return false;
		throw new RecoveryConflict("credential-version-conflict", key);
	}
	if (columns.every((column) => matchesValue(local[column], incoming[column]))) return false;
	// An incoming canonical image may heal its otherwise identical local legacy
	// copy without changing the logical winner, even on an equal-version spoke page.
	const normalizedLocal = normalizeRecoveryRow(table, local);
	if (
		normalizedLocal !== local &&
		columns.every((column) => matchesValue(normalizedLocal[column], incoming[column]))
	)
		return true;
	const remoteVersion = modifiedAt(incoming, key);
	const localVersion = modifiedAt(local, key);
	if (TABLE_REDUCER_MAP[table] === "append-only" && remoteVersion === null) {
		// The append-only reducer inserts a versionless image only if absent. Two
		// different originals cannot converge by retrying, so report the blocker.
		if (localVersion === null) throw new RecoveryConflict("append-only-conflict", key);
		return false;
	}
	if (remoteVersion !== localVersion) {
		return localVersion === null || (remoteVersion !== null && remoteVersion > localVersion);
	}
	const remoteDeleted = incoming.deleted === 1;
	const localDeleted = imageValue(local.deleted, key) === 1;
	return remoteDeleted !== localDeleted ? remoteDeleted : source.role === "hub";
}

function prepareMergeTable(db: Database, page: RecoveryPage) {
	try {
		const prepared = prepareRecoveryTable(db, page.table);
		const { columns } = prepared;
		if (
			columns.length !== page.columns.length ||
			!columns.every((column, i) => column === page.columns[i])
		) {
			throw new RecoveryConflict("schema-mismatch", "");
		}
		return prepared;
	} catch (error) {
		if (error instanceof RecoverySchemaMismatch) throw new RecoveryConflict("schema-mismatch", "");
		throw error;
	}
}

function rethrowRowWrite(error: unknown, key: string): never {
	if (error instanceof SQLiteError) {
		if ((error.errno & 0xff) === 19) throw new RecoveryConflict("row-constraint-conflict", key);
		if (error.code === "SQLITE_MISMATCH") throw new RecoveryConflict("invalid-row-image", key);
	}
	throw error;
}

function recordConflict(
	db: Database,
	source: RecoverySource,
	table: SyncedTableName,
	key: string | null,
	reason: ConflictReason,
): void {
	try {
		recordSyncRecoveryConflict(db, source.siteId, table, key, reason);
	} catch {
		// A diagnostic storage failure must not mask the failed merge.
	}
}

/** Apply a local ordered scan, stopping at the first failed page. */
export async function mergeRecoveryState(
	reader: Database,
	receiver: Database,
	source: RecoverySource,
	options?: { pageSize?: number; signal?: AbortSignal },
): Promise<void> {
	try {
		for await (const { liveCoverage, page } of scanRecoveryStateForMerge(reader, options)) {
			applyRecoveryPage(receiver, page, source, liveCoverage);
		}
	} catch (error) {
		if (error instanceof InvalidRecoveryScanRow) {
			recordConflict(receiver, source, error.table, error.key, "invalid-row-image");
		}
		throw error;
	}
}

/** Apply one complete page or throw. A standalone page cannot certify coverage. */
export function mergeRecoveryPage(
	db: Database,
	page: RecoveryPage,
	source: RecoverySource,
	residentBytes?: number,
): void {
	applyRecoveryPage(db, page, source, undefined, residentBytes);
}

function applyRecoveryPage(
	db: Database,
	page: RecoveryPage,
	source: RecoverySource,
	coverage?: { through: string | undefined; complete: boolean },
	residentBytes?: number,
): void {
	if (db.inTransaction) throw new Error("Recovery merge needs its own transaction");
	const { table, rows } = page;
	if (rows.length > RECOVERY_PAGE_LIMIT) throw new Error("Invalid recovery merge page size");
	// #1112: once keyed task merging is on, a peer that does not write the keys is refused.
	if (refusesTaskRowKeylessPeer(db, source.siteId))
		throw new Error(taskRowKeysUpgradeRequired(source.siteId));
	const keyedTasks = table === "tasks" && isKeyedTaskMergeOn(db);
	let applied: string[];
	const merged: Array<{ hlc: string; tableName: SyncedTableName }> = [];
	try {
		applied = db
			.transaction(() => {
				const { pk, columns } = prepareMergeTable(db, page);
				const updates = columns
					.filter((column) => column !== pk)
					.map((column) => `${column} = excluded.${column}`)
					.join(", ");
				const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT(${pk}) DO UPDATE SET ${updates}`; // Outbox or snapshot provenance is recorded below in the same transaction.
				const hlcs: string[] = [];
				const keys: string[] = [];
				const resent = new Set<string>();
				for (const raw of rows) {
					const id = raw?.[pk];
					if (typeof id !== "string" || !Object.hasOwn(raw, pk))
						throw new RecoveryConflict("invalid-row-image", null);
					if (
						Object.keys(raw).length !== columns.length ||
						!columns.every((column) => Object.hasOwn(raw, column)) ||
						(table === "messages" && raw.role === "system") ||
						(raw.deleted !== 0 && raw.deleted !== 1 && raw.deleted !== null)
					)
						throw new RecoveryConflict("invalid-row-image", id);
					if (table === "credentials") credentialVersion(raw, id);
					const normalized = normalizeRecoveryRow(table, raw);
					const version = modifiedAt(normalized, id);
					let values = columns.map((column) => imageValue(normalized[column], id));
					let row = Object.fromEntries(columns.map((column, i) => [column, values[i]]));
					const charge =
						residentBytes === undefined
							? undefined
							: (bytes: number) => {
									if (bytes > residentBytes!) {
										throw new RecoveryResidentReadLimit(
											bytes > RECOVERY_TRANSFER_BODY_BYTES
												? "resident-row-too-large"
												: "resident-read-budget",
											id,
										);
									}
									residentBytes! -= bytes;
								};
					const local = readRecoveryRow(db, table, columns, id, charge);
					keys.push(id);
					// #1096: the earlier creation of a row wins whatever its modified_at. When ours
					// is earlier, the peer keeps its copy until it gets ours, so log ours once.
					const creation = local ? compareCreation(table, local, row) : 0;
					if (local && creation > 0) {
						if (!resent.has(id)) {
							resent.add(id);
							const own = Object.fromEntries(columns.map((c) => [c, imageValue(local[c], id)]));
							try {
								const hlc = createChangeLogEntry(db, table, id, getSiteId(db), own);
								merged.push({ hlc, tableName: table });
							} catch (error) {
								rethrowRowWrite(error, id);
							}
						}
						continue;
					}
					// Exactly one side redacted (#914): store this host's own merged row.
					let redaction =
						local && hasPermanentRedaction(table)
							? mergeRedaction(
									table,
									Object.fromEntries(columns.map((c) => [c, imageValue(local[c], id)])),
									row,
								)
							: undefined;
					if (redaction === null) continue;
					if (keyedTasks && creation === 0) {
						// Keyed task merging (#1112): each column group from the copy whose key is greater.
						let keyed: Record<string, unknown> | null;
						try {
							keyed = local
								? mergeStoredTaskCopy(
										Object.fromEntries(columns.map((c) => [c, imageValue(local[c], id)])),
										row,
									)
								: canonicalTaskCopy(row);
						} catch {
							throw new RecoveryConflict("invalid-row-image", id);
						}
						if (!keyed) continue;
						const image = keyed;
						values = columns.map((column) => imageValue(image[column], id));
						row = Object.fromEntries(columns.map((column, i) => [column, values[i]]));
					} else if (
						!redaction &&
						local &&
						creation === 0 &&
						!shouldApply(table, id, row, local, columns, source)
					)
						continue;
					if (table === "threads") redaction = withoutOutdatedSummary(db, row) ?? undefined;
					if (redaction) {
						const replacement = redaction;
						values = columns.map((column) => imageValue(replacement[column], id));
						row = Object.fromEntries(columns.map((column, i) => [column, values[i]]));
					}
					try {
						const result = db.run(sql, values);
						if (result.changes !== 1) throw new RecoveryConflict("row-constraint-conflict", id);
					} catch (error) {
						// The upsert handles the primary key; only row UNIQUE errors are name collisions.
						if (error instanceof SQLiteError && error.code === "SQLITE_CONSTRAINT_UNIQUE") {
							throw new RecoveryConflict("secondary-unique-conflict", id);
						}
						rethrowRowWrite(error, id);
					}
					const stored = readRecoveryRow(db, table, columns, id);
					if (!stored || !columns.every((column, i) => matchesValue(stored[column], values[i]))) {
						throw new RecoveryConflict("row-constraint-conflict", id);
					}
					try {
						if (redaction) {
							const hlc = createChangeLogEntry(db, table, id, getSiteId(db), row);
							merged.push({ hlc, tableName: table });
						} else if (source.role === "spoke") {
							hlcs.push(createChangeLogEntry(db, table, id, source.siteId, row));
						} else {
							db.run(
								`INSERT INTO snapshot_applied_rows (table_name, row_id, modified_at) VALUES (?, ?, ?)
							ON CONFLICT(table_name, row_id) DO UPDATE SET modified_at = excluded.modified_at`,
								[table, id, version],
							);
						}
					} catch (error) {
						rethrowRowWrite(error, id);
					}
					const dropped = table === "messages" ? dropOutdatedSummary(db, row) : null;
					if (dropped) merged.push(dropped);
				}
				clearSyncRecoveryPageConflicts(db, source.siteId, table, keys, coverage);
				return hlcs;
			})
			.immediate();
	} catch (error) {
		if (error instanceof RecoveryConflict || error instanceof RecoveryResidentReadLimit) {
			recordConflict(db, source, table, error.key, error.reason);
		}
		throw error;
	}
	// The page is committed, so a failing listener must not report it as failed.
	const announce = (notify: () => void) => {
		try {
			notify();
		} catch {
			// The entry stays in change_log and is sent on the next drain.
		}
	};
	for (const entry of merged)
		announce(() => notifyChangeLogWritten(db, { ...entry, siteId: getSiteId(db) }));
	if (source.role === "spoke") {
		const { eventBus, siteId } = source;
		for (const hlc of applied)
			announce(() => eventBus?.emit("changelog:written", { hlc, tableName: table, siteId }));
		// #1112: the hub (receiving from a spoke) may now see every live host write the keys.
		if (table === "hosts") announce(() => switchOnKeyedTaskMerge(db, getSiteId(db)));
	}
}
