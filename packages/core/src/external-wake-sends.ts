import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { compareSemver, errorPayloadSchema } from "@bound/shared";
import { insertMessageRow, withTx } from "./change-log";
import {
	acknowledgeDurableWork,
	type DurableWorkRow,
	emitDurableWorkWritten,
	insertDurableWork,
	type NewDurableWork,
	takeUndeliveredDurableWork,
} from "./durable-work";
import { findHostNameAndVersionById } from "./repositories/hosts";

/**
 * First release whose route host and hub handle an external notify wake
 * (Antigravity piece 13, R-ET70, D6). `0.0.399` is the first published release
 * carrying every piece a route host and hub need: route-host deduplication by
 * wake ID (step 3), R-ET112/R-ET113/R-ET114 erasure and the boot sweep on the
 * hub and the route host (step 4), the `only_if_unstarted` field of
 * thread_cancel (the message sweep's question about an expired wake), R-ET178–
 * R-ET186/R-ET210 peer-eviction probing, and the route host's
 * `createAgyWakeHandler`. An older route host strips `only_if_unstarted` and
 * applies a full stop of the wake, provider hook included, so it must never be
 * asked; {@link externalWakePathSupported} refuses it. A null minimum (tests
 * only) refuses every host.
 */
export const EXTERNAL_WAKE_MIN_VERSION: string | null = "0.0.399";

/**
 * Ledger states (D5). `queued` proves no frame for the wake left this host;
 * `sending` means a frame may have left. Settled states are never sent again.
 */
export type ExternalWakeSendState =
	| "queued"
	| "sending"
	| "accepted"
	| "withdrawn"
	| "uncertain"
	| "refused"
	| "result_received"
	| "stopped"
	| "erased"
	| "stale"
	| "interrupted";

/**
 * R-ET81/R-ET82: only `not_accepted` allows a redirect. `erased` (step 4) never
 * does: the wake's text was erased, so it is not sent anywhere again, whether or
 * not a frame had left. `stale` (step 5/6): the route host refused the carried
 * context as out of date; the starting host must assemble again and never send
 * the same content anywhere.
 */
export type ExternalWakeOutcome = "not_accepted" | "accepted" | "uncertain" | "erased" | "stale";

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
	/** Host of the wake's route, the only host whose answer is accepted (R-ET37). Null for an entry from before step 6. */
	route_site_id: string | null;
	/** Step 6, option B: the accepted answer's kind, turn ID, status and final message ID. Never its text. */
	answer_kind: string | null;
	turn_id: string | null;
	answer_status: string | null;
	final_message_id: string | null;
	/**
	 * The wake's `durable_work` expiry, kept after the next hop acknowledged (its row is
	 * gone then). Null for a wake queued without one and for an entry from before this
	 * column: the message sweep never asks the route host about such a record.
	 */
	expires_at: string | null;
	/**
	 * Step 9 S3 (R-ET73, O4): the run's own time limit, kept here so a restarted waiter
	 * gets the same one. Null for a message turn, a scheduled task (no limit, as native)
	 * and an entry from before this column.
	 */
	run_deadline_at: string | null;
	/**
	 * Step 9 S3: when the owning run took this record's outcome and ended. A task or aux
	 * run started again finds only records without it, so a later occurrence of the same
	 * task never takes an outcome an earlier one already used.
	 */
	outcome_taken_at: string | null;
	/**
	 * Step 9 S5a: the wake's route, so a resumed redirect or failure names the exact route
	 * to exclude. Null for a wake queued without one and for an entry from before this column.
	 */
	route_id: string | null;
	created_at: string;
	modified_at: string;
}

export interface ExternalWakeSend {
	thread_id: string;
	turn_kind: ExternalWakeTurnKind;
	/** Task or aux run id that owns the turn; null for a message turn. */
	owner_id: string | null;
	/** The run's deadline (ISO); omitted or null when the run has none. */
	run_deadline_at?: string | null;
	/** The wake's route ID; omitted or null when unknown. */
	route_id?: string | null;
}

const EXTERNAL_WAKE_SENDS_STATES =
	"'queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused', 'result_received', 'stopped', 'erased', 'stale', 'interrupted'";

const externalWakeSendsTable = (name: string) => `
		CREATE TABLE ${name} (
			wake_id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN (${EXTERNAL_WAKE_SENDS_STATES})),
			transfer_token TEXT,
			left_host INTEGER NOT NULL DEFAULT 0,
			route_site_id TEXT,
			answer_kind TEXT,
			turn_id TEXT,
			answer_status TEXT,
			final_message_id TEXT,
			expires_at TEXT,
			run_deadline_at TEXT,
			outcome_taken_at TEXT,
			route_id TEXT,
			created_at TEXT NOT NULL,
			modified_at TEXT NOT NULL
		) STRICT`;

/**
 * Host-local, unsynced: only the starting host can act on it (R-DW19 style).
 * A table created by an earlier schema (b2303b22 with six states, or step 4
 * without `stale` and `route_site_id`) is rebuilt in one transaction, keeping
 * every row; an older row gets a null route host, so no answer is accepted for
 * it. The rows are copied out and back instead of renaming a new table into
 * place: SQLite rejects the rename while a trigger on another table names the
 * dropped one.
 */
export function applyExternalWakeSendsSchema(db: Database): void {
	rebuildExternalWakeSends(db);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_sends_owner ON external_wake_sends(owner_id) WHERE owner_id IS NOT NULL",
	);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_sends_message_thread ON external_wake_sends(thread_id) WHERE turn_kind = 'message'",
	);
}

function rebuildExternalWakeSends(db: Database): void {
	const existing = db
		.query<{ sql: string }, []>(
			"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'external_wake_sends'",
		)
		.get();
	if (!existing) {
		db.run(externalWakeSendsTable("external_wake_sends"));
		return;
	}
	if (/\broute_id TEXT\b/.test(existing.sql)) return;
	db.transaction(() => {
		db.run("CREATE TABLE external_wake_sends_previous AS SELECT * FROM external_wake_sends");
		const columns = db
			.query<{ name: string }, []>("PRAGMA table_info(external_wake_sends_previous)")
			.all()
			.map((column) => column.name)
			.join(", ");
		db.run("DROP TABLE external_wake_sends");
		db.run(externalWakeSendsTable("external_wake_sends"));
		db.run(
			`INSERT INTO external_wake_sends (${columns}) SELECT ${columns} FROM external_wake_sends_previous`,
		);
		db.run("DROP TABLE external_wake_sends_previous");
		// The drop took the keys table's delete trigger with it; put it back here so the
		// rebuild never depends on the caller applying the keys schema afterwards.
		const keys = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'external_wake_send_keys'",
			)
			.get();
		if (keys) applyExternalWakeSendKeysSchema(db);
	})();
}

/**
 * Step 4 (D7): the erasure keys of each ledger entry (IDs only), local and
 * unsynced. They go with their entry (trigger on its delete), so an acknowledged
 * wake whose `durable_work` row is gone can still be settled `erased`.
 */
export function applyExternalWakeSendKeysSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS external_wake_send_keys (
			wake_id TEXT NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('message', 'memory', 'thread_text', 'thread_deleted')),
			source_id TEXT NOT NULL,
			PRIMARY KEY (kind, source_id, wake_id)
		) STRICT
	`);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_send_keys_wake ON external_wake_send_keys(wake_id)",
	);
	db.run("DROP TRIGGER IF EXISTS external_wake_send_keys_entry_deleted");
	db.run(`
		CREATE TRIGGER external_wake_send_keys_entry_deleted
		AFTER DELETE ON external_wake_sends
		BEGIN DELETE FROM external_wake_send_keys WHERE wake_id = OLD.wake_id; END
	`);
}

/**
 * Retention: when a thread is soft-deleted (locally or by sync), its settled
 * ledger entries go in that statement's transaction, unless the wake's
 * `durable_work` row still exists (a dead letter can be redriven, and a begin
 * without an entry would send it). An entry still `queued` or `sending` is kept;
 * if erasure later settles it, {@link settleErasedExternalWake} removes it then. A
 * late answer for a removed entry finds no entry and is not accepted (R-ET37).
 * Needs `threads`.
 */
export function applyExternalWakeSendsRetention(db: Database): void {
	db.run("DROP TRIGGER IF EXISTS external_wake_sends_thread_deleted");
	db.run(`
		CREATE TRIGGER external_wake_sends_thread_deleted
		AFTER UPDATE OF deleted ON threads WHEN NEW.deleted = 1
		BEGIN DELETE FROM external_wake_sends
			WHERE thread_id = NEW.id AND state NOT IN ('queued', 'sending')
			  AND NOT EXISTS (SELECT 1 FROM durable_work WHERE durable_work.id = external_wake_sends.wake_id); END
	`);
}

/** Ledger states an erasure still settles (D7): nothing has answered for the wake yet. */
export const UNSETTLED_SEND_STATES = "'queued', 'sending', 'accepted', 'uncertain'";

/**
 * The wake's erasure keys (IDs only, never text) for `external_wake_send_keys`:
 * own thread and every repeated thread (`thread_deleted`), repeated thread text
 * (`thread_text`), repeated memories (`memory`), trigger and history messages
 * (`message`). Kinds match the `external_wake_erasures` records.
 */
function externalWakeErasureKeys(raw: string): Array<[string, string]> {
	let payload: Record<string, unknown>;
	try {
		payload = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return [];
	}
	const keys = new Map<string, [string, string]>();
	const add = (kind: string, id: unknown) => {
		if (typeof id === "string" && id.length > 0) keys.set(`${kind}\u0000${id}`, [kind, id]);
	};
	add("thread_deleted", payload.thread_id);
	const repeated = payload.repeated as { keys?: unknown } | null | undefined;
	for (const key of Array.isArray(repeated?.keys) ? repeated.keys : []) {
		if (typeof key !== "string") continue;
		if (key.startsWith("thread:")) {
			add("thread_text", key.slice(7));
			add("thread_deleted", key.slice(7));
		} else if (key.startsWith("memory:")) add("memory", key.slice(7));
	}
	const collect = (list: unknown, field: string) => {
		if (!Array.isArray(list)) return;
		for (const item of list) add("message", (item as Record<string, unknown> | null)?.[field]);
	};
	collect(payload.triggers, "message_id");
	collect((payload.context as Record<string, unknown> | null | undefined)?.history_sources, "id");
	return [...keys.values()];
}

const EXTERNAL_WAKE_ERASED_TEXT =
	"A queued external turn for this thread was erased with the text it carried and will not be sent again.";

/**
 * Step 4 (D7), starting host: called for an external wake that erasure deletes,
 * in the same transaction as the delete. An entry in `queued` or `sending` becomes
 * `erased` and, when `siteId` is given and the thread is live, the thread gets one
 * alert (R-ET82). `erased` means: from `queued`, never sent; from `sending`, a frame
 * may have left, so the outcome is unknown. In both cases nothing sends it again or
 * redirects it. An entry whose thread is soft-deleted and whose `durable_work` row
 * is gone is removed instead (retention: nothing can read it, and no alert is
 * written). A missing thread row is not proof of deletion (a reseed clears the
 * synced tables): the entry is settled and kept, with no alert. Returns whether
 * the entry was settled.
 */
export function settleErasedExternalWake(
	db: Database,
	wakeId: string,
	siteId: string | undefined,
	now = new Date().toISOString(),
): boolean {
	return withTx(db, () => {
		const entry = db
			.query<{ thread_id: string }, [string, string]>(
				`UPDATE external_wake_sends SET state = 'erased', transfer_token = NULL, modified_at = ?
				 WHERE wake_id = ? AND state IN (${UNSETTLED_SEND_STATES}) RETURNING thread_id`,
			)
			.get(now, wakeId);
		if (!entry) return false;
		const thread = db
			.query<{ deleted: number | null }, [string]>("SELECT deleted FROM threads WHERE id = ?")
			.get(entry.thread_id);
		if (!thread) return true;
		const live = thread.deleted !== 1;
		if (!live) {
			db.run(
				"DELETE FROM external_wake_sends WHERE wake_id = ? AND NOT EXISTS (SELECT 1 FROM durable_work WHERE id = ?)",
				[wakeId, wakeId],
			);
			return true;
		}
		if (siteId === undefined) return true;
		if (live)
			insertMessageRow(
				db,
				{
					id: randomUUID(),
					thread_id: entry.thread_id,
					role: "alert",
					content: EXTERNAL_WAKE_ERASED_TEXT,
					model_id: null,
					tool_name: null,
					created_at: now,
					modified_at: now,
					host_origin: siteId,
					deleted: 0,
					exit_code: null,
					metadata: null,
				},
				siteId,
			);
		return true;
	});
}

/**
 * One alert in a live thread (soft-deleted or missing threads get none). Runs in
 * the caller's transaction. Never carries wake text or provider error text.
 */
function writeExternalWakeAlert(
	db: Database,
	threadId: string,
	content: string,
	siteId: string,
	now: string,
): void {
	const thread = db
		.query<{ deleted: number | null }, [string]>("SELECT deleted FROM threads WHERE id = ?")
		.get(threadId);
	if (!thread || thread.deleted === 1) return;
	insertMessageRow(
		db,
		{
			id: randomUUID(),
			thread_id: threadId,
			role: "alert",
			content,
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: siteId,
			deleted: 0,
			exit_code: null,
			metadata: null,
		},
		siteId,
	);
}

/** Step 6: a message turn the route host refused never started; the route host wrote nothing. */
const EXTERNAL_WAKE_NOT_COMPLETED_TEXT =
	"An external turn for this thread did not complete and will not be started again.";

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
 *
 * Step 9 S3: when `owner_id` is set, the same transaction retires every older settled record
 * of that owner and turn kind whose outcome no run took (a refused wake before a redirect, a
 * stale one before a rebuild), so once the new record's outcome is taken no older one
 * resurfaces for a later occurrence. An older unsettled record is left alone: a run that
 * goes through {@link findRunExternalWake} first resumes it instead of queueing, so one
 * exists here only when a caller skipped that guard; its turn may still be running on the
 * route host, so it keeps its answer and is retired once it settles (by the next queue or
 * by {@link retireRunExternalWakes}).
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
			 (wake_id, thread_id, turn_kind, owner_id, state, transfer_token, left_host, route_site_id, expires_at, run_deadline_at, route_id, created_at, modified_at)
			 VALUES (?, ?, ?, ?, 'queued', NULL, 0, ?, ?, ?, ?, ?, ?)`,
			[
				row.id,
				send.thread_id,
				send.turn_kind,
				send.owner_id,
				row.target_site_id,
				row.expires_at ?? null,
				send.run_deadline_at ?? null,
				send.route_id ?? null,
				now,
				now,
			],
		);
		// Step 4 (D7): the keys outlive the durable_work row, so an erasure that
		// arrives after the next hop acknowledged still finds this record.
		for (const [kind, sourceId] of externalWakeErasureKeys(row.payload)) {
			db.run(
				"INSERT OR IGNORE INTO external_wake_send_keys (wake_id, kind, source_id) VALUES (?, ?, ?)",
				[row.id, kind, sourceId],
			);
		}
		if (send.owner_id !== null)
			retireSettledRunWakes(db, send.turn_kind, send.owner_id, now, row.id);
		return true;
	})();
	if (inserted && !outer)
		emitDurableWorkWritten([{ id: row.id, target_site_id: row.target_site_id }]);
	return inserted;
}

/** Settled states: an answer or a final settle was recorded; nothing more happens to the wake. */
const SETTLED_SEND_STATES =
	"'withdrawn', 'refused', 'result_received', 'stopped', 'erased', 'stale', 'interrupted'";

/**
 * Step 9 S3: the wake a task or aux run already queued, settled or not, whose outcome no
 * run has taken yet. Matched by turn kind and owner (task ID, aux seed message ID). A run
 * started again after a restart waits on it, or takes its outcome, instead of building a
 * second wake. Once a run took the outcome ({@link markExternalWakeOutcomeTaken}) the
 * record no longer matches, so a later occurrence of the same task starts fresh. With no
 * send record this is one read on the partial owner index.
 */
export function findRunExternalWake(
	db: Database,
	turnKind: "task" | "aux",
	ownerId: string,
): ExternalWakeSendRow | null {
	return (
		db
			.query<ExternalWakeSendRow, [string, string]>(
				`SELECT * FROM external_wake_sends
				 WHERE owner_id = ? AND turn_kind = ? AND outcome_taken_at IS NULL
				 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
			)
			.get(ownerId, turnKind) ?? null
	);
}

/**
 * Step 9 (R-ET74, R-ET81): the route host of the thread's external message turn that may be
 * running there now: the route host accepted its wake, or acceptance is uncertain. A
 * `sending` wake may still be refused and redirected (R-ET81), so a notification routed
 * to its route host could start a turn there beside the redirected one; it stays here and
 * waits for this host's own run. A `queued` wake has not left this host and a settled one
 * has ended, so neither names a running turn. With no message record this
 * is one read on the partial message-thread index. `null` when the database has no
 * `external_wake_sends` table, as {@link findLatestTurnHostForThread} does for `turns`.
 */
export function findRunningExternalMessageTurnHost(db: Database, threadId: string): string | null {
	try {
		return (
			db
				.query<{ route_site_id: string }, [string]>(
					`SELECT route_site_id FROM external_wake_sends
					 WHERE thread_id = ? AND turn_kind = 'message'
					   AND state IN ('accepted', 'uncertain') AND route_site_id IS NOT NULL
					 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
				)
				.get(threadId)?.route_site_id ?? null
		);
	} catch (err) {
		if (err instanceof Error && err.message.includes("no such table: external_wake_sends"))
			return null;
		throw err;
	}
}

/**
 * Step 9 S5g: the thread's newest message-turn wake, settled or not; null without one.
 * Read only while this host runs an external message turn on the thread.
 */
export function findLatestExternalMessageWake(
	db: Database,
	threadId: string,
): Pick<ExternalWakeSendRow, "wake_id" | "state" | "route_site_id"> | null {
	return (
		db
			.query<Pick<ExternalWakeSendRow, "wake_id" | "state" | "route_site_id">, [string]>(
				`SELECT wake_id, state, route_site_id FROM external_wake_sends
				 WHERE thread_id = ? AND turn_kind = 'message'
				 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
			)
			.get(threadId) ?? null
	);
}

/** Step 9 S3: the owning run took this settled record's outcome. One CAS; false if unsettled or taken. */
export function markExternalWakeOutcomeTaken(
	db: Database,
	wakeId: string,
	now = new Date().toISOString(),
): boolean {
	return (
		db
			.query(
				`UPDATE external_wake_sends SET outcome_taken_at = ?, modified_at = modified_at
				 WHERE wake_id = ? AND outcome_taken_at IS NULL AND state IN (${SETTLED_SEND_STATES})
				 RETURNING wake_id`,
			)
			.get(now, wakeId) !== null
	);
}

function retireSettledRunWakes(
	db: Database,
	turnKind: ExternalWakeTurnKind,
	ownerId: string,
	now: string,
	keepWakeId: string | null,
): number {
	return db
		.query(
			`UPDATE external_wake_sends SET outcome_taken_at = ?, modified_at = modified_at
			 WHERE owner_id = ? AND turn_kind = ? AND wake_id IS NOT ? AND outcome_taken_at IS NULL
			   AND state IN (${SETTLED_SEND_STATES})
			 RETURNING wake_id`,
		)
		.all(now, ownerId, turnKind, keepWakeId).length;
}

/**
 * Step 9 S3: a task or aux run that ends without taking an outcome (cancelled, failed,
 * abandoned) calls this inside its finishing transaction, so no later occurrence of the same
 * task resumes what it left. Marks every settled, untaken record of the owner taken and
 * returns how many, plus the wake IDs still unsettled. The caller must not end the run over
 * an unsettled one: it stops that wake first (awaitRunExternalWake with `stopSignal` settles
 * it `stopped` or `interrupted`) and then retires again. A record left unsettled because the
 * host went away before that is resumed by the next run through the guard, never doubled: its
 * turn may still be running on the route host.
 */
export function retireRunExternalWakes(
	db: Database,
	turnKind: "task" | "aux",
	ownerId: string,
	now = new Date().toISOString(),
): { retired: number; unsettled: string[] } {
	const retired = retireSettledRunWakes(db, turnKind, ownerId, now, null);
	const unsettled = db
		.query<{ wake_id: string }, [string, string]>(
			`SELECT wake_id FROM external_wake_sends
			 WHERE owner_id = ? AND turn_kind = ? AND outcome_taken_at IS NULL
			 ORDER BY created_at, rowid`,
		)
		.all(ownerId, turnKind)
		.map((r) => r.wake_id);
	return { retired, unsettled };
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
		case "result_received":
			return "accepted";
		case "erased":
			return "erased";
		case "stale":
			return "stale";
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
 * Step 4 (D7), starting host: an `external_wake_refused` error arrived for a wake.
 * With `reason: "erased"` the entry settles `erased` from any unsettled state,
 * including after an acknowledgement, and never permits a redirect; with
 * `reason: "stale"` it settles `stale` (assemble again, never redirect the same
 * content). Any other refusal settles `refused` (known not accepted); with
 * `reason: "task_wake_live"` (#1085 R-ET177, R-ET193) the entry keeps that reason in
 * `answer_status`, so the waiter gives the task run up instead of redirecting it. An entry
 * already settled keeps its state (an `erased` one is never turned into a
 * redirectable `refused`). Returns the entry's outcome, or null when it has none.
 * Writes no alert: an erasure that must tell the thread goes through
 * {@link settleErasedExternalWake}.
 */
export function recordExternalWakeRefusal(
	db: Database,
	wakeId: string,
	error: { code?: string; reason?: string },
	now = new Date().toISOString(),
): ExternalWakeOutcome | null {
	if (error.code !== "external_wake_refused") return classifyExternalWake(db, wakeId);
	const next =
		error.reason === "erased" ? "erased" : error.reason === "stale" ? "stale" : "refused";
	const status = next === "refused" && error.reason === "task_wake_live" ? error.reason : null;
	db.run(
		`UPDATE external_wake_sends SET state = ?, transfer_token = NULL, modified_at = ?,
		 answer_status = COALESCE(?, answer_status)
		 WHERE wake_id = ? AND state IN (${UNSETTLED_SEND_STATES})`,
		[next, now, status, wakeId],
	);
	return classifyExternalWake(db, wakeId);
}

/** Record states in which an answer from the route host is still awaited (R-ET37). */
const ANSWERABLE_SEND_STATES: readonly ExternalWakeSendState[] = [
	"sending",
	"accepted",
	"uncertain",
];

export type ExternalWakeAnswerDrop =
	"lost_claim" | "unreadable" | "no_record" | "settled" | "wrong_host";

export type ExternalWakeAnswer =
	| {
			accepted: true;
			/**
			 * `result`: the turn ended and `body` is its answer (turn ID, status, final
			 * text). `failed`: the route host answered with another error, the run's
			 * failure. `refused`: known not accepted. `erased` and `stale`: never sent
			 * again as it is; `stale` means assemble again.
			 */
			outcome: "result" | "failed" | "refused" | "erased" | "stale";
			body: Record<string, unknown>;
	  }
	| { accepted: false; reason: ExternalWakeAnswerDrop };

export interface ExternalWakeAnswerLogger {
	warn(message: string, context?: Record<string, unknown>): void;
}

/**
 * Step 6 (R-ET37), starting host: take one claimed `result` or `error` row whose
 * `ref_id` names a sent wake. In one immediate transaction the row is
 * acknowledged under its claim token and, when accepted, the ledger entry
 * settles by compare-and-swap. It is accepted only when this host has an entry
 * for the wake in `sending`, `accepted` or `uncertain` and the row came from the
 * entry's route host. Anything else is dropped (the row is consumed) and logged
 * with IDs only, never the text. A missing entry never allows a redirect. A lost
 * claim changes nothing. An erasure refusal goes through
 * {@link settleErasedExternalWake} (one alert); other refusals through
 * {@link recordExternalWakeRefusal}.
 */
export function acceptExternalWakeAnswer(
	db: Database,
	row: Pick<DurableWorkRow, "id" | "kind" | "payload" | "ref_id" | "source_site" | "claim_token">,
	siteId: string,
	logger: ExternalWakeAnswerLogger,
	now = new Date().toISOString(),
): ExternalWakeAnswer {
	const outcome = withTx(
		db,
		(): ExternalWakeAnswer => {
			if (!row.claim_token || !acknowledgeDurableWork(db, row.id, row.claim_token))
				return { accepted: false, reason: "lost_claim" };
			const body = answerBody(row.payload);
			if (!body || (row.kind !== "result" && row.kind !== "error"))
				return { accepted: false, reason: "unreadable" };
			const wakeId = row.ref_id ?? "";
			const entry = wakeId ? readExternalWakeSend(db, wakeId) : null;
			if (!entry) return { accepted: false, reason: "no_record" };
			if (!ANSWERABLE_SEND_STATES.includes(entry.state))
				return { accepted: false, reason: "settled" };
			if (!entry.route_site_id || entry.route_site_id !== row.source_site)
				return { accepted: false, reason: "wrong_host" };
			if (row.kind === "error") {
				const error = errorPayloadSchema.safeParse(body);
				if (!error.success) return { accepted: false, reason: "unreadable" };
				if (error.data.code === "external_wake_refused") {
					if (error.data.reason === "erased") {
						settleErasedExternalWake(db, wakeId, siteId, now);
						return { accepted: true, outcome: "erased", body };
					}
					const settled = recordExternalWakeRefusal(db, wakeId, error.data, now);
					// A refusal is written before any turn starts, so nothing else tells a
					// message turn's thread. Task/aux waiters report it themselves.
					if (entry.turn_kind === "message")
						writeExternalWakeAlert(
							db,
							entry.thread_id,
							EXTERNAL_WAKE_NOT_COMPLETED_TEXT,
							siteId,
							now,
						);
					return {
						accepted: true,
						outcome: settled === "stale" ? "stale" : "refused",
						body,
					};
				}
			}
			const text = (value: unknown) => (typeof value === "string" ? value : null);
			db.run(
				`UPDATE external_wake_sends SET state = 'result_received', transfer_token = NULL, modified_at = ?,
				 answer_kind = ?, turn_id = ?, answer_status = ?, final_message_id = ?
				 WHERE wake_id = ? AND state = ?`,
				[
					now,
					row.kind,
					text(body.turn_id),
					text(body.status),
					text(body.final_message_id),
					wakeId,
					entry.state,
				],
			);
			return { accepted: true, outcome: row.kind === "result" ? "result" : "failed", body };
		},
		{ immediate: true },
	);
	if (!outcome.accepted)
		logger.warn("[relay] External wake answer dropped", {
			wakeId: row.ref_id,
			answerId: row.id,
			kind: row.kind,
			sourceSite: row.source_site,
			reason: outcome.reason,
		});
	return outcome;
}

function answerBody(payload: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(payload) as unknown;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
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
