import type { Database, SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { PASSIVE_INTAKE_KINDS, RPC_REQUEST_TTL_MS, type TypedEventEmitter } from "@bound/shared";
import { trace } from "@opentelemetry/api";
import { recordExternalWakeClaim, refuseClaimedExternalWakes } from "./external-wake-turns";
import { withCoreSpan } from "./telemetry";

let durableWorkEventBus: TypedEventEmitter | null = null;

/**
 * Set the event bus for `durable_work:written` events. Called at startup to
 * enable push-on-insert spool transfer for peer-targeted rows (R-DW10/R-DW11).
 */
export function setDurableWorkEventBus(eventBus: TypedEventEmitter | null): void {
	durableWorkEventBus = eventBus;
}

/**
 * Sentinel `target_site_id` for rows consumed in-process by the owning host
 * (dispatch wakeups). It is NOT a peer site id: a row targeted `local` must
 * never enter the spool-transfer path — it has no meaning on any other host,
 * and shipping it away strands the wakeup it carries (the thread never wakes).
 * Every peer-transfer selector and the transport push listener exclude it.
 */
export const LOCAL_WORK_TARGET = "local";

export type DurableWorkClaimState =
	"pending" | "processing" | "transferring" | "consumed" | "dead_letter";
export type WorkClaimDiscipline = "local-exclusive" | "optimistic-lease" | "none";
export type WorkRetirementRule = "single-ack" | "all-subscriber-cursors-past";

export interface DurableWorkRow {
	id: string;
	target_site_id: string;
	kind: string;
	payload: string;
	idempotency_key: string;
	claim_state: DurableWorkClaimState;
	claim_token: string | null;
	claimed_at: string | null;
	/** Token of the generation retained for execution, not just claimed for dispatch. */
	retained_claim_token: string | null;
	/**
	 * Token of an `inference_part` generation claimed for dispatch. Restart
	 * recovery may release only this generation for reassembly; NULL (a claim
	 * from a build that did not record it) means launch state is unknown.
	 */
	dispatch_claim_token: string | null;
	attempt_count: number;
	last_error: string | null;
	created_at: string;
	expires_at: string | null;
	dead_lettered_at: string | null;
	consumed_at: string | null;
	ref_id: string | null;
	source_site: string | null;
	received_at: string | null;
	stream_id: string | null;
	trace_context: string | null;
}

export interface NewDurableWork {
	id: string;
	target_site_id: string;
	kind: string;
	payload: string;
	idempotency_key: string;
	expires_at?: string | null;
	ref_id?: string | null;
	source_site?: string | null;
	received_at?: string | null;
	stream_id?: string | null;
	trace_context?: string | null;
}

export class InvalidDurableWorkRowError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidDurableWorkRowError";
	}
}

export function validateDurableWork(row: NewDurableWork): void {
	if (!row.id || !row.target_site_id || !row.kind || !row.idempotency_key) {
		throw new InvalidDurableWorkRowError(
			"durable work requires id, target_site_id, kind, and idempotency_key",
		);
	}
	if (!row.payload)
		throw new InvalidDurableWorkRowError("durable work payload must be a non-empty JSON string");
	try {
		JSON.parse(row.payload);
	} catch {
		throw new InvalidDurableWorkRowError("durable work payload must be valid JSON");
	}
}

function instrument<T>(operation: string, kind: string, fn: () => T): T {
	return withCoreSpan(
		"durable_work.operation",
		{
			"durable_work.operation": operation,
			"durable_work.kind": kind,
			"durable_work.persistence": "local",
		},
		(span) => {
			try {
				const result = fn();
				span.setAttribute?.("durable_work.outcome", "ok");
				return result;
			} catch (error) {
				span.setAttribute?.("durable_work.outcome", "failed");
				trace.getActiveSpan()?.recordException(error as Error);
				throw error;
			}
		},
	);
}

/** Insert the receiver copy / local row. False means the kind/key fence already exists. */
export function insertDurableWork(db: Database, row: NewDurableWork): boolean {
	validateDurableWork(row);
	return instrument("insert", row.kind, () => {
		const now = new Date().toISOString();
		const result = db.run(
			`INSERT OR IGNORE INTO durable_work
			(id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, ref_id, source_site, received_at, stream_id, trace_context)
			VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?)`,
			[
				row.id,
				row.target_site_id,
				row.kind,
				row.payload,
				row.idempotency_key,
				now,
				row.expires_at ?? null,
				row.ref_id ?? null,
				row.source_site ?? null,
				row.received_at ?? null,
				row.stream_id ?? null,
				row.trace_context ?? null,
			],
		);
		const inserted = result.changes === 1;
		// Emit only when a NEW row was inserted (never on the INSERT-OR-IGNORE
		// fence dedupe), mirroring writeOutbox's cycle-breaker: a duplicate emit
		// would re-drive an already-transferred row. The transport listener filters
		// to peer-targeted rows and capability-gates them, so emitting for
		// local-targeted rows is harmless (no matching peer drain).
		//
		// Events-after-commit (invariant #6): a standalone insert has already
		// committed via the implicit single-statement transaction by the time we
		// reach here, so it is safe to emit. But when this insert runs INSIDE a
		// larger transaction (db.inTransaction), the enclosing write has NOT
		// committed yet and may still ROLL BACK — a spool-drain listener firing now
		// could transition/send a row whose transaction later aborts. So we SKIP
		// the emit and let the caller flush it post-commit via
		// emitDurableWorkWritten(). The `inserted` return lets the caller collect
		// exactly the ids that actually became durable, so a deferred emit never
		// fires for a dedupe or a rolled-back insert.
		if (inserted && !db.inTransaction && durableWorkEventBus) {
			durableWorkEventBus.emit("durable_work:written", {
				id: row.id,
				target_site_id: row.target_site_id,
			});
		}
		return inserted;
	});
}

/**
 * Post-commit emission of `durable_work:written` for rows inserted inside a
 * transaction, where {@link insertDurableWork} deliberately suppressed the
 * automatic emit (invariant #6 — events fire after COMMIT, never mid-
 * transaction). An in-transaction producer collects the ids that actually
 * became durable (insertDurableWork returned true) and calls this once the
 * enclosing transaction has returned/committed. Emitting only for genuinely-
 * inserted rows preserves the writeOutbox cycle-breaker: no re-drive of a
 * deduped row, and nothing at all for a transaction that rolled back (the
 * caller never collected those ids). Standalone inserts must NOT route through
 * this — they already emitted inline.
 */
export function emitDurableWorkWritten(
	rows: ReadonlyArray<{ id: string; target_site_id: string }>,
): void {
	if (!durableWorkEventBus || rows.length === 0) return;
	for (const row of rows) {
		durableWorkEventBus.emit("durable_work:written", {
			id: row.id,
			target_site_id: row.target_site_id,
		});
	}
}

/**
 * Post-commit `notify:enqueued` for a thread whose queued work became claimable without a
 * new insert (piece 13: notifications released when an external turn's link settles). Uses
 * the same process event bus as `durable_work:written`; a no-op before it is set.
 */
export function emitThreadWake(threadId: string): void {
	durableWorkEventBus?.emit("notify:enqueued", { thread_id: threadId });
}

/**
 * BEGIN IMMEDIATE makes local-exclusive selection and ownership one SQLite operation.
 * Pending rows named in `skipIds` stay pending, and the next oldest is claimed.
 */
export function claimLocalDurableWork(
	db: Database,
	targetSiteId: string,
	kind?: string,
	skipIds: readonly string[] = [],
): DurableWorkRow | null {
	const skip = skipIds.length > 0 ? "AND id NOT IN (SELECT value FROM json_each(?))" : "";
	const skipParams = skipIds.length > 0 ? [JSON.stringify(skipIds)] : [];
	return instrument("claim", kind ?? "any", () => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const row = (
				kind
					? db
							.query(
								`SELECT * FROM durable_work WHERE target_site_id = ? AND kind = ? AND claim_state = 'pending' ${skip} ORDER BY created_at LIMIT 1`,
							)
							.get(targetSiteId, kind, ...skipParams)
					: db
							.query(
								`SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending' ${skip} ORDER BY created_at LIMIT 1`,
							)
							.get(targetSiteId, ...skipParams)
			) as DurableWorkRow | null;
			if (!row) {
				db.exec("COMMIT");
				return null;
			}
			const token = randomUUID();
			const now = new Date().toISOString();
			db.run(
				`UPDATE durable_work SET claim_state = 'processing', claim_token = ?, claimed_at = ?, attempt_count = attempt_count + 1,
				 dispatch_claim_token = CASE WHEN kind = 'inference_part' THEN ? ELSE dispatch_claim_token END
				 WHERE id = ? AND claim_state = 'pending'`,
				[token, now, token, row.id],
			);
			// Piece 13 step 3: an external wake's link is written with its claim.
			recordExternalWakeClaim(db, row, now);
			db.exec("COMMIT");
			return {
				...row,
				claim_state: "processing",
				claim_token: token,
				claimed_at: now,
				attempt_count: row.attempt_count + 1,
				dispatch_claim_token: row.kind === "inference_part" ? token : row.dispatch_claim_token,
			};
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* original error wins */
			}
			throw error;
		}
	});
}

/**
 * Claim one pending row addressed to `targetSiteId` whose kind is NOT in
 * `knownKinds` — a request kind this build has no consumer for (a newer peer's
 * relay kind during a mixed-version rollout). The caller answers it with an
 * explicit unsupported-kind error and dead-letters it, so the requester fails
 * fast instead of waiting out its deadline on a row nobody will ever claim.
 */
export function claimLocalDurableWorkOutsideKinds(
	db: Database,
	targetSiteId: string,
	knownKinds: readonly string[],
): DurableWorkRow | null {
	return instrument("claim", "unknown", () => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const placeholders = knownKinds.map(() => "?").join(", ");
			const row = db
				.query(
					`SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending'${
						knownKinds.length > 0 ? ` AND kind NOT IN (${placeholders})` : ""
					} ORDER BY created_at LIMIT 1`,
				)
				.get(targetSiteId, ...knownKinds) as DurableWorkRow | null;
			if (!row) {
				db.exec("COMMIT");
				return null;
			}
			const token = randomUUID();
			const now = new Date().toISOString();
			db.run(
				`UPDATE durable_work SET claim_state = 'processing', claim_token = ?, claimed_at = ?, attempt_count = attempt_count + 1 WHERE id = ? AND claim_state = 'pending'`,
				[token, now, row.id],
			);
			db.exec("COMMIT");
			return {
				...row,
				claim_state: "processing",
				claim_token: token,
				claimed_at: now,
				attempt_count: row.attempt_count + 1,
			};
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* original error wins */
			}
			throw error;
		}
	});
}

/**
 * Claim a specific set of pending rows by id under one BEGIN IMMEDIATE, minting
 * a fresh per-row token so each claimed generation is independently fenced —
 * the same ownership discipline as {@link claimLocalDurableWork}, but for a
 * caller that has already selected which rows to take (the scheduler's
 * event-wakeup fold, which claims exactly the durable intake rows it folds).
 * Ids that are missing or no longer pending are silently skipped; only rows
 * still `pending` transition to `processing` and appear in the result.
 */
export function claimDurableWorkByIds(
	db: Database,
	ids: readonly string[],
	targetSiteId: string,
): DurableWorkRow[] {
	if (ids.length === 0) return [];
	return instrument("claim-by-ids", "any", () => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const placeholders = ids.map(() => "?").join(", ");
			const pending = db
				.query(
					`SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending' AND id IN (${placeholders})`,
				)
				.all(targetSiteId, ...ids) as DurableWorkRow[];
			const now = new Date().toISOString();
			const claimed: DurableWorkRow[] = [];
			for (const row of pending) {
				const token = randomUUID();
				db.run(
					`UPDATE durable_work SET claim_state = 'processing', claim_token = ?, claimed_at = ?, attempt_count = attempt_count + 1 WHERE id = ? AND claim_state = 'pending'`,
					[token, now, row.id],
				);
				recordExternalWakeClaim(db, row, now);
				claimed.push({
					...row,
					claim_state: "processing",
					claim_token: token,
					claimed_at: now,
					attempt_count: row.attempt_count + 1,
				});
			}
			db.exec("COMMIT");
			return claimed;
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* original error wins */
			}
			throw error;
		}
	});
}

/**
 * Claim a set of `pending` sibling rows and consume the WHOLE set (the caller's
 * already-claimed rows plus the freshly-claimed siblings) in ONE
 * `BEGIN IMMEDIATE`. This is the atomic form of "claim my remaining siblings,
 * validate I have the complete set, retire all of them" that a multipart
 * reassembler needs: the caller holds one row `processing` under a known token
 * (`preClaimed`) and must retire it together with its `pending` siblings so a
 * crash cannot leave a partial set recoverable, and a concurrent claimant taking
 * any sibling away rolls the WHOLE thing back with nothing claimed and nothing
 * consumed.
 *
 * `allIds` is the complete set to consume (repeated IDs count once). `preClaimed` maps ids the caller has
 * already claimed to their live tokens; every other id is claimed here (only if
 * still `pending`). If ANY id in `allIds` cannot be acknowledged under a live
 * `processing` token — a sibling was never claimable (claimed away by a peer or
 * boot recovery), or a pre-claimed token went stale — the transaction rolls
 * back: no sibling this call claimed survives, and no row is consumed. Returns
 * true only when EVERY id reached `consumed` (or, for `retainIds`, was verified live).
 *
 * `retainIds` names pre-claimed ids that must stay `processing` instead of
 * being consumed. The transaction marks the verified generation as retained for
 * execution so restart recovery can distinguish it from a claim awaiting dispatch.
 * A stale retained claim rolls the set back like any other shortfall.
 *
 * Splitting claim and consume across two transactions (claim helper commits,
 * then a separate ack transaction) is unsafe: a shortfall rollback would undo
 * only the acks, leaving the freshly-committed sibling claims stranded
 * `processing`. Keeping both phases in one transaction is why the caller must
 * hand in `preClaimed` rather than letting this function re-derive it — the
 * current part is already `processing` and cannot be re-claimed from `pending`.
 */
export function claimAndConsumeDurableWorkByIds(
	db: Database,
	allIds: readonly string[],
	targetSiteId: string,
	preClaimed: ReadonlyMap<string, string>,
	retainIds: ReadonlySet<string> = new Set(),
): boolean {
	if (allIds.length === 0) return false;
	const ids = [...new Set(allIds)];
	return instrument("claim-and-consume-by-ids", "any", () => {
		// Bun uses a savepoint when the caller is already in a transaction.
		const shortfall = new Error("durable work claim or acknowledgement lost");
		const consume = db.transaction(() => {
			const tokenById = new Map<string, string>(preClaimed);
			const pendingIds = ids.filter((id) => !tokenById.has(id));
			if (pendingIds.length > 0) {
				const placeholders = pendingIds.map(() => "?").join(", ");
				const pending = db
					.query(
						`SELECT id FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending' AND id IN (${placeholders})`,
					)
					.all(targetSiteId, ...pendingIds) as Array<{ id: string }>;
				const now = new Date().toISOString();
				for (const row of pending) {
					const token = randomUUID();
					db.run(
						`UPDATE durable_work SET claim_state = 'processing', claim_token = ?, claimed_at = ?, attempt_count = attempt_count + 1 WHERE id = ? AND claim_state = 'pending'`,
						[token, now, row.id],
					);
					tokenById.set(row.id, token);
				}
			}
			const consumedAt = new Date().toISOString();
			for (const id of ids) {
				const token = tokenById.get(id);
				if (!token) throw shortfall;
				const acked = retainIds.has(id)
					? db.run(
							"UPDATE durable_work SET retained_claim_token = claim_token WHERE id = ? AND claim_state = 'processing' AND claim_token = ?",
							[id, token],
						).changes === 1
					: db.run(
							"UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL WHERE id = ? AND claim_state = 'processing' AND claim_token = ?",
							[consumedAt, id, token],
						).changes === 1;
				if (!acked) throw shortfall;
			}
		});
		try {
			consume.immediate();
			return true;
		} catch (error) {
			if (error === shortfall) return false;
			throw error;
		}
	});
}

/** A consumer may retire only its active claim generation. */
export function acknowledgeDurableWork(db: Database, id: string, claimToken: string): boolean {
	return instrument(
		"consume-ack",
		"unknown",
		() =>
			db.run(
				"UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL WHERE id = ? AND claim_state = 'processing' AND claim_token = ?",
				[new Date().toISOString(), id, claimToken],
			).changes === 1,
	);
}

/**
 * Release a consumer's active claim back to `pending` WITHOUT consuming the row,
 * for a *retryable* disposition — the firing was neither executed nor failed, so
 * it must remain claimable next tick rather than being retired to `consumed`
 * (whose `(kind, idempotency_key)` fence would block a re-enqueue of the same
 * key) or dead-lettered. Token-fenced: only the live claim generation may
 * release, so a stale token (a peer reclaimed, boot recovery already reset it)
 * is a no-op.
 *
 * Decrements `attempt_count` by one so the release is *attempt-neutral*: the
 * claim path ({@link claimLocalDurableWork} / {@link claimDurableWorkByIds})
 * increments `attempt_count` on every claim, and a retryable release means the
 * attempt did not consume budget (e.g. a daily-budget deferral that will re-run
 * once budget clears, or a crash-window firing waiting on peer eviction).
 * Without the decrement, repeated releases across ticks would march the row
 * toward the attempt-N dead-letter budget for reasons that are not failures.
 * `MAX(attempt_count - 1, 0)` guards against underflow.
 *
 * `chargeAttempt` keeps the claim's increment instead, for a release after a
 * failure that must count toward the attempt cap.
 */
export function releaseDurableWorkClaim(
	db: Database,
	id: string,
	claimToken: string,
	chargeAttempt = false,
): boolean {
	return instrument(
		"release-claim",
		"unknown",
		() =>
			db.run(
				"UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL, attempt_count = MAX(attempt_count - ?, 0) WHERE id = ? AND claim_state = 'processing' AND claim_token = ?",
				[chargeAttempt ? 0 : 1, id, claimToken],
			).changes === 1,
	);
}

/**
 * Ledger states from which a transfer may (re)begin. `sending` is allowed so a
 * stale-sweep or reconnect resend still goes out; a settled entry (accepted,
 * withdrawn, uncertain, refused) is never sent again (Antigravity piece 13, D5).
 */
const EXTERNAL_WAKE_SENDABLE = "('queued', 'sending')";

/**
 * `last_error` of a row dead-lettered because its external wake ledger entry is
 * settled. No reclassify or reopen path matches it; an operator redrive puts the
 * row back to `pending`, and the next begin dead-letters it again.
 */
export const EXTERNAL_WAKE_SETTLED_LAST_ERROR = "external_wake_settled: not sent again";

/**
 * Sender-side handoff begins before network transfer; it remains durable until receiver acknowledgement.
 *
 * A `notify_wakeup` row with an `external_wake_sends` entry moves that entry to
 * `sending` under the new token in the same transaction. If the entry is settled,
 * the row is dead-lettered with {@link EXTERNAL_WAKE_SETTLED_LAST_ERROR} in that
 * transaction and null is returned, so it is not sent and no drain retries it;
 * the entry keeps its state. A begin over an entry already in `sending` marks it
 * `left_host`: the earlier frame was never rolled back, so it may have reached
 * the next hop.
 */
export function beginDurableWorkTransfer(db: Database, id: string): string | null {
	return instrument("transfer-begin", "unknown", () => {
		const token = randomUUID();
		return db.transaction(() => {
			const now = new Date().toISOString();
			const begun = db
				.query<{ kind: string }, [string, string, string]>(
					`UPDATE durable_work SET claim_state = 'transferring', claim_token = ?, claimed_at = ? WHERE id = ? AND claim_state = 'pending' RETURNING kind`,
				)
				.get(token, now, id);
			if (!begun) return null;
			if (begun.kind !== "notify_wakeup") return token;
			const entry = db
				.query<{ state: string }, [string]>(
					"SELECT state FROM external_wake_sends WHERE wake_id = ?",
				)
				.get(id);
			if (!entry) return token;
			const moved = db.run(
				`UPDATE external_wake_sends SET state = 'sending', transfer_token = ?, modified_at = ?,
				 left_host = CASE WHEN state = 'sending' THEN 1 ELSE left_host END
				 WHERE wake_id = ? AND state IN ${EXTERNAL_WAKE_SENDABLE}`,
				[token, now, id],
			).changes;
			if (moved === 1) return token;
			db.run(
				`UPDATE durable_work SET claim_state = 'dead_letter', claim_token = NULL, claimed_at = NULL,
				 last_error = ?, dead_lettered_at = ? WHERE id = ? AND claim_token = ?`,
				[EXTERNAL_WAKE_SETTLED_LAST_ERROR, now, id, token],
			);
			return null;
		})();
	});
}

/**
 * Roll a begun-but-unsent transfer back to `pending` under its exact generation
 * token. A peer-targeted row flips `pending -> transferring` before the
 * `SPOOL_TRANSFER` frame is handed to the socket; if that send is refused (a
 * backpressured channel returns false) the frame never goes out, yet the row
 * would otherwise sit `transferring` with no in-flight frame and no retry until
 * the next reconnect — which never comes on a persistently-connected sender.
 * Reverting to `pending` under the (id, transferring, token) fence keeps the row
 * reclaimable by the next drain or written-push WITHOUT charging an attempt (the
 * transfer was never attempted on the wire). The token fence makes the rollback
 * safe against a racing ack: a late ack for this exact generation retires the
 * row first, so the rollback then matches nothing and is a no-op. Returns true
 * iff the row was still transferring under `token` and was reverted.
 *
 * An external wake's ledger entry returns `sending -> queued` under the same
 * token in the same transaction, unless an earlier frame may have left
 * (`left_host`); then it stays `sending` with no token.
 */
export function rollbackUnsentDurableWorkTransfer(
	db: Database,
	id: string,
	token: string,
): boolean {
	return instrument("transfer-rollback", "unknown", () =>
		db.transaction(() => {
			const reverted =
				db.run(
					"UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL WHERE id = ? AND claim_state = 'transferring' AND claim_token = ?",
					[id, token],
				).changes === 1;
			if (reverted) {
				db.run(
					`UPDATE external_wake_sends SET transfer_token = NULL, modified_at = ?,
					 state = CASE WHEN left_host = 0 THEN 'queued' ELSE state END
					 WHERE wake_id = ? AND state = 'sending' AND transfer_token = ?`,
					[new Date().toISOString(), id, token],
				);
			}
			return reverted;
		})(),
	);
}

/**
 * Transfer acknowledgement retires only the sender copy; receiver consumption is separate.
 * An external wake's ledger entry moves `sending -> accepted` under the echoed
 * token in the same transaction. The ack may come from the hub, so `accepted`
 * means durable on the next hop, not that the route host started the turn.
 */
export function acknowledgeDurableWorkTransfer(
	db: Database,
	id: string,
	transferToken: string,
): boolean {
	return instrument("transfer-ack", "unknown", () =>
		db.transaction(() => {
			const retired =
				db.run(
					"DELETE FROM durable_work WHERE id = ? AND claim_state = 'transferring' AND claim_token = ?",
					[id, transferToken],
				).changes === 1;
			if (retired) {
				db.run(
					"UPDATE external_wake_sends SET state = 'accepted', modified_at = ? WHERE wake_id = ? AND state = 'sending' AND transfer_token = ?",
					[new Date().toISOString(), id, transferToken],
				);
			}
			return retired;
		})(),
	);
}

/**
 * Kinds whose execution can keep a claim until the terminal response. Generic
 * boot recovery leaves these claims to the relay processor, which distinguishes
 * abandoned multipart dispatch claims from generations retained for execution.
 * The expiry sweep leaves processing rows of these kinds alone.
 */
export const DEFERRED_ACK_KINDS: readonly string[] = ["inference", "inference_part"];

/**
 * Boot recovery releases only abandoned local processing generations.
 * `excludeKinds` keeps rows of those kinds `processing` for their own recovery.
 */
export function resetProcessingDurableWork(
	db: Database,
	targetSiteId: string,
	excludeKinds: readonly string[] = [],
): number {
	const placeholders = excludeKinds.map(() => "?").join(", ");
	return instrument(
		"restart-recovery",
		"any",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL WHERE target_site_id = ? AND claim_state = 'processing'${
					excludeKinds.length > 0 ? ` AND kind NOT IN (${placeholders})` : ""
				}`,
				[targetSiteId, ...excludeKinds],
			).changes,
	);
}

/**
 * Drop this host's scheduled firings that never reached a run: queued, claimed,
 * or expired. The scheduler enqueues a fresh row for any task that is still due,
 * whereas a kept row would block that insert through its idempotency key.
 * Consumed rows and other dead letters stay.
 */
export function discardUnfinishedTaskFires(db: Database, siteId: string): number {
	return instrument(
		"restart-recovery",
		"task_fire",
		() =>
			db.run(
				`DELETE FROM durable_work WHERE target_site_id = ? AND kind = 'task_fire'
				 AND (claim_state IN ('pending', 'processing') OR (claim_state = 'dead_letter' AND last_error = ?))`,
				[siteId, EXPIRED_LAST_ERROR],
			).changes,
	);
}

/** Return intake this host's previous process claimed but never acknowledged to `pending`. */
export function releaseProcessingIntakeDurableWork(db: Database, siteId: string): number {
	return instrument(
		"restart-recovery",
		"any",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL
				 WHERE target_site_id = ? AND claim_state = 'processing' AND kind IN (${PASSIVE_INTAKE_KINDS.map(() => "?").join(", ")})`,
				[siteId, ...PASSIVE_INTAKE_KINDS],
			).changes,
	);
}

/** Reopen intake for `refId` that an interrupted run consumed at or after `since`. */
export function reopenConsumedIntakeDurableWork(
	db: Database,
	siteId: string,
	refId: string,
	since: string,
): number {
	return instrument(
		"restart-recovery",
		"any",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'pending', consumed_at = NULL
				 WHERE target_site_id = ? AND ref_id = ? AND claim_state = 'consumed' AND consumed_at >= ?
				 AND kind IN (${PASSIVE_INTAKE_KINDS.map(() => "?").join(", ")})`,
				[siteId, refId, since, ...PASSIVE_INTAKE_KINDS],
			).changes,
	);
}

/** Queue again a row that expired unexecuted. Rows that failed for another reason stay dead. */
export function reopenExpiredDurableWork(
	db: Database,
	kind: string,
	idempotencyKey: string,
	expiresAt: string,
): boolean {
	return instrument(
		"redrive",
		kind,
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'pending', dead_lettered_at = NULL, last_error = NULL, expires_at = ?
				 WHERE kind = ? AND idempotency_key = ? AND claim_state = 'dead_letter' AND last_error = ?`,
				[expiresAt, kind, idempotencyKey, EXPIRED_LAST_ERROR],
			).changes === 1,
	);
}

/** Whether `siteId` already executed the `kind` row with this idempotency key. */
export function hasConsumedDurableWork(
	db: Database,
	siteId: string,
	kind: string,
	idempotencyKey: string,
): boolean {
	return (
		db
			.query(
				"SELECT 1 FROM durable_work WHERE kind = ? AND idempotency_key = ? AND target_site_id = ? AND claim_state = 'consumed'",
			)
			.get(kind, idempotencyKey, siteId) !== null
	);
}

/**
 * Rows of `kinds` addressed to any of `targetSiteIds` that are still
 * `processing` under a claim taken strictly before `claimedBefore` (ISO). A
 * consumer started at `claimedBefore` uses this to find claims a previous
 * process abandoned, without touching claims it took itself. Oldest first.
 */
export function listProcessingDurableWorkByKinds(
	db: Database,
	targetSiteIds: readonly string[],
	kinds: readonly string[],
	claimedBefore: string,
): DurableWorkRow[] {
	if (targetSiteIds.length === 0 || kinds.length === 0) return [];
	const targets = targetSiteIds.map(() => "?").join(", ");
	const kindList = kinds.map(() => "?").join(", ");
	return db
		.query(
			`SELECT * FROM durable_work WHERE claim_state = 'processing' AND target_site_id IN (${targets}) AND kind IN (${kindList}) AND claimed_at IS NOT NULL AND claimed_at < ? ORDER BY claimed_at`,
		)
		.all(...targetSiteIds, ...kinds, claimedBefore) as DurableWorkRow[];
}

/**
 * Boot recovery for rows a buggy spool push hijacked: a {@link LOCAL_WORK_TARGET}
 * row is consumed in-process only and can never legitimately be `transferring`
 * (peer transfer excludes the sentinel), so any such row is a stranded wakeup —
 * reset it to `pending` so the local consumer claims it. Distinct from
 * {@link resetProcessingDurableWork}: `transferring` is deliberately preserved
 * across boots for real peer-targeted rows (the sender resumes with its retained
 * token), which is exactly why hijacked local rows would otherwise stay wedged
 * forever.
 */
export function resetTransferringLocalDurableWork(db: Database): number {
	return instrument(
		"restart-recovery-local-transfer",
		"any",
		() =>
			db.run(
				"UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL WHERE target_site_id = ? AND claim_state = 'transferring'",
				[LOCAL_WORK_TARGET],
			).changes,
	);
}

/**
 * Transfer/claim staleness window for the running-process transfer sweep. A
 * peer-targeted row that has been `transferring` (i.e. `claimed_at`) longer than
 * this has almost certainly lost its SPOOL_TRANSFER_ACK — a live ack round-trips
 * in the RPC-TTL class (~seconds), so 30s is generous headroom that never races
 * a slow-but-live ack. This is DISTINCT from `expires_at` (the work's terminal
 * semantic TTL, owned by {@link deadLetterExpiredDurableWork}): a dropped ack
 * must be retried while the work is still LIVE, long before its terminal
 * deadline, and the two clocks must not be conflated.
 */
export const DURABLE_WORK_TRANSFER_STALE_MS = 30_000;

/**
 * Attempt cap for durable work, enforced on BOTH sides. The relay consumer
 * applies it post-claim on the destination ({@link deadLetterClaimedDurableWork}
 * once `attempt_count >= this`); {@link sweepStaleTransferringDurableWork} and
 * {@link redriveTransferringDurableWork} apply it on the sender transfer path.
 * One source of truth so the two paths cannot drift; `DURABLE_RELAY_MAX_ATTEMPTS`
 * in the relay processor is defined as this value.
 */
export const DURABLE_WORK_MAX_ATTEMPTS = 3;

/**
 * Running-process recovery for a peer-targeted row stuck in `transferring` after
 * its transfer timeout lapsed: the SPOOL_TRANSFER shipped but no
 * SPOOL_TRANSFER_ACK ever retired the sender copy, and — unlike a crash — the
 * process never restarts to re-run boot recovery. `beginDurableWorkTransfer`
 * mints the transferring generation without charging an attempt, so the spool
 * only re-sends on a *reconnect* drain; a persistently-connected sender whose
 * ack was dropped has no other retry path (R-DW10: retire only on ack).
 *
 * STALENESS IS KEYED ON THE TRANSFER CLOCK, NOT THE TERMINAL TTL. A row is stale
 * when `claimed_at <= now - DURABLE_WORK_TRANSFER_STALE_MS`. `expires_at` keeps
 * its terminal meaning entirely: a row already past `expires_at` is NOT swept
 * here — it belongs to {@link deadLetterExpiredDurableWork}, which dead-letters
 * it rather than requeuing it. Excluding terminally-expired rows means the two
 * sweeps never race over the same row and a resend can never carry an expired
 * deadline.
 *
 * ATTEMPT CAP (sender-side). A row whose `attempt_count` is already at or over
 * the caller-supplied `maxAttempts` is dead-lettered with a transfer-exhaustion
 * `last_error` instead of being re-pended — the sender path enforces the cap the
 * runbook promises, mirroring the post-claim cap the relay consumer applies on
 * the destination. Otherwise the row returns to `pending` with `attempt_count`
 * incremented so a genuinely poisoned transfer marches toward that cap.
 *
 * The `claim_token` is cleared with the reset: a late ack for the retired
 * generation carries the old token and the (id, transferring, token) fence in
 * {@link acknowledgeDurableWorkTransfer} rejects it, so a re-sent-then-acked row
 * cannot be double-retired. Returns the number of rows touched (re-pended plus
 * dead-lettered).
 */
export function sweepStaleTransferringDurableWork(
	db: Database,
	maxAttempts: number,
	now = new Date().toISOString(),
): number {
	return instrument("sweep-stale-transferring", "any", () => {
		const staleBefore = new Date(Date.parse(now) - DURABLE_WORK_TRANSFER_STALE_MS).toISOString();
		// Dead-letter the poisoned generations first (at/over cap), then re-pend the
		// rest. Both are gated identically: transferring, transfer timeout lapsed,
		// and NOT already past terminal expiry (that is the terminal sweep's row).
		const deadLettered = deadLetterDurableWorkRows(
			db,
			now,
			TRANSFER_EXHAUSTED_LAST_ERROR,
			`claim_state = 'transferring' AND claimed_at IS NOT NULL AND claimed_at <= ?
			AND (expires_at IS NULL OR expires_at > ?) AND attempt_count >= ?`,
			false,
			staleBefore,
			now,
			maxAttempts,
		);
		const rePended = db.run(
			`UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL,
		 attempt_count = attempt_count + 1
		 WHERE claim_state = 'transferring' AND claimed_at IS NOT NULL AND claimed_at <= ?
		   AND (expires_at IS NULL OR expires_at > ?)
		   AND attempt_count < ?`,
			[staleBefore, now, maxAttempts],
		).changes;
		return deadLettered + rePended;
	});
}

/** A transfer begun at or before this time has an overdue acknowledgement. */
function transferStaleBefore(now: string): string {
	return new Date(Date.parse(now) - DURABLE_WORK_TRANSFER_STALE_MS).toISOString();
}

const DEAD_LETTER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Apply the common terminal representation; callers keep their predicates and instrumentation.
 *
 * A dead-lettered `notify_wakeup` row's unsettled `external_wake_sends` record
 * settles in the same transaction: `queued` (never begun, or rolled back because
 * the socket refused the frame) becomes `withdrawn`. `sending` becomes `withdrawn`
 * only with `unsentToken`, the caller's proof that no frame of this generation
 * was handed to the socket, and only when no earlier generation may have left
 * (`left_host = 0`) and the record still carries that token. Any other `sending`
 * becomes `uncertain`: begin sets `sending` before the frame is sent, so the frame
 * may have reached the next hop without an acknowledgement.
 */
function deadLetterDurableWorkRows(
	db: Database,
	now: string,
	lastError: string | null,
	where: string,
	preserveExistingError = false,
	...params: SQLQueryBindings[]
): number {
	return deadLetterDurableWorkRowsProven(
		db,
		now,
		lastError,
		where,
		preserveExistingError,
		null,
		...params,
	);
}

function deadLetterDurableWorkRowsProven(
	db: Database,
	now: string,
	lastError: string | null,
	where: string,
	preserveExistingError: boolean,
	unsentToken: string | null,
	...params: SQLQueryBindings[]
): number {
	const retention = new Date(Date.parse(now) + DEAD_LETTER_RETENTION_MS).toISOString();
	const errorSql = preserveExistingError ? "COALESCE(last_error, 'expired')" : "?";
	return db.transaction(() => {
		const rows = db
			.query<{ id: string; kind: string }, SQLQueryBindings[]>(
				`UPDATE durable_work SET claim_state = 'dead_letter', claim_token = NULL, claimed_at = NULL,
	 last_error = ${errorSql}, dead_lettered_at = ?, expires_at = ? WHERE ${where} RETURNING id, kind`,
			)
			.all(
				...(preserveExistingError
					? [now, retention, ...params]
					: [lastError, now, retention, ...params]),
			);
		const wakes = rows.filter((row) => row.kind === "notify_wakeup").map((row) => row.id);
		if (wakes.length > 0) {
			settleDeadLetteredExternalWakes(db, wakes, now, unsentToken);
			// Piece 13: a route host's claimed link for a wake that ended here without a turn
			// releases the notifications held for it (the starting host's record is above).
			refuseClaimedExternalWakes(db, wakes, "dead-lettered before its turn", now);
		}
		return rows.length;
	})();
}

function settleDeadLetteredExternalWakes(
	db: Database,
	ids: string[],
	now: string,
	unsentToken: string | null,
): void {
	db.run(
		`UPDATE external_wake_sends SET transfer_token = NULL, modified_at = ?,
		 state = CASE
		   WHEN state = 'queued' THEN 'withdrawn'
		   WHEN state = 'sending' AND left_host = 0 AND ? IS NOT NULL AND transfer_token = ? THEN 'withdrawn'
		   ELSE 'uncertain' END
		 WHERE wake_id IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'sending')`,
		[now, unsentToken, unsentToken, JSON.stringify(ids)],
	);
}

/**
 * Expiry and terminal failure are preserved as seven-day dead-letter rows, never silently discarded.
 *
 * `consumed` rows are excluded: they already completed, and their 5-minute TTL
 * is irrelevant to the hourly retention {@link pruneConsumedDurableWork} owns.
 * Dead-lettering them would bury real failures under a week of successes (#453).
 *
 * An `intake` transfer sent less than {@link DURABLE_WORK_TRANSFER_STALE_MS} ago
 * keeps its token until a later sweep, so its acknowledgement can still retire it
 * before {@link takeUndeliveredIntake} runs the message here (#995).
 */
export function deadLetterExpiredDurableWork(db: Database, now = new Date().toISOString()): number {
	return instrument("expiry", "any", () =>
		deadLetterDurableWorkRows(
			db,
			now,
			null,
			`claim_state NOT IN ('dead_letter', 'consumed') AND expires_at IS NOT NULL AND expires_at <= ? AND NOT (claim_state = 'processing' AND kind IN (${DEFERRED_ACK_KINDS.map(() => "?").join(", ")}))
			 AND NOT (kind = 'intake' AND claim_state = 'transferring' AND claimed_at IS NOT NULL AND claimed_at > ?)`,
			true,
			now,
			...DEFERRED_ACK_KINDS,
			transferStaleBefore(now),
		),
	);
}

/**
 * Delete dead letters that were really consumed rows mis-filed by the pre-#453
 * expiry sweep: `last_error = 'expired'` with a non-null `consumed_at`. A row
 * that genuinely expired never reached `consumed`, so `consumed_at` is NULL and
 * it is left for inspection/redrive. Runs from the pruning loop so an upgraded
 * host sheds the seven-day backlog on its first cycle instead of waiting it out.
 */
export function pruneMisfiledConsumedDeadLetters(db: Database): number {
	return instrument(
		"misfiled-consumed-prune",
		"any",
		() =>
			db.run(
				"DELETE FROM durable_work WHERE claim_state = 'dead_letter' AND consumed_at IS NOT NULL AND last_error = 'expired'",
			).changes,
	);
}

/**
 * `proof.unsentToken`: the caller handed no frame of the generation under this
 * token to the socket (for example, the row is too large to encode). It lets an
 * external wake's `sending` record settle `withdrawn` instead of `uncertain`.
 */
export function deadLetterDurableWork(
	db: Database,
	id: string,
	error: string,
	now = new Date().toISOString(),
	proof: { unsentToken?: string | null } = {},
): boolean {
	return instrument(
		"dead-letter",
		"unknown",
		() =>
			deadLetterDurableWorkRowsProven(
				db,
				now,
				error,
				"id = ? AND claim_state != 'dead_letter'",
				false,
				proof.unsentToken ?? null,
				id,
			) === 1,
	);
}

/**
 * Token-fenced terminal transition for a claimed generation. Unlike
 * {@link deadLetterDurableWork} (which updates by id alone), this requires the
 * row to still be `processing` under the exact `claimToken` the caller minted,
 * so a stale claimant that lost the row to boot recovery + reclaim cannot
 * dead-letter a newer generation. Used by the relay consumer lane's terminal
 * transitions.
 */
export function deadLetterClaimedDurableWork(
	db: Database,
	id: string,
	claimToken: string,
	error: string,
	now = new Date().toISOString(),
): boolean {
	return instrument(
		"dead-letter",
		"unknown",
		() =>
			deadLetterDurableWorkRows(
				db,
				now,
				error,
				"id = ? AND claim_state = 'processing' AND claim_token = ?",
				false,
				id,
				claimToken,
			) === 1,
	);
}

/**
 * Fence a *pending* row into a dead letter — the disposition the intake
 * reconciler needs for orphaned passive intake, where no claim generation
 * exists. Requiring `claim_state = 'pending'` keeps a concurrent claim from
 * being clobbered mid-flight while preserving the reconciler's semantics.
 */
export function deadLetterPendingDurableWork(
	db: Database,
	id: string,
	error: string,
	now = new Date().toISOString(),
): boolean {
	return instrument(
		"dead-letter",
		"unknown",
		() =>
			deadLetterDurableWorkRows(db, now, error, "id = ? AND claim_state = 'pending'", false, id) ===
			1,
	);
}

/**
 * Operator manual recovery for one wedged transfer: reclaim a specific
 * `transferring` row. The by-id sibling of {@link sweepStaleTransferringDurableWork}
 * for the `workspool redrive` path, with no transfer-timeout guard — an operator
 * naming a row has already judged it stuck. It DOES respect the attempt cap: a
 * row already at or over `maxAttempts` dead-letters (transfer-exhaustion
 * `last_error`) rather than re-pending, so a redrive cannot loop a poisoned row
 * past its budget; otherwise the row returns to `pending` with the attempt
 * charged. Requires the row to still be `transferring`; a row that raced to
 * `consumed`/`dead_letter` is a no-op. Returns `"requeued"` when the row went
 * back to `pending`, `"dead_lettered"` when it hit the attempt cap, and
 * `"not_transferring"` when the row was untouched.
 */
export function redriveTransferringDurableWork(
	db: Database,
	id: string,
	maxAttempts: number,
	now = new Date().toISOString(),
): "requeued" | "dead_lettered" | "not_transferring" {
	return instrument("redrive-transferring", "unknown", () => {
		if (
			deadLetterDurableWorkRows(
				db,
				now,
				TRANSFER_EXHAUSTED_LAST_ERROR,
				"id = ? AND claim_state = 'transferring' AND attempt_count >= ?",
				false,
				id,
				maxAttempts,
			) === 1
		)
			return "dead_lettered";
		const requeued =
			db.run(
				`UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL,
		 attempt_count = attempt_count + 1
		 WHERE id = ? AND claim_state = 'transferring' AND attempt_count < ?`,
				[id, maxAttempts],
			).changes === 1;
		return requeued ? "requeued" : "not_transferring";
	});
}

/**
 * The literal `last_error` a transfer-exhausted dead letter carries. Both
 * {@link sweepStaleTransferringDurableWork} and
 * {@link redriveTransferringDurableWork} stamp exactly this string when a row hits
 * the attempt cap on the sender transfer path, so it is the single discriminator
 * that separates a dead letter caused by a dropped `SPOOL_TRANSFER_ACK` from a
 * real terminal failure (expiry, a consumer error). Kept as an exported constant
 * so the reconnect auto-redrive leg cannot drift from the writers.
 */
export const TRANSFER_EXHAUSTED_LAST_ERROR = "transfer retries exhausted (no SPOOL_TRANSFER_ACK)";

/**
 * How many times {@link reclassifyTransferExhaustedDeadLetters} may return a single
 * row to `pending` across its dead-letter → reclassify → dead-letter cycles before
 * it stays dead-lettered for good. The reconnect auto-redrive leg resets
 * `attempt_count` on every reclassification (a dead socket measured the channel,
 * not the work), so the sweep's attempt cap can never terminate a genuinely stuck
 * row — and each fresh dead-letter refreshes `dead_lettered_at`, sliding the
 * recent-window fence forward forever. This budget is the terminal deadline the row
 * loses when it is dead-lettered: after this many auto-redrives the row belongs to
 * operator `workspool redrive`, not another automatic cycle. Small on purpose — a
 * transfer that fails this many times across independently-detected dead sockets is
 * not a transient blip.
 */
export const TRANSFER_EXHAUSTED_RECLASSIFY_BUDGET = 3;

/**
 * Reconnect auto-redrive for the dead-but-OPEN socket failure mode (#253). The
 * client-side dead-socket detector (`checkDeadButOpenSocket` in ws-client)
 * force-closes a socket that reads OPEN but never flushes, so the reconnect path
 * re-establishes a live channel — but it cannot be made *provably* faster than the
 * 30s transfer sweep's 3-attempt dead-letter cap under independent timer phases. A
 * row already near the cap when the socket silently dies can be re-pended onto the
 * dead socket and charged to the cap by the next sweep before the detector's
 * second observation lands, dead-lettering it with
 * {@link TRANSFER_EXHAUSTED_LAST_ERROR}. Reconnect does not otherwise recover dead
 * letters — `drainDurableWorkSpool` reads only `transferring` + `pending`.
 *
 * This closes that window: on reconnect to a peer, BEFORE draining, return to
 * `pending` exactly the dead letters this failure mode produced —
 * `claim_state = 'dead_letter'` AND `last_error = TRANSFER_EXHAUSTED_LAST_ERROR`
 * AND `target_site_id = peerSiteId` AND `dead_lettered_at` inside a bounded recent
 * window (`recentWindowMs`, measured back from `now`). The window and the
 * transfer-exhaustion `last_error` together fence this to rows that (a) failed on a
 * channel the reconnect just proved was dead and (b) failed recently enough that no
 * operator has triaged them; dead letters from terminal expiry, consumer failures,
 * or older transfer exhaustion are left untouched — those are real and belong to
 * `workspool redrive`.
 *
 * ATTEMPT COUNT IS RESET TO 0. The prior attempts were charged by the transfer
 * sweep against a channel now known to have been dead: they measured the socket,
 * not the work. Nothing crossed the wire on any of them (a dead socket queues and
 * never flushes), so there is no evidence the payload is poisoned, and a fresh live
 * channel deserves a fresh cap.
 *
 * A SEPARATE, PERSISTENT BUDGET BOUNDS THE RECLASSIFICATION ITSELF. Resetting
 * `attempt_count` means the sweep budget cannot terminate a genuinely poisoned row
 * across reclassify cycles — a row that dead-letters, is re-pended here, and
 * dead-letters again refreshes its own `dead_lettered_at`, so the recent-window
 * fence slides forward indefinitely and the ~90s sweep cost only rate-limits the
 * loop, never ends it. So the reset carries its own accounting: the same UPDATE
 * increments a persistent `reclassify_count` column, and the selector requires
 * `reclassify_count < {@link TRANSFER_EXHAUSTED_RECLASSIFY_BUDGET}`. After that many
 * reconnect reclassifications the row stays `dead_letter` for operator `workspool
 * redrive` and is never auto-resurrected again. `reclassify_count` persists across
 * the row's own dead-letter → reclassify → dead-letter cycles (it is never reset
 * here), so it is the terminal deadline the row lost when it was dead-lettered.
 *
 * BUDGET ACCOUNTING IS PER-RECONNECT, NOT PER-PASS. Within one reconnect pass this
 * is a single UPDATE, so it is idempotent — a second call in the same pass finds
 * the row already `pending` (not `dead_letter`) and charges nothing. Each
 * SUBSEQUENT reconnect that re-reclassifies the same row (it dead-lettered again in
 * between) charges 1, marching it toward the budget.
 *
 * Same fencing discipline as the other transitions: a single state-gated UPDATE
 * that clears `claim_token`, `claimed_at`, `dead_lettered_at`, and `last_error`
 * atomically, so a reclassified row is indistinguishable from a fresh pending row
 * and carries no stale generation. Returns the count returned to `pending`.
 *
 * A platform `intake` row also gets a fresh relay deadline. Dead-lettering replaced
 * its deadline with the seven-day retention, and {@link takeUndeliveredIntake}
 * would not run the message here until that passed (#1001).
 */
export function reclassifyTransferExhaustedDeadLetters(
	db: Database,
	peerSiteId: string,
	recentWindowMs: number,
	now = new Date().toISOString(),
): number {
	return instrument("reclassify-transfer-exhausted", "any", () => {
		const horizon = new Date(Date.parse(now) - recentWindowMs).toISOString();
		return db.run(
			`UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL,
		 dead_lettered_at = NULL, last_error = NULL, attempt_count = 0,
		 reclassify_count = reclassify_count + 1,
		 expires_at = CASE WHEN kind = 'intake' THEN ? ELSE expires_at END
		 WHERE claim_state = 'dead_letter' AND last_error = ? AND target_site_id = ?
		   AND dead_lettered_at IS NOT NULL AND dead_lettered_at >= ?
		   AND reclassify_count < ?`,
			[
				new Date(Date.parse(now) + RPC_REQUEST_TTL_MS).toISOString(),
				TRANSFER_EXHAUSTED_LAST_ERROR,
				peerSiteId,
				horizon,
				TRANSFER_EXHAUSTED_RECLASSIFY_BUDGET,
			],
		).changes;
	});
}

/**
 * Retain consumed fences for one hour, and staged inference parts until their request expires.
 * Intake an event task's current run consumed stays while that host still holds the task, so
 * restart recovery can reopen it however long the run took (#943).
 */
export function pruneConsumedDurableWork(
	db: Database,
	cutoff: string,
	now = new Date().toISOString(),
): number {
	return instrument(
		"consumed-prune",
		"any",
		() =>
			db.run(
				`DELETE FROM durable_work WHERE claim_state = 'consumed' AND consumed_at IS NOT NULL AND consumed_at < ?
				 AND (kind != 'inference_part' OR expires_at IS NULL OR expires_at <= ?)
				 AND NOT (kind IN (${PASSIVE_INTAKE_KINDS.map(() => "?").join(", ")}) AND EXISTS (
				   SELECT 1 FROM tasks WHERE tasks.thread_id = durable_work.ref_id
				   AND tasks.claimed_by = durable_work.target_site_id AND tasks.status IN ('claimed', 'running')
				   AND tasks.deleted = 0 AND tasks.claimed_at IS NOT NULL AND durable_work.consumed_at >= tasks.claimed_at))`,
				[cutoff, now, ...PASSIVE_INTAKE_KINDS],
			).changes,
	);
}

/**
 * Retire a pending local `dispatch_message` wakeup by its `(kind, idempotency_key)`
 * fence, transitioning `pending -> consumed` WITHOUT a claim generation.
 *
 * The token-fenced {@link acknowledgeDurableWork} retires only a `processing` row
 * under its exact claim token — the right discipline for a row a consumer claimed.
 * This is the disposition a NESTED loop needs: an aux invocation (#201) resolves a
 * deferred/client tool INLINE and keeps running in-process, so nothing ever claims
 * the re-wake `enqueueToolResult` queued. Left pending, that durable row is a
 * phantom wakeup that never expires (`dispatch_message` carries a null TTL) and
 * accumulates one row per inline tool call for the thread's lifetime (#253). The
 * inline resolver closes it here. Requiring `claim_state = 'pending'` leaves a concurrent claim untouched, so
 * a row the ordinary dispatcher is mid-consuming is never clobbered. The consumed
 * row keeps the fence for its retention window (pruned by
 * {@link pruneConsumedDurableWork}), so a redelivered wakeup for the same identity
 * stays idempotent. Returns the number of rows retired (0 or 1).
 */
export function consumePendingDispatchByIdempotencyKey(
	db: Database,
	idempotencyKey: string,
	now = new Date().toISOString(),
): number {
	return instrument(
		"consume-pending-dispatch",
		"any",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL
		 WHERE target_site_id = ? AND kind = 'dispatch_message' AND idempotency_key = ? AND claim_state = 'pending'`,
				[now, LOCAL_WORK_TARGET, idempotencyKey],
			).changes,
	);
}

export function pruneExpiredDeadLetters(db: Database, now = new Date().toISOString()): number {
	return instrument(
		"dead-letter-prune",
		"any",
		() =>
			db.run(
				"DELETE FROM durable_work WHERE claim_state = 'dead_letter' AND expires_at IS NOT NULL AND expires_at <= ?",
				[now],
			).changes,
	);
}

/** The claim states {@link purgeDurableWork} treats as unclaimed and therefore safe to delete. */
export type PurgeSelector =
	| { mode: "dead-lettered"; kind?: string; olderThanMs?: number }
	| { mode: "all-unclaimed"; kind?: string; olderThanMs?: number; force?: boolean };

/** Floor below which a pending/processing row is never age-purged without `force`. */
export const PURGE_UNCLAIMED_FLOOR_MS = 60 * 60 * 1000;

/**
 * Operator on-demand purge of local durable-work residue (the `boundctl workspool
 * purge` surface). Physical DELETE is correct here: `durable_work` is local-only
 * and never synced (invariant #3), so there is no tombstone contract to honor.
 *
 * Two modes, both scoped to `kind` when one is given:
 * - `dead-lettered` deletes terminally-classified `dead_letter` rows. These are
 *   already failed and retained only for inspection/redrive, so there is no floor.
 * - `all-unclaimed` deletes `pending` rows (and `dead_letter` rows) that no
 *   consumer holds. It NEVER touches `processing`, `transferring`, or `consumed`
 *   rows: a `processing`/`transferring` row is actively owned (deleting it would
 *   race a live consumer or a wedged-but-recoverable transfer), and a `consumed`
 *   row is an idempotency fence the pruning loop retires on its own schedule.
 *   Peer-targeted `pending` rows are the durable spool-transfer queue — the MSI
 *   outage proved they can stay healthy for DAYS and deliver on reconnect — so
 *   without `force` only {@link LOCAL_WORK_TARGET} (stale local wakeup) pending
 *   rows are eligible; `force` widens eligibility to peer-targeted pending rows
 *   too. `dead_letter` rows of every target are terminal and purgeable regardless.
 *
 * SAFETY FLOOR: a `pending` row younger than `olderThanMs` (default
 * {@link PURGE_UNCLAIMED_FLOOR_MS}) is refused unless `force` is set — a
 * legitimately slow-to-drain wakeup must not be destroyed as if it were residue.
 * `dead_letter` rows carry no floor (they are already terminal). Returns the
 * number of rows deleted.
 */
export function purgeDurableWork(
	db: Database,
	selector: PurgeSelector,
	now = new Date().toISOString(),
): number {
	return instrument("purge", "any", () => {
		// No target_site_id restriction on dead letters: the whole durable_work table is
		// host-local (invariant #3), and peer-targeted dead letters
		// (result/inference/platform_request/cancel) are exactly the backlog this command
		// clears. The claim_state guards below are the primary safety boundary; the one
		// exception is peer-targeted PENDING rows — the live spool-transfer queue — which
		// --all-unclaimed excludes unless --force is set (see the pending clause below).
		const clauses: string[] = [];
		const params: (string | number)[] = [];
		if (selector.kind) {
			clauses.push("kind = ?");
			params.push(selector.kind);
		}
		if (selector.mode === "dead-lettered") {
			clauses.push("claim_state = 'dead_letter'");
			if (selector.olderThanMs !== undefined) {
				clauses.push("created_at <= ?");
				params.push(new Date(Date.parse(now) - selector.olderThanMs).toISOString());
			}
		} else {
			// all-unclaimed: pending or dead_letter, never processing/transferring/consumed.
			// Pending and dead_letter are age-filtered by SEPARATE branches — a shared
			// `created_at <= horizon` clause OR'd against `claim_state = 'dead_letter'`
			// would pass every dead letter through unconditionally, so --older-than could
			// never narrow dead letters. The two branches below are OR'd into one clause.
			//
			// Pending branch: peer-targeted pending rows are the durable spool-transfer
			// queue — an hour-old peer pending row is NOT residue, it is undelivered work
			// that reconnect will drain — so without --force only LOCAL_WORK_TARGET pending
			// rows are eligible; --force lifts the peer-pending exclusion. The pending floor
			// is a HARD gate without --force: --older-than can only NARROW the window (older
			// rows only), never reach younger than the floor. With --force, --older-than
			// applies as given.
			const pendingPreds: string[] = [];
			if (!selector.force) {
				pendingPreds.push("target_site_id = ?");
				params.push(LOCAL_WORK_TARGET);
			}
			const pendingFloorMs = selector.force
				? selector.olderThanMs
				: Math.max(selector.olderThanMs ?? PURGE_UNCLAIMED_FLOOR_MS, PURGE_UNCLAIMED_FLOOR_MS);
			if (pendingFloorMs !== undefined) {
				pendingPreds.push("created_at <= ?");
				params.push(new Date(Date.parse(now) - pendingFloorMs).toISOString());
			}
			const pendingBranch =
				pendingPreds.length > 0
					? `claim_state = 'pending' AND ${pendingPreds.join(" AND ")}`
					: "claim_state = 'pending'";
			// Dead-letter branch: rows of any target are terminal and carry no floor, but
			// --older-than still filters them by age when supplied — with no age argument
			// every dead letter is eligible.
			let deadLetterBranch = "claim_state = 'dead_letter'";
			if (selector.olderThanMs !== undefined) {
				deadLetterBranch += " AND created_at <= ?";
				params.push(new Date(Date.parse(now) - selector.olderThanMs).toISOString());
			}
			clauses.push(`((${pendingBranch}) OR (${deadLetterBranch}))`);
		}
		const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
		return db.run(`DELETE FROM durable_work${where}`, params).changes;
	});
}

export interface DurableWorkInspectionRow extends DurableWorkRow {
	age_ms: number;
}

/**
 * Reopen a dead letter without changing its delivery identity. The existing
 * `(kind, idempotency_key)` row remains the fence; a retired row is absent and
 * therefore cannot be resurrected by this operation.
 *
 * An `intake` row also loses its old `last_error`: the expiry sweep would keep it,
 * and {@link takeUndeliveredIntake} skips rows that failed for another reason.
 */
export function redriveDeadLetterDurableWork(
	db: Database,
	id: string,
	expiresAt: string | null,
): boolean {
	return instrument(
		"redrive",
		"unknown",
		() =>
			db.run(
				`UPDATE durable_work
			 SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL,
			     dead_lettered_at = NULL, expires_at = ?,
			     last_error = CASE WHEN kind = 'intake' THEN NULL ELSE last_error END
			 WHERE id = ? AND claim_state = 'dead_letter'`,
				[expiresAt, id],
			).changes === 1,
	);
}

/**
 * Peer-targeted pending rows the local host must drain over the spool. Excludes
 * the owning host's own local-consumer rows (those are claimed in-process, never
 * transferred) and the {@link LOCAL_WORK_TARGET} sentinel (dispatch wakeups,
 * likewise in-process-only). Ordered oldest-first for a stable reconnect drain,
 * mirroring {@link readUndelivered} for the relay outbox.
 */
export function readPendingPeerTargetedDurableWork(
	db: Database,
	ownSiteId: string,
	targetSiteId?: string,
): DurableWorkRow[] {
	if (targetSiteId) {
		return db
			.query(
				`SELECT * FROM durable_work WHERE claim_state = 'pending' AND target_site_id = ? AND target_site_id != ? AND target_site_id != ? ORDER BY created_at`,
			)
			.all(targetSiteId, ownSiteId, LOCAL_WORK_TARGET) as DurableWorkRow[];
	}
	return db
		.query(
			`SELECT * FROM durable_work WHERE claim_state = 'pending' AND target_site_id != ? AND target_site_id != ? ORDER BY created_at`,
		)
		.all(ownSiteId, LOCAL_WORK_TARGET) as DurableWorkRow[];
}

/**
 * Rows this host began transferring but has not yet had acknowledged. On
 * reconnect (or boot), these re-send to the target: the receiver's
 * `(kind, idempotency_key)` fence makes a redelivered transfer idempotent, so
 * resuming an in-flight transfer with the retained token is safe. Ordered
 * oldest-first. Boot recovery ({@link resetProcessingDurableWork}) touches only
 * `processing`, never `transferring`, so a crashed sender keeps its transfer
 * identity and resumes rather than double-inserting a fresh pending row.
 */
export function readTransferringDurableWork(db: Database, targetSiteId?: string): DurableWorkRow[] {
	if (targetSiteId) {
		return db
			.query(
				`SELECT * FROM durable_work WHERE claim_state = 'transferring' AND target_site_id = ? AND target_site_id != ? ORDER BY created_at`,
			)
			.all(targetSiteId, LOCAL_WORK_TARGET) as DurableWorkRow[];
	}
	return db
		.query(
			`SELECT * FROM durable_work WHERE claim_state = 'transferring' AND target_site_id != ? ORDER BY created_at`,
		)
		.all(LOCAL_WORK_TARGET) as DurableWorkRow[];
}

/** `last_error` {@link deadLetterExpiredDurableWork} stamps on a row that had none. */
const EXPIRED_LAST_ERROR = "expired";

/**
 * Retire the platform `intake` rows of a thread that could still start a turn here or on a
 * peer: waiting, being handled, in transfer, or dead-lettered in a way that
 * {@link reopenIntakeAwaitingSync} or {@link takeUndeliveredIntake} would run again (#1006).
 * A cancel calls this, so a message relayed before it starts no turn after it. The message
 * stays in the thread. With `receivedBefore` (this host's clock, which stamps `created_at`),
 * a row that reached this host at or after it is newer than the stop and is left alone. A row
 * that failed for another reason stays for the operator. Returns how many were retired.
 */
export function retireIntakeForThread(
	db: Database,
	threadId: string,
	receivedBefore?: string,
	now = new Date().toISOString(),
): number {
	return instrument(
		"retire-intake",
		"intake",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL
			 WHERE kind = 'intake' AND json_extract(payload, '$.thread_id') = ?
			   AND (claim_state IN ('pending', 'processing', 'transferring')
			     OR (claim_state = 'dead_letter' AND last_error IN (?, ?, ?)))${
							receivedBefore === undefined ? "" : " AND created_at < ?"
						}`,
				[
					now,
					threadId,
					EXPIRED_LAST_ERROR,
					TRANSFER_EXHAUSTED_LAST_ERROR,
					INTAKE_AWAITING_SYNC_LAST_ERROR,
					...(receivedBefore === undefined ? [] : [receivedBefore]),
				],
			).changes,
	);
}

/**
 * Peer-targeted rows of `kind` this host still holds as sender and never
 * handed off: `pending` (not yet sent), `transferring` (sent, unacknowledged),
 * or dead-lettered by the terminal expiry sweep at or after `expiredSince`.
 * The expiry rows are included because that sweep runs on its own timer: a row
 * can reach its `expires_at` before the caller's own staleness check fires, and
 * a caller that wants to recover the work must still see it. `expiredSince`
 * bounds how old a recovered expiry may be, so week-old dead letters are never
 * revived. Excludes the host's own local-consumer rows and the
 * {@link LOCAL_WORK_TARGET} sentinel. Oldest-first.
 */
export function listUndeliveredPeerDurableWorkByKind(
	db: Database,
	kind: string,
	ownSiteId: string,
	expiredSince: string,
): DurableWorkRow[] {
	return db
		.query(
			`SELECT * FROM durable_work WHERE kind = ?
			 AND (claim_state IN ('pending', 'transferring')
			   OR (claim_state = 'dead_letter' AND last_error = ? AND dead_lettered_at >= ?))
			 AND target_site_id != ? AND target_site_id != ? ORDER BY created_at`,
		)
		.all(kind, EXPIRED_LAST_ERROR, expiredSince, ownSiteId, LOCAL_WORK_TARGET) as DurableWorkRow[];
}

/**
 * Exclusive take of a row returned by {@link listUndeliveredPeerDurableWorkByKind}
 * for redelivery elsewhere: a `pending`/`transferring` row is dead-lettered
 * with `reason`, and an expiry dead letter has its `last_error` replaced by
 * `reason` so it is never taken twice. The single conditional UPDATE is the
 * compare-and-swap against a racing transfer ack, the expiry sweep, and a
 * concurrent take. Returns whether this caller won the row.
 */
export function takeUndeliveredDurableWork(
	db: Database,
	id: string,
	reason: string,
	now = new Date().toISOString(),
): boolean {
	return instrument(
		"dead-letter",
		"unknown",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'dead_letter', claim_token = NULL, claimed_at = NULL,
				 last_error = ?, dead_lettered_at = COALESCE(dead_lettered_at, ?), expires_at = ?
				 WHERE id = ? AND (claim_state IN ('pending', 'transferring')
				   OR (claim_state = 'dead_letter' AND last_error = ?))`,
				[
					reason,
					now,
					new Date(Date.parse(now) + DEAD_LETTER_RETENTION_MS).toISOString(),
					id,
					EXPIRED_LAST_ERROR,
				],
			).changes === 1,
	);
}

/**
 * A relayed platform message older than this gets no turn (#995). The age counts
 * from when the message was stored, not from when its relay failed. It leaves room
 * for two relay hops and one recovery pass; the message stays in the thread.
 */
export const INTAKE_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * `last_error` of an `intake` row its host must run but cannot yet: the spool
 * delivered it before the changelog brought its thread or message. The row stays a
 * dead letter, so it blocks no other message, until {@link reopenIntakeAwaitingSync}
 * or {@link takeUndeliveredIntake} finds both here (#1001).
 */
export const INTAKE_AWAITING_SYNC_LAST_ERROR = "waiting for the thread and message to sync";

/** Park a claimed `intake` row until its thread and message sync. Waiting is no failed attempt. */
export function parkIntakeAwaitingSync(
	db: Database,
	id: string,
	claimToken: string,
	now = new Date().toISOString(),
): boolean {
	return instrument(
		"park-intake",
		"intake",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'dead_letter', claim_token = NULL, claimed_at = NULL,
				 last_error = ?, dead_lettered_at = ?, expires_at = ?,
				 attempt_count = MAX(attempt_count - 1, 0)
				 WHERE id = ? AND kind = 'intake' AND claim_state = 'processing' AND claim_token = ?`,
				[
					INTAKE_AWAITING_SYNC_LAST_ERROR,
					now,
					new Date(Date.parse(now) + DEAD_LETTER_RETENTION_MS).toISOString(),
					id,
					claimToken,
				],
			).changes === 1,
	);
}

/**
 * Return parked `intake` rows to `pending` if their thread and message are both here
 * now, with a fresh relay deadline. The consumer that claims them applies the age
 * limit. A row another pass already took is left alone.
 */
export function reopenIntakeAwaitingSync(
	db: Database,
	ids: readonly string[],
	now = new Date().toISOString(),
): number {
	if (ids.length === 0) return 0;
	return instrument(
		"reopen-intake",
		"intake",
		() =>
			db.run(
				`UPDATE durable_work SET claim_state = 'pending', last_error = NULL,
				 dead_lettered_at = NULL, expires_at = ?
				 WHERE id IN (SELECT value FROM json_each(?))
				   AND kind = 'intake' AND claim_state = 'dead_letter' AND last_error = ?
				   AND EXISTS (SELECT 1 FROM threads t
				     WHERE t.id = json_extract(durable_work.payload, '$.thread_id'))
				   AND EXISTS (SELECT 1 FROM messages m
				     WHERE m.id = json_extract(durable_work.payload, '$.message_id'))`,
				[
					new Date(Date.parse(now) + RPC_REQUEST_TTL_MS).toISOString(),
					JSON.stringify(ids),
					INTAKE_AWAITING_SYNC_LAST_ERROR,
				],
			).changes,
	);
}

/** How long past its deadline a resent `intake` transfer may still wait for its acknowledgement. */
const INTAKE_RESEND_GRACE_MS = 2 * 60 * 1000;

/**
 * Restart the acknowledgement wait of `intake` rows a reconnect just sent again, so
 * {@link takeUndeliveredIntake} does not run a message the peer is accepting (#1001).
 * The token stays, so an acknowledgement of either send retires the row. A peer that
 * keeps reconnecting cannot hold a message back past {@link INTAKE_RESEND_GRACE_MS}.
 */
export function restartIntakeTransferWait(
	db: Database,
	ids: readonly string[],
	now = new Date().toISOString(),
): number {
	if (ids.length === 0) return 0;
	return instrument(
		"transfer-resend",
		"intake",
		() =>
			db.run(
				`UPDATE durable_work SET claimed_at = ?
				 WHERE kind = 'intake' AND claim_state = 'transferring'
				   AND (expires_at IS NULL OR expires_at > ?)
				   AND id IN (${ids.map(() => "?").join(", ")})`,
				[now, new Date(Date.parse(now) - INTAKE_RESEND_GRACE_MS).toISOString(), ...ids],
			).changes,
	);
}

/**
 * Take every platform `intake` row this host still holds whose relay is over
 * (#995): past its deadline, or dead-lettered because it expired or its
 * transfers were never acknowledged. Each returned row now carries `reason` as
 * its `last_error`, so neither a second pass nor the reconnect redrive picks it
 * up again, and the caller must run it here.
 *
 * A row still in transfer is taken only once its acknowledgement is overdue.
 * Messages sent before `sentSince` are left alone, however recently their relay
 * failed. A row whose thread or message is not in this database yet is left for a
 * later pass, because its turn could not see the message (#1001).
 */
export function takeUndeliveredIntake(
	db: Database,
	reason: string,
	sentSince: string,
	now: string,
): DurableWorkRow[] {
	return instrument(
		"take-undelivered",
		"intake",
		() =>
			db
				.query(
					`UPDATE durable_work SET claim_state = 'dead_letter', claim_token = NULL, claimed_at = NULL,
					 last_error = ?, dead_lettered_at = COALESCE(dead_lettered_at, ?), expires_at = ?
					 WHERE kind = 'intake'
					   AND ((claim_state = 'pending' AND expires_at <= ?)
					     OR (claim_state = 'transferring' AND expires_at <= ?
					       AND (claimed_at IS NULL OR claimed_at <= ?))
					     OR (claim_state = 'dead_letter' AND last_error IN (?, ?, ?)))
					   AND EXISTS (SELECT 1 FROM threads t
					     WHERE t.id = json_extract(durable_work.payload, '$.thread_id'))
					   AND (SELECT m.created_at FROM messages m
					      WHERE m.id = json_extract(durable_work.payload, '$.message_id')) >= ?
					 RETURNING *`,
				)
				.all(
					reason,
					now,
					new Date(Date.parse(now) + DEAD_LETTER_RETENTION_MS).toISOString(),
					now,
					now,
					transferStaleBefore(now),
					EXPIRED_LAST_ERROR,
					TRANSFER_EXHAUSTED_LAST_ERROR,
					INTAKE_AWAITING_SYNC_LAST_ERROR,
					sentSince,
				) as DurableWorkRow[],
	);
}
