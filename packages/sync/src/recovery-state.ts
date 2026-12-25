import type { Database } from "bun:sqlite";
import {
	CONSISTENCY_TABLES,
	prepareRecoveryTable,
	RECOVERY_PAGE_LIMIT,
	readRecoveryRowPage,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import { CryptoHasher } from "bun";

interface ScanOptions {
	pageSize?: number;
	signal?: AbortSignal;
}

interface TransferOptions extends ScanOptions {
	order?: "tombstones-first";
}

export interface RecoveryPage {
	table: SyncedTableName;
	columns: string[];
	rows: Array<Record<string, unknown>>;
}

/** Safe to propagate to the receiver; never carries a row image or cause. */
export class InvalidRecoveryScanRow extends Error {
	constructor(
		readonly table: SyncedTableName,
		readonly key: string | null,
	) {
		super("Recovery merge blocked: invalid-row-image");
	}
}

export function recoveryValue(value: unknown): string | number | null {
	if (value === null || typeof value === "string") return value;
	if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) return Number(value);
	if (typeof value === "number" && Number.isFinite(value)) return value;
	throw new Error("Unsupported recovery value");
}

/**
 * Verification must not accidentally describe a mixture of committed states.
 * total_changes covers this connection; data_version covers other connections.
 * Deliberately conservative: unrelated writes can also invalidate an attempt.
 */
function recoveryReadFence(db: Database): () => void {
	const version = db.query<{ data_version: number }, []>("PRAGMA data_version");
	const changes = db.query<{ changes: number }, []>("SELECT total_changes() AS changes");
	const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version");
	const check = () =>
		`${changes.get()?.changes}:${version.get()?.data_version}:${schema.get()?.schema_version}`;
	if (db.inTransaction)
		throw new Error("Recovery scan requires a connection outside a transaction");
	const start = check();
	return () => {
		if (db.inTransaction || check() !== start)
			throw new Error("Recovery state changed during scan");
	};
}

export async function* readRecoveryState(
	db: Database,
	options: TransferOptions = {},
): AsyncGenerator<RecoveryPage> {
	for await (const { page } of scanRecoveryState(db, options)) yield page;
}

/** Merge-only coverage derives from the local reader, never from a standalone page. */
export function scanRecoveryStateForMerge(db: Database, options?: ScanOptions) {
	return scanRecoveryState(db, { ...options, order: "tombstones-first" });
}

async function* scanRecoveryState(db: Database, options: TransferOptions) {
	const check = recoveryReadFence(db);
	const limit = options.pageSize ?? RECOVERY_PAGE_LIMIT;
	const phases = options.order === "tombstones-first" ? ["deleted", "live"] : ["all"];
	for (const phase of phases) {
		for (const table of CONSISTENCY_TABLES) {
			options.signal?.throwIfAborted();
			check();
			const { pk, columns } = prepareRecoveryTable(db, table);
			let after: string | undefined;
			for (;;) {
				options.signal?.throwIfAborted();
				check();
				const rows = readRecoveryRowPage(db, table, columns, after, limit);
				check();
				const syncable: RecoveryPage["rows"] = [];
				for (const row of rows) {
					const key = row[pk];
					if (typeof key !== "string") throw new InvalidRecoveryScanRow(table, null);
					after = key;
					if (table === "messages" && row.role === "system") continue;
					try {
						if (phase !== "all" && (recoveryValue(row.deleted) === 1) !== (phase === "deleted"))
							continue;
						syncable.push(
							Object.fromEntries(columns.map((column) => [column, recoveryValue(row[column])])),
						);
					} catch {
						throw new InvalidRecoveryScanRow(table, key);
					}
				}
				yield {
					page: { table, columns, rows: syncable } satisfies RecoveryPage,
					// Coverage is from the raw scan, not the live rows left after filtering.
					liveCoverage:
						phase === "live" ? { through: after, complete: rows.length < limit } : undefined,
				};
				await new Promise<void>((resolve) => setImmediate(resolve));
				options.signal?.throwIfAborted();
				check();
				if (rows.length < limit) break;
			}
		}
	}
}

/** Compare whole schema and state, not a legacy digest or the number of successful applies. */
export async function verifyRecoveryState(db: Database, options?: ScanOptions): Promise<string> {
	const hasher = new CryptoHasher("sha256");
	let previousTable: SyncedTableName | undefined;
	for await (const { table, columns, rows } of readRecoveryState(db, {
		pageSize: options?.pageSize,
		signal: options?.signal,
	})) {
		if (previousTable !== table) {
			hasher.update(`${JSON.stringify(["table", table, columns])}\n`);
			previousTable = table;
		}
		for (const row of rows) {
			hasher.update(`${JSON.stringify(["row", columns.map((column) => row[column])])}\n`);
		}
	}
	return `recovery-v1:${hasher.digest("hex")}`;
}
