import { resolve } from "node:path";
import {
	createChangeLogEntry,
	findLatestChangeLogRowAtOrBefore,
	getSiteId,
	isStoredRowRedacted,
	listChangeLogRowsAffectedAfter,
	validateColumnName,
	withoutOutdatedSummary,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import { openBoundDB } from "../lib/db";

const APPEND_ONLY_TABLES = new Set(["messages"]);

/** Now, or 1 ms past `stamp` when the clock is behind it. */
function newerThan(stamp: string | null): string {
	const now = Date.now();
	const after = stamp ? Date.parse(stamp) + 1 : Number.NaN;
	return new Date(Number.isFinite(after) && after > now ? after : now).toISOString();
}
export interface RestoreArgs {
	before: string;
	preview?: boolean;
	tables?: string[];
	configDir?: string;
}
interface ChangeLogRow {
	table_name: string;
	row_id: string;
	timestamp: string;
	row_data: string;
}
interface AffectedRow {
	table_name: string;
	row_id: string;
}
export async function runRestore(args: RestoreArgs): Promise<void> {
	const configDir = args.configDir || "data";
	const _dbPath = resolve(configDir, "bound.db");
	console.log(`Point-in-time recovery before: ${args.before}`);
	if (args.preview) {
		console.log("PREVIEW MODE - No changes will be made\n");
	}
	try {
		const db = openBoundDB(configDir);
		const safeTimestamp = new Date(args.before);
		if (Number.isNaN(safeTimestamp.getTime())) {
			throw new Error(
				`Invalid timestamp format: "${args.before}". Use ISO 8601 (e.g., 2024-01-01T12:00:00Z).`,
			);
		}
		const safeIso = safeTimestamp.toISOString();
		console.log(`Restoring to state before: ${safeIso}\n`);
		// Step 1: Find all unique (table_name, row_id) pairs that have ANY
		// change_log entry AFTER the safe timestamp.
		const affectedRows = listChangeLogRowsAffectedAfter(db, safeIso) as AffectedRow[];
		// Filter by --tables if provided, and skip append-only tables
		const tableFilter = args.tables && args.tables.length > 0 ? new Set(args.tables) : null;
		const candidates = affectedRows.filter((r) => {
			if (APPEND_ONLY_TABLES.has(r.table_name)) {
				return false;
			}
			if (tableFilter && !tableFilter.has(r.table_name)) {
				return false;
			}
			return true;
		});
		if (candidates.length === 0) {
			console.log("No restorable rows affected after the given timestamp.");
			db.close();
			return;
		}
		console.log(`Found ${candidates.length} affected row(s) across tables.\n`);
		// Read the site_id from host_meta for change_log entries
		const siteId = getSiteId(db);
		if (siteId === "unknown") {
			console.log("Warning: unable to read site_id, using fallback.");
		}
		let restoredCount = 0;
		let tombstonedCount = 0;
		const processRows = () => {
			for (const { table_name, row_id } of candidates) {
				// Validate table name to prevent SQL injection
				try {
					validateColumnName(table_name);
				} catch (error) {
					throw new Error(
						`Invalid table name in change_log: ${table_name}. ${error instanceof Error ? error.message : ""}`,
					);
				}

				// The change log still holds the text from before a redaction (#914).
				if (isStoredRowRedacted(db, table_name as SyncedTableName, row_id)) {
					console.log(`  SKIP ${table_name}.${row_id} (redacted)`);
					continue;
				}

				// Step 2a: Find the latest change_log entry at or before the safe timestamp
				const priorEntry = findLatestChangeLogRowAtOrBefore(
					db,
					table_name,
					row_id,
					safeIso,
				) as ChangeLogRow | null;
				if (priorEntry) {
					// Row existed before safe timestamp — restore to that state
					let rowData: Record<string, unknown>;
					try {
						rowData = JSON.parse(priorEntry.row_data) as Record<string, unknown>;
					} catch {
						console.warn(
							`Skipping row ${table_name}.${row_id}: corrupted row_data JSON at ${priorEntry.timestamp}`,
						);
						continue;
					}
					// Its summary may repeat text redacted since (#914).
					if (table_name === "threads") rowData = withoutOutdatedSummary(db, rowData) ?? rowData;
					// Peers keep the newer image of a row, so a restore carrying the old
					// modified_at would lose to the edit it undoes (#888).
					if ("modified_at" in rowData && !args.preview) {
						const current = db
							// Raw read justification: restore reads a runtime-selected, validated table snapshot.
							.query(`SELECT modified_at FROM ${table_name} WHERE id = ?`)
							.get(row_id) as { modified_at: string | null } | null;
						rowData.modified_at = newerThan(current?.modified_at ?? null);
					}

					// Validate all column names to prevent SQL injection
					const columns = Object.keys(rowData);
					try {
						columns.forEach(validateColumnName);
					} catch (error) {
						throw new Error(
							`Invalid column name in row ${table_name}.${row_id}: ${error instanceof Error ? error.message : ""}`,
						);
					}

					if (args.preview) {
						console.log(`  RESTORE ${table_name}.${row_id} -> snapshot at ${priorEntry.timestamp}`);
					} else {
						const placeholders = columns.map(() => "?").join(", ");
						const updateClause = columns
							.filter((c) => c !== "id")
							.map((c) => `${c} = excluded.${c}`)
							.join(", ");
						const values = columns.map((c) => {
							const v = rowData[c];
							return v === null || v === undefined ? null : v;
						});
						// Raw read justification: this call is a validated dynamic-table restore write, not a read.
						db.query(
							`INSERT INTO ${table_name} (${columns.join(", ")})
							VALUES (${placeholders})
							ON CONFLICT(id) DO UPDATE SET ${updateClause}`,
						).run(...(values as Array<string | number | null>));
						// Write change_log entry for outbox compliance
						createChangeLogEntry(db, table_name as SyncedTableName, row_id, siteId, rowData);
					}
					restoredCount++;
				} else {
					// Row was created after the safe timestamp — tombstone it
					if (args.preview) {
						console.log(`  TOMBSTONE ${table_name}.${row_id} (created after safe timestamp)`);
					} else {
						const now = new Date().toISOString();
						// Raw read justification: this call is a validated dynamic-table tombstone write, not a read.
						db.query(`UPDATE ${table_name} SET deleted = 1, modified_at = ? WHERE id = ?`).run(
							now,
							row_id,
						);
						// Fetch updated row for change_log snapshot
						const deletedRow = db
							// Raw read justification: restore reads a runtime-selected, validated table snapshot.
							.query(`SELECT * FROM ${table_name} WHERE id = ?`)
							.get(row_id) as Record<string, unknown> | null;
						if (deletedRow) {
							createChangeLogEntry(db, table_name as SyncedTableName, row_id, siteId, deletedRow);
						}
					}
					tombstonedCount++;
				}
			}
		};
		if (args.preview) {
			processRows();
			console.log(
				`\nPreview summary: ${restoredCount} would restore, ${tombstonedCount} would tombstone.`,
			);
			console.log("Run without --preview to execute.");
		} else {
			db.exec("BEGIN IMMEDIATE");
			try {
				processRows();
				db.exec("COMMIT");
			} catch (txError) {
				db.exec("ROLLBACK");
				throw txError;
			}
			console.log(`Restore completed: ${restoredCount} restored, ${tombstonedCount} tombstoned.`);
		}
		db.close();
	} catch (error) {
		console.error("Restore failed:", error);
		// Re-throw for testing; process exit is done by caller in production
		throw error;
	}
}
