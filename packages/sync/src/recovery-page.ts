import type { Database } from "bun:sqlite";
import {
	BOUND_TABLE_COLUMNS,
	CONSISTENCY_TABLES,
	getPkColumn,
	prepareRecoveryTable,
	RECOVERY_PAGE_LIMIT,
	RecoverySchemaMismatch,
	readRecoveryRowPage,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import { mergeRecoveryPage } from "./recovery-merge.js";
import {
	getRecoveryObligation,
	type RecoveryObligation,
	sameRecoveryGap,
} from "./recovery-obligation.js";
import { RECOVERY_TRANSFER_BODY_BYTES as PAGE_BYTES } from "./recovery-page-wire.js";
import { type RecoveryPage, recoveryValue } from "./recovery-state.js";

const KEY_BYTES = 4096;

type Phase = "deleted" | "live";
export interface RecoveryPagePosition {
	phase: Phase;
	table: SyncedTableName;
	/** A raw anchor is hub-local and may represent a filtered, non-wireable key. */
	after: string | Uint8Array | null;
}

interface TransferPage extends Omit<RecoveryPage, "oversized"> {
	phase: Phase;
	/** The table's current pass ended; not an acknowledgement or a coverage claim. */
	complete: boolean;
}

type ReadResult =
	| { status: "page"; page: TransferPage; next: RecoveryPagePosition | null }
	| {
			status:
				"stale-gap" | "not-admitted" | "row-too-large" | "invalid-row-image" | "schema-mismatch";
	  };

export function firstRecoveryPage(): RecoveryPagePosition {
	return { phase: "deleted", table: CONSISTENCY_TABLES[0], after: null };
}

function nextTable({ phase, table }: RecoveryPagePosition): RecoveryPagePosition | null {
	const next = CONSISTENCY_TABLES[CONSISTENCY_TABLES.indexOf(table) + 1];
	if (next) return { phase, table: next, after: null };
	return phase === "deleted" ? { phase: "live", table: CONSISTENCY_TABLES[0], after: null } : null;
}

class InvalidTransferPage extends Error {}

function invalid(): never {
	throw new InvalidTransferPage("Invalid recovery transfer page");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyBytes(key: unknown): Buffer {
	if (typeof key !== "string" || key.length > KEY_BYTES) invalid();
	const bytes = Buffer.from(key);
	if (bytes.length > KEY_BYTES || bytes.toString() !== key) invalid();
	return bytes;
}

function checkPosition(position: RecoveryPagePosition) {
	if (!CONSISTENCY_TABLES.includes(position.table)) invalid();
	if (position.phase !== "deleted" && position.phase !== "live") invalid();
	return position.after === null ? null : keyBytes(position.after);
}

function schema(db: Database, table: SyncedTableName) {
	const spec: Readonly<Record<string, string>> = BOUND_TABLE_COLUMNS[table];
	const columns = Object.keys(spec)
		.filter((name) => table !== "semantic_memory" || name !== "last_accessed_at")
		.sort();
	const prepared = prepareRecoveryTable(db, table);
	if (
		prepared.columns.length !== columns.length ||
		!columns.every((c, i) => c === prepared.columns[i])
	) {
		throw new RecoverySchemaMismatch(table);
	}
	return { pk: getPkColumn(table), columns, spec };
}

function usableValue(kind: string, value: unknown): boolean {
	if (value === null) return kind.endsWith("?");
	if (kind.startsWith("text")) {
		return typeof value === "string" && value.length <= PAGE_BYTES && !/\p{Surrogate}/u.test(value);
	}
	if (kind.startsWith("integer")) return Number.isSafeInteger(value);
	return typeof value === "number" && Number.isFinite(value) && kind.startsWith("real");
}

function rowKey(
	row: unknown,
	table: RecoveryPagePosition["table"],
	phase: Phase,
	shape: ReturnType<typeof schema>,
) {
	const { pk, columns, spec } = shape;
	if (
		!isRecord(row) ||
		Object.keys(row).length !== columns.length ||
		!columns.every((c) => Object.hasOwn(row, c) && usableValue(spec[c], row[c])) ||
		(row.deleted !== null && row.deleted !== 0 && row.deleted !== 1) ||
		(row.deleted === 1) !== (phase === "deleted") ||
		(table === "messages" && row.role === "system") ||
		(table === "credentials" && (row.generation as number) < 1)
	)
		invalid();
	return keyBytes(row[pk]);
}

function pageValue(value: unknown): string | number | null {
	// The SQL projection returns every TEXT value as raw bytes. A JS string
	// here is the marker for an unsupported SQLite BLOB, not a row image.
	if (typeof value === "string") invalid();
	try {
		return value instanceof Uint8Array ? utf8.decode(value) : recoveryValue(value);
	} catch {
		return invalid();
	}
}

/** One short UTF-8 read view. Call off the daemon thread, with a server-owned position and admission. */
export function readRecoveryTransferPage(
	db: Database,
	peer: string,
	gap: RecoveryObligation,
	position: RecoveryPagePosition,
	admitsTable: (table: SyncedTableName) => boolean,
): ReadResult {
	const { table, phase, after } = position;
	if (!CONSISTENCY_TABLES.includes(table) || (phase !== "deleted" && phase !== "live")) invalid();
	const lastKey = typeof after === "string" ? keyBytes(after) : after;
	if (db.inTransaction) throw new Error("Recovery transfer needs its own read view");
	try {
		return db.transaction((): ReadResult => {
			if (!sameRecoveryGap(getRecoveryObligation(db, peer), gap)) return { status: "stale-gap" };
			if (!admitsTable(table)) return { status: "not-admitted" };
			return scanPage(db, position, lastKey);
		})();
	} catch (error) {
		if (error instanceof InvalidTransferPage) return { status: "invalid-row-image" };
		if (error instanceof RecoverySchemaMismatch) return { status: "schema-mismatch" };
		throw error;
	}
}

function scanPage(
	db: Database,
	position: RecoveryPagePosition,
	lastKey: Uint8Array | null,
): ReadResult {
	const { table, phase, after } = position;
	const shape = schema(db, table);
	const { pk, columns } = shape;
	const raw = readRecoveryRowPage(
		db,
		table,
		columns,
		after ?? undefined,
		RECOVERY_PAGE_LIMIT,
		PAGE_BYTES,
		phase,
	);
	if (raw.oversized) return { status: "row-too-large" };
	const page: TransferPage = { table, phase, columns, rows: [], complete: false };
	// `false` is one byte longer than `true`; budget the larger envelope.
	let bytes = Buffer.byteLength(JSON.stringify(page));
	let scanned = after;
	let fit = true;
	for (const candidate of raw.rows) {
		const key = candidate[pk];
		if (!(key instanceof Uint8Array) || (lastKey && Buffer.compare(lastKey, key) >= 0)) invalid();
		if (!(
			table === "messages" &&
			candidate.role instanceof Uint8Array &&
			Buffer.compare(candidate.role, SYSTEM_ROLE) === 0
		)) {
			if ((candidate.deleted === 1n) === (phase === "deleted")) {
				const row = Object.fromEntries(columns.map((c) => [c, pageValue(candidate[c])]));
				rowKey(row, table, phase, shape);
				bytes += Buffer.byteLength(JSON.stringify(row)) + (page.rows.length ? 1 : 0);
				if (bytes > PAGE_BYTES) {
					if (!page.rows.length) return { status: "row-too-large" };
					fit = false;
					break;
				}
				page.rows.push(row);
			}
		}
		// The other phase may have an unservable key. Keep the lossless key only
		// as a local seek anchor; the row is validated if its own phase visits it.
		const text = Buffer.from(key).toString();
		scanned = key.length <= KEY_BYTES && Buffer.compare(Buffer.from(text), key) === 0 ? text : key;
		lastKey = key;
	}
	page.complete = raw.complete && fit;
	return {
		status: "page",
		page,
		next: page.complete ? nextTable(position) : { table, phase, after: scanned },
	};
}

/** Caller supplies only a decoded, byte-capped reply matching its outstanding request. */
export function acceptRecoveryTransferPage(
	db: Database,
	hub: string,
	position: RecoveryPagePosition,
	page: unknown,
	options?: { boundedResidentReads: boolean },
): { next: RecoveryPagePosition | null } {
	let last = checkPosition(position);
	const { table, phase } = position;
	if (
		!isRecord(page) ||
		Object.keys(page).length !== 5 ||
		page.table !== table ||
		page.phase !== phase ||
		typeof page.complete !== "boolean" ||
		!Array.isArray(page.columns) ||
		!Array.isArray(page.rows) ||
		page.rows.length > RECOVERY_PAGE_LIMIT
	)
		invalid();
	const shape = schema(db, table);
	const incomingColumns = page.columns;
	if (
		incomingColumns.length !== shape.columns.length ||
		!shape.columns.every((c, i) => c === incomingColumns[i])
	)
		invalid();
	let bytes = Buffer.byteLength(
		JSON.stringify({ table, phase, columns: shape.columns, rows: [], complete: page.complete }),
	);
	const rows: RecoveryPage["rows"] = [];
	for (const row of page.rows) {
		const key = rowKey(row, table, phase, shape);
		if (last && Buffer.compare(last, key) >= 0) invalid();
		last = key;
		bytes += Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0);
		if (bytes > PAGE_BYTES) invalid();
		rows.push(row);
	}
	// Sparse and empty pages carry no authority to retire diagnostics for unobserved keys.
	if (rows.length) {
		mergeRecoveryPage(
			db,
			{ table, columns: shape.columns, rows },
			{ role: "hub", siteId: hub },
			options?.boundedResidentReads ? PAGE_BYTES : undefined,
		);
	}
	return {
		next: page.complete ? nextTable(position) : { table, phase, after: last?.toString() ?? null },
	};
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SYSTEM_ROLE = Buffer.from("system");

/** Expects the reply body, not a whole frame; the transport must separately cap its envelope. */
export function applyRecoveryTransferReply(
	db: Database,
	hub: string,
	position: RecoveryPagePosition,
	body: Uint8Array,
): "applied" {
	if (body.byteLength > PAGE_BYTES) invalid();
	let image: unknown;
	try {
		image = JSON.parse(utf8.decode(body));
	} catch {
		invalid();
	}
	acceptRecoveryTransferPage(db, hub, position, image);
	return "applied";
}
