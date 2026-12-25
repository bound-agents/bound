import { Database } from "bun:sqlite";
import {
	CONSISTENCY_TABLES,
	prepareRecoveryTable,
	RECOVERY_PAGE_LIMIT,
	readRecoveryRowPage,
	readRecoveryVerificationPage,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import { CryptoHasher } from "bun";
import { getRecoveryObligation } from "./recovery-obligation.js";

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

// The transfer/merge reader does not hold a snapshot across consumer work. Reject
// intervening writes rather than trusting a mixed view for merge coverage.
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

const MAX_VERIFICATION_MS = 10_000;
const MAX_VERIFICATION_PAGE_BYTES = 4 * 1024 * 1024;

interface VerificationOptions extends ScanOptions {
	pageBytes?: number;
	timeoutMs?: number;
	peerSiteId?: string;
}

interface RecoveryVerification {
	digest: string;
	history: {
		latestRetainedHlc: string | null;
		gap: ({ peerSiteId: string } & NonNullable<ReturnType<typeof getRecoveryObligation>>) | null;
	};
}

/** Proves the state of one WAL read view, not delivery or authority to acknowledge an HLC. */
export async function verifyRecoveryState(
	path: string,
	options: VerificationOptions = {},
): Promise<RecoveryVerification> {
	const limit = options.pageSize ?? RECOVERY_PAGE_LIMIT;
	const bytes = options.pageBytes ?? MAX_VERIFICATION_PAGE_BYTES;
	const timeoutMs = options.timeoutMs ?? MAX_VERIFICATION_MS;
	if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_VERIFICATION_PAGE_BYTES) {
		throw new Error("Invalid recovery verification page byte budget");
	}
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_VERIFICATION_MS) {
		throw new Error("Invalid recovery verification timeout");
	}
	const deadline = performance.now() + timeoutMs;
	const check = () => {
		options.signal?.throwIfAborted();
		if (performance.now() >= deadline) throw new Error("Recovery verification timed out");
	};
	check();
	using db = new Database(path, { readonly: true });
	db.exec("PRAGMA busy_timeout = 0");
	db.exec("BEGIN");
	// The first SELECT pins the snapshot. Its retained tip and the optional gap
	// must be read from that same view, never from the writer before/after it.
	const latestRetainedHlc =
		db.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1").get()
			?.hlc ?? null;
	if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
		throw new Error("Recovery verification requires a file-backed WAL database");
	}
	const peerSiteId = options.peerSiteId;
	const obligation = peerSiteId === undefined ? null : getRecoveryObligation(db, peerSiteId);
	const gap = obligation && peerSiteId !== undefined ? { peerSiteId, ...obligation } : null;
	const hasher = new CryptoHasher("sha256");
	for (const table of CONSISTENCY_TABLES) {
		check();
		const { pk, columns } = prepareRecoveryTable(db, table);
		hasher.update(`${JSON.stringify(["table", table, columns])}\n`);
		let after: string | undefined;
		for (;;) {
			check();
			const { rows, complete } = readRecoveryVerificationPage(
				db,
				table,
				columns,
				after,
				limit,
				bytes,
			);
			for (const row of rows) {
				check();
				const key = row[pk];
				if (typeof key !== "string") throw new InvalidRecoveryScanRow(table, null);
				after = key;
				if (table === "messages" && row.role === "system") continue;
				let values: Array<string | number | null>;
				try {
					values = columns.map((column) => recoveryValue(row[column]));
				} catch {
					throw new InvalidRecoveryScanRow(table, key);
				}
				hasher.update(`${JSON.stringify(["row", values])}\n`);
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
			check();
			if (complete) break;
		}
	}
	// Disposing the private connection releases the read transaction on every exit.
	return { digest: `recovery-v1:${hasher.digest("hex")}`, history: { latestRetainedHlc, gap } };
}
