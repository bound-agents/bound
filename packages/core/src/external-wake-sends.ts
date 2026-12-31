import type { Database } from "bun:sqlite";
import { compareSemver } from "@bound/shared";
import {
	emitDurableWorkWritten,
	insertDurableWork,
	type NewDurableWork,
	takeUndeliveredDurableWork,
} from "./durable-work";
import { findHostNameAndVersionById } from "./repositories/hosts";

/**
 * First release whose route host and hub handle an external notify wake
 * (Antigravity piece 13, R-ET70, D6). Null until set on purpose: no release
 * qualifies, so {@link externalWakePathSupported} refuses every host. Set it only
 * to a published release that contains route-host deduplication by wake ID
 * (step 3) and R-ET113 erasure on the hub and the route host (step 4).
 */
export const EXTERNAL_WAKE_MIN_VERSION: string | null = null;

/**
 * Ledger states (D5). `queued` proves no frame for the wake left this host;
 * `sending` means a frame may have left. Settled states are never sent again.
 */
export type ExternalWakeSendState =
	"queued" | "sending" | "accepted" | "withdrawn" | "uncertain" | "refused";

/** R-ET81/R-ET82: only `not_accepted` allows a redirect. */
export type ExternalWakeOutcome = "not_accepted" | "accepted" | "uncertain";

export type ExternalWakeTurnKind = "message" | "task" | "event" | "aux";

export interface ExternalWakeSendRow {
	wake_id: string;
	thread_id: string;
	turn_kind: ExternalWakeTurnKind;
	owner_id: string | null;
	state: ExternalWakeSendState;
	transfer_token: string | null;
	/** 1 once a begin found the entry already `sending`: an earlier frame may have left. */
	left_host: number;
	created_at: string;
	modified_at: string;
}

export interface ExternalWakeSend {
	thread_id: string;
	turn_kind: ExternalWakeTurnKind;
	/** Task or aux run id that owns the turn; null for a message turn. */
	owner_id: string | null;
}

/** Host-local, unsynced: only the starting host can act on it (R-DW19 style). */
export function applyExternalWakeSendsSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS external_wake_sends (
			wake_id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused')),
			transfer_token TEXT,
			left_host INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			modified_at TEXT NOT NULL
		) STRICT
	`);
}

function releaseAtLeast(version: string | null | undefined, minimum: string | null): boolean {
	if (!version || minimum === null) return false;
	const order = compareSemver(version, minimum);
	return order !== null && order >= 0;
}

/**
 * D6: the route host and, on a hub-forwarded path, the hub must advertise at
 * least `minimum` ({@link EXTERNAL_WAKE_MIN_VERSION} unless a test injects one).
 * A null minimum refuses every path. An unknown host and a missing, dev or
 * unparseable version count as below it.
 */
export function externalWakePathSupported(
	db: Database,
	routeHostSiteId: string,
	hubSiteId: string | null,
	minimum: string | null = EXTERNAL_WAKE_MIN_VERSION,
): boolean {
	if (!releaseAtLeast(findHostNameAndVersionById(db, routeHostSiteId)?.version, minimum))
		return false;
	if (hubSiteId === null) return true;
	return releaseAtLeast(findHostNameAndVersionById(db, hubSiteId)?.version, minimum);
}

/** `hubSiteId: null` is a direct path. `minVersion` overrides the shipped minimum. */
export interface ExternalWakeGate {
	hubSiteId: string | null;
	minVersion?: string | null;
}

/**
 * Writes the wake's `durable_work` row and its `queued` ledger entry in one
 * transaction. Returns false, writing nothing, when the path is below the
 * version gate or the work fence exists. A wake held back here was never sent:
 * known not accepted.
 *
 * `durable_work:written` is emitted only when no outer transaction is open
 * (as {@link insertDurableWork} does). Inside a caller's transaction the caller
 * emits with `emitDurableWorkWritten` after its commit, so a frame never leaves
 * for a row an outer rollback erases.
 */
export function queueExternalWake(
	db: Database,
	row: NewDurableWork,
	send: ExternalWakeSend,
	gate: ExternalWakeGate,
): boolean {
	const minimum = gate.minVersion === undefined ? EXTERNAL_WAKE_MIN_VERSION : gate.minVersion;
	if (!externalWakePathSupported(db, row.target_site_id, gate.hubSiteId, minimum)) return false;
	const outer = db.inTransaction;
	const inserted = db.transaction(() => {
		if (!insertDurableWork(db, row)) return false;
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO external_wake_sends
			 (wake_id, thread_id, turn_kind, owner_id, state, transfer_token, left_host, created_at, modified_at)
			 VALUES (?, ?, ?, ?, 'queued', NULL, 0, ?, ?)`,
			[row.id, send.thread_id, send.turn_kind, send.owner_id, now, now],
		);
		return true;
	})();
	if (inserted && !outer)
		emitDurableWorkWritten([{ id: row.id, target_site_id: row.target_site_id }]);
	return inserted;
}

export function readExternalWakeSend(db: Database, wakeId: string): ExternalWakeSendRow | null {
	return (
		db
			.query<ExternalWakeSendRow, [string]>("SELECT * FROM external_wake_sends WHERE wake_id = ?")
			.get(wakeId) ?? null
	);
}

function outcomeOf(state: ExternalWakeSendState): ExternalWakeOutcome {
	switch (state) {
		case "queued":
		case "withdrawn":
		case "refused":
			return "not_accepted";
		case "accepted":
			return "accepted";
		default:
			return "uncertain";
	}
}

/**
 * §4 classifier. `accepted` means durable on the next hop, which may be the hub;
 * it does not prove the route host started the turn. Anything that was ever
 * sent without an answer is uncertain. Null when the wake has no ledger entry.
 */
export function classifyExternalWake(db: Database, wakeId: string): ExternalWakeOutcome | null {
	const entry = readExternalWakeSend(db, wakeId);
	return entry ? outcomeOf(entry.state) : null;
}

/**
 * Pull an undelivered external wake back (stranded-target reroute). The
 * `durable_work` take and the ledger change are one transaction: `queued ->
 * withdrawn` is known not accepted; `sending -> uncertain` stays uncertain even
 * though the pull-back succeeded, since the frame may have reached the next hop.
 * A wake that could not be taken keeps its state and reports it. Null when the
 * wake has no ledger entry (the row is left alone).
 */
export function withdrawExternalWake(
	db: Database,
	wakeId: string,
	reason: string,
	now = new Date().toISOString(),
): ExternalWakeOutcome | null {
	return db.transaction((): ExternalWakeOutcome | null => {
		const entry = readExternalWakeSend(db, wakeId);
		if (!entry) return null;
		if (entry.state !== "queued" && entry.state !== "sending") return outcomeOf(entry.state);
		if (!takeUndeliveredDurableWork(db, wakeId, reason, now)) return outcomeOf(entry.state);
		const next: ExternalWakeSendState = entry.state === "queued" ? "withdrawn" : "uncertain";
		db.run(
			"UPDATE external_wake_sends SET state = ?, transfer_token = NULL, modified_at = ? WHERE wake_id = ? AND state = ?",
			[next, now, wakeId, entry.state],
		);
		return outcomeOf(next);
	})();
}
