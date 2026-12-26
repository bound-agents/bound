import type { Database } from "bun:sqlite";
import type { SyncedTableName } from "@bound/shared";
import { REDACTED_CONTENT } from "./repositories/messages";
import { findRowForRedactionMerge } from "./repositories/redaction-merge";

type Row = Record<string, unknown>;

/**
 * Columns a redaction owns (#914). Only tables whose rows never take text again
 * once redacted are listed: a memory key or a thread title can be written anew,
 * and the row cannot say whether the writer had seen the redaction.
 */
const REDACTION_COLUMNS: Partial<Record<SyncedTableName, readonly string[]>> = {
	messages: ["content"],
	files: ["path", "content", "is_binary", "size_bytes", "deleted"],
};

export function hasPermanentRedaction(table: SyncedTableName): boolean {
	return REDACTION_COLUMNS[table] !== undefined;
}

function isRedactedRow(table: SyncedTableName, row: Row): boolean {
	if (row.content !== REDACTED_CONTENT) return false;
	if (table === "messages") return true;
	// Elsewhere a deleted file may just have held this text (#909).
	return (
		table === "files" &&
		Number(row.deleted) === 1 &&
		typeof row.path === "string" &&
		row.path.startsWith("/home/user/.tool-results/")
	);
}

/** The first timestamp that sorts after `value`; the same on every host. */
function justAfter(value: string): string {
	// Without a zone, `Date.parse` would read it in this host's own.
	const zoned = /(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value.replace(" ", "T")}Z`;
	const parsed = Date.parse(zoned);
	// A value with no milliseconds sorts after the same second written with them.
	for (const step of [1, 1000]) {
		const next = new Date(parsed + step);
		if (Number.isNaN(next.getTime())) break;
		const text = next.toISOString();
		if (text > value) return text;
	}
	return `${value}~`;
}

/**
 * Combine two versions of a row when exactly one is redacted (#914):
 * - `undefined`: ordinary last-writer-wins already keeps the redaction
 * - `null`: discard `incoming`
 * - a row: store it, and send it to every peer, including the sender
 *
 * The other version's columns win when it is as new or newer, so they still
 * merge. The result is stamped just after that version: it then wins on peers
 * that know only last-writer-wins, and hosts that merge the same pair produce
 * identical rows and send nothing further.
 */
export function mergeRedaction(
	table: SyncedTableName,
	local: Row,
	incoming: Row,
): Row | null | undefined {
	const owned = REDACTION_COLUMNS[table];
	if (!owned) return undefined;
	const localRedacted = isRedactedRow(table, local);
	if (localRedacted === isRedactedRow(table, incoming)) return undefined;
	const [redacted, other] = localRedacted ? [local, incoming] : [incoming, local];
	const version = other.modified_at;
	const redactedVersion = redacted.modified_at;
	if (
		typeof version !== "string" ||
		(typeof redactedVersion === "string" && version < redactedVersion)
	)
		return localRedacted ? null : undefined;
	const merged: Row = { ...local, ...(localRedacted && incoming), modified_at: justAfter(version) };
	for (const column of owned) merged[column] = redacted[column];
	return merged;
}

/** {@link mergeRedaction} against the stored row, with that row when there is a result. */
export function mergeStoredRedaction(
	db: Database,
	table: SyncedTableName,
	id: unknown,
	incoming: Row,
): { row: Row | null; stored: Row } | undefined {
	if (!hasPermanentRedaction(table) || typeof id !== "string") return undefined;
	// Unredacted `incoming` matters only against a redacted row, so filter for one.
	// Redacted `incoming` can meet any stored row, so that one is loaded with its text.
	const stored = findRowForRedactionMerge(db, table, id, !isRedactedRow(table, incoming));
	if (!stored) return undefined;
	const row = mergeRedaction(table, stored, incoming);
	return row === undefined ? undefined : { row, stored };
}

/** Whether the stored row is redacted and so must not take text again. */
export function isStoredRowRedacted(db: Database, table: SyncedTableName, id: string): boolean {
	if (!hasPermanentRedaction(table)) return false;
	const stored = findRowForRedactionMerge(db, table, id, true);
	return stored !== null && isRedactedRow(table, stored);
}

/** Local writes obey the same rule: drop any part of `updates` that would refill a redacted row. */
export function keepStoredRedaction<T extends Row>(
	db: Database,
	table: SyncedTableName,
	id: string,
	updates: T,
): T {
	const owned = REDACTION_COLUMNS[table]?.filter((column) => column in updates);
	if (!owned?.length) return updates;
	const stored = findRowForRedactionMerge(db, table, id, true);
	if (!stored || !isRedactedRow(table, stored)) return updates;
	return { ...updates, ...Object.fromEntries(owned.map((column) => [column, stored[column]])) };
}
