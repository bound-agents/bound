import type { Database } from "bun:sqlite";
import { PASSIVE_INTAKE_KINDS, RELAY_RESPONSE_KINDS } from "@bound/shared";
import { expressionBuilder, type NotNull, sql } from "kysely";
import type { BoundDatabase } from "../db-types";
import {
	type DurableWorkClaimState,
	type DurableWorkInspectionRow,
	type DurableWorkRow,
	LOCAL_WORK_TARGET,
} from "../durable-work";
import { getAll, getOne, queryBuilder } from "../query-builder";

/** `DurableWorkRow.claim_state` is the closed state union; the column is plain TEXT. */
const fullDurableWorkRows = () =>
	queryBuilder
		.selectFrom("durable_work")
		.selectAll()
		.$narrowType<{ claim_state: DurableWorkClaimState }>();

/** Guest diagnostics: project only aggregate metadata and never echo unknown kind text. */
export function summarizeDurableWork(db: Database, knownKinds: readonly string[]) {
	const eb = expressionBuilder<BoundDatabase, "durable_work">();
	const kind = eb.case().when("kind", "in", knownKinds).then(eb.ref("kind")).else("unknown").end();
	return getAll(
		db,
		queryBuilder
			.selectFrom("durable_work")
			.select((eb) => [
				kind.as("kind"),
				"claim_state",
				eb.fn.countAll<number>().as("count"),
				sql<
					number | null
				>`CAST((julianday('now') - julianday(MIN(created_at))) * 86400000 AS INTEGER)`.as(
					"oldest_age_ms",
				),
			])
			.groupBy(["claim_state", kind])
			.orderBy("kind")
			.orderBy("claim_state"),
	);
}

export function listDurableWorkForInspection(
	db: Database,
	staleBefore: string,
): DurableWorkInspectionRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.select(
				sql<number>`CAST((julianday('now') - julianday(created_at)) * 86400000 AS INTEGER)`.as(
					"age_ms",
				),
			)
			.where((eb) =>
				eb.or([
					eb("claim_state", "=", "dead_letter"),
					eb.and([
						eb("claim_state", "in", ["pending", "processing"]),
						eb("created_at", "<=", staleBefore),
					]),
					eb.and([
						eb("claim_state", "=", "transferring"),
						eb("claimed_at", "is not", null),
						eb("claimed_at", "<=", staleBefore),
					]),
				]),
			)
			.orderBy("created_at", "asc"),
	);
}

/** Pending request rows of `kind` addressed to `targetSiteId`, oldest first, skipping `skipIds`. */
export function listPendingDurableWorkForTarget(
	db: Database,
	targetSiteId: string,
	kind: string,
	skipIds: ReadonlySet<string>,
): DurableWorkRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.where("target_site_id", "=", targetSiteId)
			.where("kind", "=", kind)
			.where("claim_state", "=", "pending")
			.orderBy("created_at", "asc"),
	).filter((row) => !skipIds.has(row.id));
}

export function getDurableWork(db: Database, id: string): DurableWorkRow | null {
	return getOne(db, fullDurableWorkRows().where("id", "=", id));
}

export function listDeadLetterDurableWork(db: Database, kind: string): DurableWorkRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.where("kind", "=", kind)
			.where("claim_state", "=", "dead_letter")
			.orderBy("created_at"),
	);
}

/**
 * Earliest pending durable response row targeted at self for `refId`. Ordered
 * oldest-first so a redelivered response and its original resolve
 * deterministically to the same row identity. Scoped to `dispatch: "response"`
 * kinds so a request or cancel sharing the correlation id is never mistaken for
 * a response (R-DW10, R-DW13).
 */
export function readDurableResponseByRefId(
	db: Database,
	refId: string,
	ownSiteId: string,
): DurableWorkRow | null {
	return getOne(
		db,
		fullDurableWorkRows()
			.where("ref_id", "=", refId)
			.where("target_site_id", "in", [ownSiteId, LOCAL_WORK_TARGET])
			.where("claim_state", "=", "pending")
			.where("kind", "in", RELAY_RESPONSE_KINDS)
			.orderBy("created_at", "asc")
			.limit(1),
	);
}

/**
 * Step 6: pending `result`/`error` rows targeted at self whose `ref_id` has a
 * sent-wake record on this host, oldest first. Responses without a record are
 * never returned, so a native awaiter's row is left for it.
 */
export function listPendingExternalWakeAnswers(
	db: Database,
	ownSiteId: string,
	wakeId?: string,
): Array<{ id: string }> {
	let query = queryBuilder
		.selectFrom("durable_work")
		.select("id")
		.where("target_site_id", "=", ownSiteId)
		.where("claim_state", "=", "pending")
		.where("kind", "in", ["result", "error"])
		.where("ref_id", "in", (eb) => eb.selectFrom("external_wake_sends").select("wake_id"));
	if (wakeId !== undefined) query = query.where("ref_id", "=", wakeId);
	return getAll(db, query.orderBy("created_at", "asc"));
}

/**
 * Step 6: message-turn send records still awaiting an answer (`sending`,
 * `accepted`, `uncertain`), for the starting host's sweep. One read of the
 * local ledger; an empty ledger returns at once.
 */
export function listUnansweredMessageWakes(db: Database): Array<{ wake_id: string }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("external_wake_sends")
			.select("wake_id")
			.where("turn_kind", "=", "message")
			.where("state", "in", ["sending", "accepted", "uncertain"])
			.orderBy("created_at"),
	);
}

/** All pending durable response rows targeted at self for `streamId`, oldest first. */
export function readDurableResponsesByStreamId(
	db: Database,
	streamId: string,
	ownSiteId: string,
): DurableWorkRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.where("stream_id", "=", streamId)
			.where("target_site_id", "in", [ownSiteId, LOCAL_WORK_TARGET])
			.where("claim_state", "=", "pending")
			.where("kind", "in", RELAY_RESPONSE_KINDS)
			.orderBy("created_at", "asc"),
	);
}

/**
 * Durable REQUEST rows of `kind` targeted at self for `streamId`, oldest first.
 * The multipart assembler opts into consumed rows: an incomplete fragment is
 * acknowledged but its bytes remain staged until the full set arrives. Those
 * rows are assembly inputs only; the remaining live siblings still fence launch.
 * Response rows are never included.
 */
export function readDurablePartsByStreamId(
	db: Database,
	streamId: string,
	ownSiteId: string,
	kind: string,
	includeStagedParts = false,
): DurableWorkRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.where("stream_id", "=", streamId)
			.where("target_site_id", "in", [ownSiteId, LOCAL_WORK_TARGET])
			.where(
				"claim_state",
				"in",
				includeStagedParts ? ["pending", "processing", "consumed"] : ["pending", "processing"],
			)
			.where("kind", "=", kind)
			.orderBy("created_at", "asc"),
	);
}

/**
 * Whether a requester's `cancel` for `requestId` reached this host, in any
 * claim state. The executor acknowledges a cancel as soon as it lands, so the
 * consumed row is the durable record that still suppresses a launch after a
 * restart drops the in-memory cancel set.
 */
export function hasDurableCancelForRequest(
	db: Database,
	requestId: string,
	ownSiteId: string,
): boolean {
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("durable_work")
				.select("id")
				.where("kind", "=", "cancel")
				.where("ref_id", "=", requestId)
				.where("target_site_id", "in", [ownSiteId, LOCAL_WORK_TARGET])
				.limit(1),
		) !== null
	);
}

export interface StalePendingIntakeDurableWorkGroup {
	ref_id: string;
	kind: string;
	count: number;
	oldest_received_at: string;
}

/**
 * Finds pending passive-intake durable work older than the recovery threshold,
 * grouped by the binding thread. `received_at` is the source-event timestamp;
 * pre-provenance rows use `created_at` as their recovery age.
 */
export function findStalePendingIntakeDurableWork(
	db: Database,
	kind: string,
	staleBeforeIso: string,
): StalePendingIntakeDurableWorkGroup[] {
	const receivedOrCreated = sql<string>`COALESCE(received_at, created_at)`;
	return getAll(
		db,
		queryBuilder
			.selectFrom("durable_work")
			.select((eb) => [
				"ref_id",
				"kind",
				eb.fn.countAll<number>().as("count"),
				eb.fn.min<string>(receivedOrCreated).as("oldest_received_at"),
			])
			.where("claim_state", "=", "pending")
			.where("kind", "=", kind)
			.where("ref_id", "is not", null)
			.where(receivedOrCreated, "<", staleBeforeIso)
			.groupBy("ref_id")
			.orderBy("oldest_received_at", "asc")
			.$narrowType<{ ref_id: NotNull }>(),
	);
}

export function listPendingIntakeDurableWork(
	db: Database,
	kind: string,
	refId: string,
): DurableWorkRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.where("kind", "=", kind)
			.where("ref_id", "=", refId)
			.where("claim_state", "=", "pending")
			.orderBy(sql`COALESCE(received_at, created_at)`, "asc"),
	);
}

export function listPendingIntakeDurableWorkForRef(db: Database, refId: string): DurableWorkRow[] {
	return getAll(
		db,
		fullDurableWorkRows()
			.where("ref_id", "=", refId)
			.where("kind", "in", PASSIVE_INTAKE_KINDS)
			.where("claim_state", "=", "pending")
			.orderBy(sql`COALESCE(received_at, created_at)`, "asc"),
	);
}

export function countPendingIntakeDurableWork(db: Database, refId: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("durable_work")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("ref_id", "=", refId)
			.where("kind", "in", PASSIVE_INTAKE_KINDS)
			.where("claim_state", "=", "pending"),
	);
	return row?.count ?? 0;
}

/**
 * Count peer-targeted rows that must drain before a hub switch: pending rows and
 * transferring rows whose sender copies remain durable until receiver acknowledgement.
 * Excludes LOCAL_WORK_TARGET sentinel rows (in-process dispatch wakeups) — they
 * never transfer, so they must not block a hub switch.
 */
export function countPendingPeerTargetedDurableWork(db: Database, ownSiteId: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("durable_work")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("target_site_id", "!=", ownSiteId)
			.where("target_site_id", "!=", LOCAL_WORK_TARGET)
			.where("claim_state", "in", ["pending", "transferring"]),
	);
	return row?.count ?? 0;
}
