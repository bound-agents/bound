import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import {
	CONSISTENCY_TABLES,
	prepareRecoveryTable,
	RECOVERY_PAGE_BYTES,
	RECOVERY_PAGE_LIMIT,
	RecoverySchemaMismatch,
	readRecoveryRowPage,
	readRecoveryVerificationCell,
	readRecoveryVerificationPage,
	readRecoveryVerificationRange,
	setSyncRecoveryVerificationFailure,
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

const MAX_VERIFICATION_MS = 120_000;
const BASE_VERIFICATION_MS = 10_000;
// Budget for the typed digest walk, not just sequential disk throughput.
const VERIFICATION_BYTES_PER_MS = (8 * 1024 * 1024) / 1000;
const VERIFICATION_RETRY_PAUSE_MS = 250;
const activeVerifications = new Set<string>();
const verificationReleasedAt = new Map<string, number>();
const DIGEST_VERSION = "recovery-v2";
const keyDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface VerificationOptions extends ScanOptions {
	rangeBytes?: number;
	timeoutMs?: number;
	peerSiteId?: string;
	/** The digest version selected by both peers, once an exchange exists. */
	digestVersion?: string;
}

interface RecoveryVerification {
	digest: string;
	history: {
		latestRetainedHlc: string | null;
		gap: ({ peerSiteId: string } & NonNullable<ReturnType<typeof getRecoveryObligation>>) | null;
	};
}

class VerificationDeadlineExceeded extends Error {}
class UnsupportedVerificationVersion extends Error {}

function updateVerificationStatus(
	path: string,
	peerSiteId: string | undefined,
	reason: Parameters<typeof setSyncRecoveryVerificationFailure>[2],
) {
	if (peerSiteId === undefined) return;
	try {
		// The private snapshot connection is already closed. Don't wait on another writer.
		using db = new Database(path, { readwrite: true });
		db.exec("PRAGMA busy_timeout = 0");
		setSyncRecoveryVerificationFailure(db, peerSiteId, reason);
	} catch {
		// Missing/locked/unwritable diagnostic storage must not replace the result.
	}
}

/** Proves the state of one WAL read view, not delivery or authority to acknowledge an HLC. */
export async function verifyRecoveryState(
	path: string,
	options: VerificationOptions = {},
): Promise<RecoveryVerification> {
	const filename = realpathSync(path);
	if (activeVerifications.has(filename)) throw new Error("Recovery verification already running");
	activeVerifications.add(filename);
	try {
		const remaining = (verificationReleasedAt.get(filename) ?? 0) - performance.now();
		if (remaining > 0) await Bun.sleep(remaining);
		options.signal?.throwIfAborted();
		if (options.digestVersion !== undefined && options.digestVersion !== DIGEST_VERSION) {
			throw new UnsupportedVerificationVersion("Unsupported recovery digest version");
		}
		const proof = await verifyRecoverySnapshot(filename, options);
		updateVerificationStatus(filename, options.peerSiteId, null);
		return proof;
	} catch (error) {
		const reason =
			error instanceof VerificationDeadlineExceeded
				? "deadline-exceeded"
				: options.signal?.aborted
					? "cancelled"
					: error instanceof RecoverySchemaMismatch
						? "schema-mismatch"
						: error instanceof InvalidRecoveryScanRow
							? "invalid-row-image"
							: error instanceof UnsupportedVerificationVersion
								? "unsupported-digest-version"
								: "read-failed";
		updateVerificationStatus(filename, options.peerSiteId, reason);
		throw error;
	} finally {
		const ready = performance.now() + VERIFICATION_RETRY_PAUSE_MS;
		verificationReleasedAt.set(filename, ready);
		setTimeout(() => {
			if (verificationReleasedAt.get(filename) === ready) verificationReleasedAt.delete(filename);
		}, VERIFICATION_RETRY_PAUSE_MS).unref();
		activeVerifications.delete(filename);
	}
}

async function verifyRecoverySnapshot(path: string, options: VerificationOptions) {
	const limit = options.pageSize ?? RECOVERY_PAGE_LIMIT;
	const bytes = options.pageBytes ?? RECOVERY_PAGE_BYTES;
	const rangeBytes = options.rangeBytes ?? RECOVERY_PAGE_BYTES;
	const timeoutMs = options.timeoutMs;
	if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > RECOVERY_PAGE_BYTES) {
		throw new Error("Invalid recovery verification page byte budget");
	}
	if (!Number.isSafeInteger(rangeBytes) || rangeBytes < 1 || rangeBytes > RECOVERY_PAGE_BYTES) {
		throw new Error("Invalid recovery verification range byte budget");
	}
	if (
		timeoutMs !== undefined &&
		(!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_VERIFICATION_MS)
	) {
		throw new Error("Invalid recovery verification timeout");
	}
	const started = performance.now();
	let deadline = started + (timeoutMs ?? MAX_VERIFICATION_MS);
	const check = () => {
		options.signal?.throwIfAborted();
		if (performance.now() >= deadline)
			throw new VerificationDeadlineExceeded("Recovery verification timed out");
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
	if (db.query<{ encoding: string }, []>("PRAGMA encoding").get()?.encoding !== "UTF-8") {
		throw new Error("Recovery verification requires a UTF-8 database");
	}
	if (timeoutMs === undefined) {
		const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
		const size = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
		deadline =
			started +
			Math.min(
				MAX_VERIFICATION_MS,
				BASE_VERIFICATION_MS + (pages * size) / VERIFICATION_BYTES_PER_MS,
			);
	}
	const peerSiteId = options.peerSiteId;
	const obligation = peerSiteId === undefined ? null : getRecoveryObligation(db, peerSiteId);
	const gap = obligation && peerSiteId !== undefined ? { peerSiteId, ...obligation } : null;
	const hasher = new CryptoHasher("sha256");
	hasher.update(`${DIGEST_VERSION}\n`);
	for (const table of CONSISTENCY_TABLES) {
		check();
		const { pk, columns } = prepareRecoveryTable(db, table);
		hasher.update(`${JSON.stringify(["table", table, columns])}\n`);
		let after: string | undefined;
		for (;;) {
			check();
			const { rows, complete, oversizedKey } = readRecoveryVerificationPage(
				db,
				table,
				columns,
				after,
				limit,
				bytes,
			);
			if (oversizedKey !== undefined) {
				await hashOversizedRow(db, table, pk, columns, oversizedKey, rangeBytes, hasher, check);
				after = oversizedKey;
			}
			for (const row of rows) {
				check();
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
			await yieldVerification(check);
			if (complete) break;
		}
	}
	// Disposing the private connection releases the read transaction on every exit.
	return {
		digest: `${DIGEST_VERSION}:${hasher.digest("hex")}`,
		history: { latestRetainedHlc, gap },
	};
}

async function yieldVerification(check: () => void) {
	await new Promise<void>((resolve) => setImmediate(resolve));
	check();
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

async function hashOversizedRow(
	db: Database,
	table: SyncedTableName,
	pk: string,
	columns: string[],
	key: string,
	rangeBytes: number,
	hasher: CryptoHasher,
	check: () => void,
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
		check();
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
			check();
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
			await yieldVerification(check);
		}
	}
}
