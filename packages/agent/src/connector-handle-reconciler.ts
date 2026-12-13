import type { Database } from "bun:sqlite";
import type { DarkConnectorHandle } from "@bound/core";
import {
	findConnectorHandleIncludingDeleted,
	findDarkConnectorHandles,
	findTaskById,
	listAdvisoriesByType,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { createAdvisory, hasAdvisoryWithTitle, softDeleteAdvisory } from "./advisories";
import { RECONCILE_STALE_AFTER_MS, type ReconcilerLogger } from "./stale-reconcile";

const ADVISORY_TYPE = "general" as const;
const TITLE_PREFIX = "Connector subscription dark: ";

export interface ReconcileDarkConnectorHandlesOptions {
	/** How long a handle and its task must be settled before the pair counts as dark. */
	staleAfterMs?: number;
	/** Injectable clock for deterministic tests. */
	now?: Date;
	logger?: ReconcilerLogger;
	eventBus?: TypedEventEmitter;
}

export interface ReconcileDarkConnectorHandlesResult {
	/** Dark connector handles that got a (deduplicated) advisory this sweep. */
	advisoriesRaised: number;
	/** This host's outstanding dark-handle advisories retired because current state no longer backs them. */
	advisoriesRetired: number;
}

/**
 * Catch-of-last-resort for connector-handle subscriptions (the connector-side
 * analogue of `reconcileStaleWebhookIntake`).
 *
 * A platform connector subscription is a `connector_handles` row bound to a
 * `type: "event"` task (`connector_handles.task_id`). When that task goes dark
 * (cancelled, soft-deleted, or lost entirely) but the handle stays live, the
 * subscription silently stops firing: the connector still emits the event, but
 * no task consumes it.
 *
 * `findTaskInfraBinding` prevents new occurrences by refusing to cancel a task a
 * live handle points at. This sweep is the paired detector for states that slip
 * past the guard. It has no dead-letter branch: stale `connector_intake` rows are
 * drained by `reconcileStaleWebhookIntake`; this sweep only surfaces the dark
 * subscription. It never recreates or rebinds a subscription itself.
 *
 * Reads synced tables (`connector_handles` ⋈ `tasks`), so it can run on any host,
 * and a host's replica can lag: a sanctioned teardown's task tombstone may land
 * before its handle tombstone. Detection therefore requires both rows to be
 * settled, and every sweep first revalidates this host's outstanding notices
 * against current handle state, retiring any whose handle has since been
 * tombstoned, rebound to another task, or whose task is live again. Only rows
 * this host created are retired, so a peer with a lagging replica cannot
 * ping-pong another host's notice; each host retires its own once it converges.
 *
 * Raises are deduped by title across all non-deleted statuses, so an applied
 * advisory is not re-raised and redundant raises converge when more than one
 * host runs the sweep.
 */
export function reconcileDarkConnectorHandles(
	db: Database,
	siteId: string,
	options: ReconcileDarkConnectorHandlesOptions = {},
): ReconcileDarkConnectorHandlesResult {
	const now = options.now ?? new Date();
	const staleAfterMs = options.staleAfterMs ?? RECONCILE_STALE_AFTER_MS;
	const staleBeforeIso = new Date(now.getTime() - staleAfterMs).toISOString();
	const logger = options.logger;

	const advisoriesRetired = retireStaleNotices(db, siteId, options.eventBus, logger);

	const dark = findDarkConnectorHandles(db, staleBeforeIso);
	let advisoriesRaised = 0;

	for (const handle of dark) {
		const title = titleFor(handle);
		if (hasAdvisoryWithTitle(db, title)) continue;

		createAdvisory(
			db,
			{
				type: ADVISORY_TYPE,
				status: "proposed",
				title,
				detail: detailFor(handle),
				action: actionFor(handle),
				impact: `Inbound '${handle.event_name}' events on connector '${handle.server_name}' go unanswered until the subscription is rebound to a live task.`,
				evidence: JSON.stringify({
					handle_id: handle.handle_id,
					server_name: handle.server_name,
					event_name: handle.event_name,
					task_id: handle.task_id,
					reason: handle.reason,
					thread_id: handle.thread_id,
					stale_after_ms: staleAfterMs,
				}),
			},
			siteId,
			null,
			options.eventBus,
		);
		advisoriesRaised++;
		logger?.warn("[relay] Raised advisory for dark connector handle", {
			handleId: handle.handle_id,
			server: handle.server_name,
			event: handle.event_name,
			reason: handle.reason,
		});
	}

	return { advisoriesRaised, advisoriesRetired };
}

/**
 * Soft-delete this host's open dark-handle notices whose guidance no longer
 * matches current replicated state. Operator-resolved (applied/dismissed) rows
 * are left for the normal prune.
 */
function retireStaleNotices(
	db: Database,
	siteId: string,
	eventBus: TypedEventEmitter | undefined,
	logger: ReconcilerLogger | undefined,
): number {
	let retired = 0;
	for (const advisory of listAdvisoriesByType(db, ADVISORY_TYPE)) {
		if (!advisory.title.startsWith(TITLE_PREFIX)) continue;
		if (advisory.created_by !== siteId) continue;
		if (advisory.status === "applied" || advisory.status === "dismissed") continue;

		const evidence = parseEvidence(advisory.evidence);
		if (!evidence) continue;

		const why = staleReason(db, evidence);
		if (!why) continue;

		softDeleteAdvisory(db, advisory.id, siteId, eventBus);
		retired++;
		logger?.info("[relay] Retired stale dark connector handle advisory", {
			advisoryId: advisory.id,
			handleId: evidence.handle_id,
			why,
		});
	}
	return retired;
}

function parseEvidence(raw: string | null): { handle_id: string; task_id: string } | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { handle_id?: unknown; task_id?: unknown };
		if (typeof parsed.handle_id !== "string" || typeof parsed.task_id !== "string") return null;
		return { handle_id: parsed.handle_id, task_id: parsed.task_id };
	} catch {
		return null;
	}
}

function staleReason(
	db: Database,
	evidence: { handle_id: string; task_id: string },
): "handle-retired" | "handle-rebound" | "task-live" | null {
	const handle = findConnectorHandleIncludingDeleted(db, evidence.handle_id);
	if (!handle || handle.deleted === 1) return "handle-retired";
	if (handle.task_id !== evidence.task_id) return "handle-rebound";
	const task = findTaskById(db, evidence.task_id);
	if (task && task.deleted === 0 && task.status !== "cancelled") return "task-live";
	return null;
}

function titleFor(handle: DarkConnectorHandle): string {
	return `${TITLE_PREFIX}${handle.server_name}:${handle.event_name} handle ${handle.handle_id}`;
}

function detailFor(handle: DarkConnectorHandle): string {
	const reasonText = {
		cancelled: `its backing event task (${handle.task_id}) was cancelled`,
		deleted: `its backing event task (${handle.task_id}) was soft-deleted`,
		missing: `its backing event task (${handle.task_id}) no longer exists`,
	}[handle.reason];
	return `The live connector handle ${handle.handle_id} (${handle.server_name}:${handle.event_name}) is dark: ${reasonText}. The connector still emits the event but no task consumes it, so the subscription silently stops firing. In this host's replica the handle is not soft-deleted, so this looks like an orphaned binding rather than a sanctioned teardown. If the handle's tombstone arrives later, this advisory retires on its own.`;
}

function actionFor(handle: DarkConnectorHandle): string {
	return `Confirm handle ${handle.handle_id} is still live (not soft-deleted) in the converged cluster view before acting. If the '${handle.event_name}' subscription on connector '${handle.server_name}' should keep firing, detach the orphaned handle and re-attach it so a fresh live event task backs it. If it was retired, detaching alone clears this advisory. Bound does not recreate the subscription automatically.`;
}
