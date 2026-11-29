import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	findAdvisoryById,
	findHostSiteIdById,
	insertDurableWork,
	listEventTasksByTrigger,
	updateRow,
} from "@bound/core";
import {
	type AdvisoryChangedEvent,
	type AdvisoryTransition,
	type Logger,
	PASSIVE_INTAKE_TTL_MS,
	type Task,
	type TypedEventEmitter,
	buildAdvisoryChangedEvent,
	deriveAdvisoryEventKeys,
	formatError,
} from "@bound/shared";

/**
 * Event-task statuses an advisory change delivers to. `claimed`/`running`
 * tasks get the intake row too: `resetEventTask` counts pending intake and
 * re-arms the task, so a mid-run arrival is not stranded.
 */
const DELIVERABLE_TASK_STATUSES = ["pending", "claimed", "running"] as const;

/**
 * Re-read a committed advisory row and emit `advisory:changed` (#343). Callers
 * invoke this after the write commits (invariant #6), never inside a caller's
 * transaction. No-op when no bus is supplied or the row is gone.
 */
export function emitAdvisoryChanged(
	db: Database,
	eventBus: TypedEventEmitter | undefined,
	advisoryId: string,
	transition: AdvisoryTransition,
): void {
	if (!eventBus) return;
	const row = findAdvisoryById(db, advisoryId);
	if (!row) return;
	eventBus.emit("advisory:changed", buildAdvisoryChangedEvent(row, transition));
}

/**
 * Emit the events for a friction signature that recurred after `applied` and
 * was reopened to `proposed` (#343): a `status` change for per-id waiters, and
 * a `created` event so a triager subscribed to `advisory:created:friction`
 * looks at it again. Both carry `modified_at` as the stamp. The default stamp
 * of a reopened row (`proposed_at`, since `resolved_at` was cleared) equals
 * the one its original creation used, so the delivery idempotency key would
 * swallow the triage wakeup, and a second recurrence would collide with the
 * first.
 */
export function emitAdvisoryReopened(
	db: Database,
	eventBus: TypedEventEmitter | undefined,
	advisoryId: string,
): void {
	if (!eventBus) return;
	const row = findAdvisoryById(db, advisoryId);
	if (!row) return;
	for (const transition of ["status", "created"] as const) {
		eventBus.emit("advisory:changed", {
			...buildAdvisoryChangedEvent(row, transition),
			stamp: row.modified_at,
		});
	}
}

/**
 * Agent-authored friction entries skip triage (#343): a `created` event for a
 * friction row whose `action` is already filled in, stamped with the row's own
 * `proposed_at` (a first creation, not a reopen), wakes no
 * `advisory:created:friction` listener. Read from the committed row, so the
 * rule holds on every host that receives it through sync.
 */
function skipsFrictionTriage(db: Database, event: AdvisoryChangedEvent): boolean {
	if (event.transition !== "created" || event.type !== "friction") return false;
	const row = findAdvisoryById(db, event.id);
	if (!row) return false;
	return (row.action ?? "").trim() !== "" && event.stamp === row.proposed_at;
}

/**
 * A task is delivered on its home host only, so every host that receives the
 * synced advisory row does not deliver the same wakeup. A task whose
 * `created_by` is not a cluster host (e.g. `system`) is delivered wherever the
 * event lands.
 */
function isHomeHost(db: Database, task: Task, siteId: string): boolean {
	if (!task.created_by || task.created_by === siteId) return true;
	return findHostSiteIdById(db, task.created_by) === null;
}

/**
 * Deliver one advisory change to every waiting `advisory:*` event task homed on
 * this host: write one local `advisory_event` intake row per task and key (the
 * scheduler folds it into the wakeup), then emit `connector:event` for rows
 * that were newly inserted. The idempotency key carries the transition and the
 * stamp, so a replayed row, a hub re-forward, or a local-plus-remote double
 * emission writes nothing the second time. Returns the number of rows written.
 */
export function deliverAdvisoryEvent(
	db: Database,
	eventBus: TypedEventEmitter,
	siteId: string,
	event: AdvisoryChangedEvent,
): number {
	if (skipsFrictionTriage(db, event)) return 0;
	let delivered = 0;
	for (const key of deriveAdvisoryEventKeys(event)) {
		for (const task of listEventTasksByTrigger(db, key, DELIVERABLE_TASK_STATUSES)) {
			if (!isHomeHost(db, task, siteId)) continue;

			let threadId = task.thread_id;
			if (!threadId) {
				// A tool-scheduled task has no thread until its first run. Assign it
				// now so the intake row's ref_id and the task's thread_id agree; the
				// scheduler creates the thread row on the run.
				threadId = randomUUID();
				updateRow(db, "tasks", task.id, { thread_id: threadId }, siteId);
			}

			const now = new Date();
			const inserted = insertDurableWork(db, {
				id: randomUUID(),
				target_site_id: siteId,
				kind: "advisory_event",
				payload: JSON.stringify({
					id: event.id,
					type: event.type,
					title: event.title,
					status: event.status,
					transition: event.transition,
					resolved_by: event.resolved_by,
					resolution_note: event.resolution_note,
					trigger_key: key,
				}),
				// The status rides with the transition: approve and apply inside one
				// millisecond share a resolved_at stamp but are distinct wakeups.
				idempotency_key: `advisory_event:${task.id}:${key}:${event.transition}:${event.status}:${event.stamp}`,
				expires_at: new Date(now.getTime() + PASSIVE_INTAKE_TTL_MS).toISOString(),
				ref_id: threadId,
				source_site: siteId,
				received_at: now.toISOString(),
			});
			if (!inserted) continue;
			delivered++;
			eventBus.emit("connector:event", {
				trigger_key: key,
				task_id: task.id,
				handle_id: "",
				batch_size: 1,
			});
		}
	}
	return delivered;
}

/**
 * Route every `advisory:changed` emission on this host into
 * {@link deliverAdvisoryEvent}. Registered once next to the connector-event
 * delivery so the scheduler's `onEvent` receives the resulting wakeups.
 */
export function registerAdvisoryEventDelivery(
	eventBus: TypedEventEmitter,
	db: Database,
	siteId: string,
	logger?: Pick<Logger, "warn">,
): void {
	eventBus.on("advisory:changed", (event) => {
		try {
			deliverAdvisoryEvent(db, eventBus, siteId, event);
		} catch (error) {
			logger?.warn("[advisory-events] Delivery failed", {
				advisoryId: event.id,
				transition: event.transition,
				error: formatError(error),
			});
		}
	});
}
