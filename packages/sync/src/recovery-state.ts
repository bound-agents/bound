import { Database } from "bun:sqlite";
import {
	CONSISTENCY_TABLES,
	getChangeLogHlcFloor,
	prepareRecoveryTable,
	RECOVERY_PAGE_BYTES,
	RECOVERY_PAGE_LIMIT,
	readRecoveryRowPage,
	readRecoveryVerificationCell,
	readRecoveryVerificationPage,
	readRecoveryVerificationRange,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import { CryptoHasher } from "bun";
import { getRecoveryObligation } from "./recovery-obligation.js";

interface ScanOptions {
	pageSize?: number;
	pageBytes?: number;
	signal?: AbortSignal;
}

interface TransferOptions extends ScanOptions {
	order?: "tombstones-first";
}

export interface RecoveryPage {
	table: SyncedTableName;
	columns: string[];
	rows: Array<Record<string, unknown>>;
	/** One complete local row; future wire callers must chunk before sending. */
	oversized?: true;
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
				const { rows, complete, oversized } = readRecoveryRowPage(
					db,
					table,
					columns,
					after,
					limit,
					options.pageBytes,
				);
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
					page: {
						table,
						columns,
						rows: syncable,
						...(oversized && syncable.length ? { oversized: true as const } : {}),
					} satisfies RecoveryPage,
					// Coverage is from the raw scan, not the live rows left after filtering.
					liveCoverage: phase === "live" ? { through: after, complete } : undefined,
				};
				await new Promise<void>((resolve) => setImmediate(resolve));
				options.signal?.throwIfAborted();
				check();
				if (complete) break;
			}
		}
	}
}

export const MAX_VERIFICATION_MS = 120_000;
export const DIGEST_VERSION = "recovery-v2";
export const BASE_VERIFICATION_MS = 10_000;
const VERIFICATION_BYTES_PER_MS = (8 * 1024 * 1024) / 1000;
const keyDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface SnapshotOptions {
	pageSize?: number;
	pageBytes?: number;
	rangeBytes?: number;
	peerSiteId?: string;
}

export interface RecoveryVerification {
	digest: string;
	history: {
		latestRetainedHlc: string | null;
		hlcFloor: string | null;
		gap: ({ peerSiteId: string } & NonNullable<ReturnType<typeof getRecoveryObligation>>) | null;
	};
}

/** Only the worker (or an in-process test oracle) may call this synchronous SQLite walk. */
export function verifyRecoverySnapshot(
	path: string,
	options: SnapshotOptions,
	onBudget?: (ms: number) => void,
): RecoveryVerification {
	const limit = options.pageSize ?? RECOVERY_PAGE_LIMIT;
	const bytes = options.pageBytes ?? RECOVERY_PAGE_BYTES;
	const rangeBytes = options.rangeBytes ?? RECOVERY_PAGE_BYTES;
	if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > RECOVERY_PAGE_BYTES) {
		throw new Error("Invalid recovery verification page byte budget");
	}
	if (!Number.isSafeInteger(rangeBytes) || rangeBytes < 1 || rangeBytes > RECOVERY_PAGE_BYTES) {
		throw new Error("Invalid recovery verification range byte budget");
	}
	using db = new Database(path, { readonly: true });
	db.exec("PRAGMA busy_timeout = 0");
	if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
		throw new InvalidVerificationDatabase("wal");
	}
	if (db.query<{ encoding: string }, []>("PRAGMA encoding").get()?.encoding !== "UTF-8") {
		throw new InvalidVerificationDatabase("encoding");
	}
	db.exec("BEGIN");
	// Read page metadata first so the parent can arm the size-aware budget before
	// running any potentially long query. The tip, gap and digest share this view.
	const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
	const size = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
	onBudget?.(
		Math.min(
			MAX_VERIFICATION_MS,
			BASE_VERIFICATION_MS + (pages * size) / VERIFICATION_BYTES_PER_MS,
		),
	);
	const latestRetainedHlc =
		db.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1").get()
			?.hlc ?? null;
	const peerSiteId = options.peerSiteId;
	const obligation = peerSiteId === undefined ? null : getRecoveryObligation(db, peerSiteId);
	const gap = obligation && peerSiteId !== undefined ? { peerSiteId, ...obligation } : null;
	const hlcFloor = getChangeLogHlcFloor(db);
	const hasher = new CryptoHasher("sha256");
	hasher.update(`${DIGEST_VERSION}\n`);
	for (const table of CONSISTENCY_TABLES) {
		const { pk, columns } = prepareRecoveryTable(db, table);
		hasher.update(`${JSON.stringify(["table", table, columns])}\n`);
		let after: string | undefined;
		for (;;) {
			const { rows, complete, oversizedKey } = readRecoveryVerificationPage(
				db,
				table,
				columns,
				after,
				limit,
				bytes,
			);
			if (oversizedKey !== undefined) {
				hashOversizedRow(db, table, pk, columns, oversizedKey, rangeBytes, hasher);
				after = oversizedKey;
			}
			for (const row of rows) {
				const key = row[pk];
				if (!(key instanceof Uint8Array)) throw new InvalidRecoveryScanRow(table, null);
				after = keyDecoder.decode(key);
				if (
					table === "messages" &&
					row.role instanceof Uint8Array &&
					keyDecoder.decode(row.role) === "system"
				)
					continue;
				hasher.update("r");
				for (const column of columns) hashVerificationValue(hasher, table, row[column]);
			}
			if (complete) break;
		}
	}
	// Disposing the private connection releases the read transaction on every exit.
	return {
		digest: `${DIGEST_VERSION}:${hasher.digest("hex")}`,
		history: { latestRetainedHlc, hlcFloor, gap },
	};
}

export class InvalidVerificationDatabase extends Error {
	constructor(readonly kind: "wal" | "encoding") {
		super(`Invalid recovery verification database: ${kind}`);
	}
}

function hashVerificationValue(hasher: CryptoHasher, table: SyncedTableName, value: unknown) {
	if (value instanceof Uint8Array) {
		hasher.update(`s${value.byteLength}:`);
		hasher.update(value);
		return;
	}
	if (value === null) {
		hasher.update("z");
		return;
	}
	const scalar =
		typeof value === "bigint" && Number.isSafeInteger(Number(value)) ? Number(value) : value;
	if (typeof scalar !== "number" || !Number.isFinite(scalar))
		throw new InvalidRecoveryScanRow(table, null);
	hasher.update(`n${JSON.stringify(scalar)};`);
}

function hashOversizedRow(
	db: Database,
	table: SyncedTableName,
	pk: string,
	columns: string[],
	key: string,
	rangeBytes: number,
	hasher: CryptoHasher,
) {
	if (table === "messages") {
		const role = readRecoveryVerificationCell(db, table, key, "role");
		if (
			role.type === "text" &&
			role.value === 6n &&
			keyDecoder.decode(readRecoveryVerificationRange(db, table, key, "role", 0, 6)) === "system"
		)
			return;
	}
	hasher.update("r");
	for (const column of columns) {
		const cell = readRecoveryVerificationCell(db, table, key, column);
		if ((column === pk && cell.type !== "text") || cell.type === "blob")
			throw new InvalidRecoveryScanRow(table, null);
		if (cell.type !== "text") {
			hashVerificationValue(hasher, table, cell.value);
			continue;
		}
		const length = Number(cell.value);
		hasher.update(`s${length}:`);
		for (let offset = 0; offset < length; offset += rangeBytes) {
			hasher.update(
				readRecoveryVerificationRange(
					db,
					table,
					key,
					column,
					offset,
					Math.min(rangeBytes, length - offset),
				),
			);
		}
	}
}
