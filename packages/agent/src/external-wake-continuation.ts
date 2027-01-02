import type { Database } from "bun:sqlite";
import {
	consumePendingDispatchByIdempotencyKey,
	findHostRoutingRowById,
	findMessageById,
	insertDurableWork,
	insertMessageRow,
	isHostFresh,
	LOCAL_WORK_TARGET,
	PLATFORM_HOST_STALE_THRESHOLD_MS,
	readExternalWakeSend,
	withTx,
} from "@bound/core";
import type {
	ContinuationNotifyWakeupPayload,
	ContinuationRecord,
	Message,
	MessageRole,
} from "@bound/shared";

/**
 * #1085 piece 14d (R-ET36, R-ET37), starting host. Why a continuation was not taken:
 * no send record for the wake, a sender other than the wake's route host, a thread
 * other than the wake's, a wake already settled stopped or interrupted, or one whose
 * continuation (or result) was already accepted.
 */
type ContinuationRejection =
	"unknown_wake" | "wrong_sender" | "wrong_thread" | "not_answerable" | "already_accepted";

/**
 * `redeliver`: the wake's continuation was already accepted, and the notification that
 * starts its turn may not have been queued (a crash between the two): the receiver queues
 * it again under the same `continuation:<wake_id>` key, which adds nothing if it exists.
 */
export type ContinuationAcceptance =
	| { accepted: true; stored: number }
	| { accepted: false; reason: ContinuationRejection; redeliver?: true };

/** States in which an answer from the route host is still awaited (R-ET37); all else is refused. */
const ANSWERABLE_STATES: ReadonlySet<string> = new Set(["sending", "accepted", "uncertain"]);

/**
 * Accept a continuation only for a wake this host sent, only from that wake's route
 * host, only once, and never after the wake settled stopped or interrupted (R-ET37).
 * The record is settled `result_received` with `answer_kind = 'continuation'` in the
 * same transaction that stores the carried rows, each under its own ID; a row already
 * present is left as it is, so storing the rows again changes nothing (R-ET36).
 */
export function acceptExternalWakeContinuation(
	db: Database,
	siteId: string,
	sourceSiteId: string | null,
	wake: ContinuationNotifyWakeupPayload,
	now: string = new Date().toISOString(),
): ContinuationAcceptance {
	return withTx(
		db,
		(): ContinuationAcceptance => {
			const entry = readExternalWakeSend(db, wake.wake_id);
			if (!entry) return { accepted: false, reason: "unknown_wake" };
			if (!entry.route_site_id || entry.route_site_id !== sourceSiteId)
				return { accepted: false, reason: "wrong_sender" };
			if (entry.thread_id !== wake.thread_id) return { accepted: false, reason: "wrong_thread" };
			if (entry.state === "result_received")
				return entry.answer_kind === "continuation"
					? { accepted: false, reason: "already_accepted", redeliver: true }
					: { accepted: false, reason: "already_accepted" };
			if (!ANSWERABLE_STATES.has(entry.state)) return { accepted: false, reason: "not_answerable" };
			const settled = db.run(
				`UPDATE external_wake_sends SET state = 'result_received', transfer_token = NULL, modified_at = ?,
				 answer_kind = 'continuation', turn_id = ?, answer_status = 'continued'
				 WHERE wake_id = ? AND state = ?`,
				[now, wake.continues, wake.wake_id, entry.state],
			).changes;
			if (settled !== 1) return { accepted: false, reason: "already_accepted" };
			let stored = 0;
			for (const record of wake.records) {
				if (findMessageById(db, record.id)) continue;
				insertMessageRow(db, toMessageRow(wake.thread_id, record, sourceSiteId), siteId);
				stored++;
			}
			return { accepted: true, stored };
		},
		{ immediate: true },
	);
}

function toMessageRow(threadId: string, record: ContinuationRecord, hostOrigin: string): Message {
	return {
		id: record.id,
		thread_id: threadId,
		role: record.role as MessageRole,
		content: record.content,
		model_id: record.model_id ?? null,
		tool_name: record.tool_name ?? null,
		created_at: record.created_at,
		modified_at: record.created_at,
		host_origin: hostOrigin,
		exit_code: record.exit_code ?? null,
		metadata: record.metadata ?? null,
		deleted: 0,
	};
}

/**
 * #1085 piece 14d (R-ET36), starting host: a live run that waited on `wakeId` takes the
 * continuation over itself, so the `continuation:<wakeId>` notification starts no second
 * turn. A queued row is consumed; when none is queued yet, a consumed row is written under
 * the same key, so a later delivery adds nothing. False: the notification was already
 * claimed (its turn is running or ran), so the waiting run must not continue the work.
 */
export function takeOverExternalWakeContinuation(
	db: Database,
	threadId: string,
	wakeId: string,
): boolean {
	const key = `continuation:${wakeId}`;
	return withTx(db, () => {
		insertDurableWork(db, {
			id: crypto.randomUUID(),
			target_site_id: LOCAL_WORK_TARGET,
			kind: "dispatch_message",
			payload: JSON.stringify({
				message_id: key,
				thread_id: threadId,
				event_type: "notification",
				event_payload: JSON.stringify({ kind: "external_turn_continuation", wake_id: wakeId }),
			}),
			idempotency_key: key,
		});
		return consumePendingDispatchByIdempotencyKey(db, key) === 1;
	});
}

export interface ContinuationWakeInput {
	threadId: string;
	turnId: string;
	wakeId: string;
	/** The host that sent the wake; the continuation goes back to it. */
	startingSiteId: string;
	records: ContinuationRecord[];
	now?: number;
	staleMs?: number;
}

/**
 * #1085 piece 14d (R-ET36), route host: the continuation wake for an external turn whose
 * work continues on a native route. Null when the starting host is not live under the
 * election's staleness rule: no wake is sent and the caller marks the turn interrupted.
 * Not yet called by the live consumer (the final cutover slice wires it).
 */
export function buildExternalWakeContinuation(
	db: Database,
	input: ContinuationWakeInput,
): ContinuationNotifyWakeupPayload | null {
	const host = findHostRoutingRowById(db, input.startingSiteId);
	const now = input.now ?? Date.now();
	if (!host || !isHostFresh(host, now, input.staleMs ?? PLATFORM_HOST_STALE_THRESHOLD_MS))
		return null;
	return {
		thread_id: input.threadId,
		continues: input.turnId,
		wake_id: input.wakeId,
		records: input.records,
		idempotency_key: `continuation:${input.wakeId}`,
	};
}
