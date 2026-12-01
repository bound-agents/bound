import type { Advisory, AdvisoryStatus, AdvisoryType } from "./types.js";

/** Which kind of advisory change an `advisory:changed` event describes. */
export type AdvisoryTransition = "created" | "status" | "deleted";

/**
 * Payload of the `advisory:changed` event (#343). Emitted after the advisory
 * write commits, locally by the advisory helpers and remotely by the sync
 * transport when it applies a synced advisory row.
 */
export interface AdvisoryChangedEvent {
	id: string;
	type: AdvisoryType;
	title: string;
	status: AdvisoryStatus | "deleted";
	transition: AdvisoryTransition;
	resolved_by: string | null;
	resolution_note: string | null;
	/**
	 * Dedup discriminator: `resolved_at ?? defer_until ?? proposed_at`. It moves
	 * only on a transition, so a replayed row or an edit to another column maps
	 * to the same stamp and the same delivery idempotency key.
	 */
	stamp: string;
}

/** Statuses an advisory never leaves. A delete of a row in one of these emits nothing. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["applied", "dismissed"]);

/** Statuses that also fire the catch-all `advisory:resolved:<id>` key. */
const RESOLVING_STATUSES: ReadonlySet<string> = new Set([
	"approved",
	"dismissed",
	"applied",
	"deferred",
]);

export function buildAdvisoryChangedEvent(
	advisory: Advisory,
	transition: AdvisoryTransition,
): AdvisoryChangedEvent {
	return {
		id: advisory.id,
		type: advisory.type,
		title: advisory.title,
		status: transition === "deleted" ? "deleted" : advisory.status,
		transition,
		resolved_by: advisory.resolved_by ?? null,
		resolution_note: advisory.resolution_note ?? null,
		stamp: advisory.resolved_at ?? advisory.defer_until ?? advisory.proposed_at,
	};
}

/**
 * Classify a committed advisory row that arrived through sync. Returns null when
 * the change must not emit: a soft-delete of a row that was already terminal
 * (`applied`/`dismissed`), whose `resolved` waiters woke at the transition.
 * A live `proposed` row whose `proposed_at` equals `modified_at` is a creation;
 * any other live row is a status change (non-status edits collapse into the
 * same stamp and dedupe at delivery).
 */
export function classifyAppliedAdvisory(advisory: Advisory): AdvisoryTransition | null {
	if (advisory.deleted === 1) {
		return TERMINAL_STATUSES.has(advisory.status) ? null : "deleted";
	}
	if (advisory.status === "proposed" && advisory.proposed_at === advisory.modified_at) {
		return "created";
	}
	return "status";
}

/**
 * Whether a synced advisory row arrived as an `applied -> proposed` reopen
 * (#348). {@link classifyAppliedAdvisory} folds a reopen into a plain `status`
 * change, which never wakes an `advisory:created:<type>` triager — the signal a
 * recurrence after `applied` must raise. With the prior row known (a live
 * changelog push over a copy this host already held), the transition is
 * explicit. On an initial backfill / snapshot seed no prior row was observed,
 * so a `proposed` row whose `modified_at` has advanced past its `proposed_at`
 * and which carries a `resolution_note` is treated as a reopen; an ordinary
 * first-time `proposed` row (`proposed_at === modified_at`, no note) and a
 * plain `proposed -> proposed` edit are not, so neither false-wakes a triager.
 */
export function isAdvisoryReopen(
	row: Advisory,
	previousRow: Record<string, unknown> | null | undefined,
): boolean {
	if (row.status !== "proposed") return false;
	if (previousRow != null) return previousRow.status === "applied";
	return row.proposed_at !== row.modified_at && (row.resolution_note ?? "").trim() !== "";
}

/** Whether soft-deleting a row in `status` must emit a terminal `deleted` event. */
export function advisoryDeleteEmits(status: string): boolean {
	return !TERMINAL_STATUSES.has(status);
}

/**
 * Event-task trigger keys an advisory change fires:
 * - created: `advisory:created:<type>`
 * - status: `advisory:<status>:<id>`, plus `advisory:resolved:<id>` for
 *   approved/dismissed/applied/deferred
 * - deleted: `advisory:resolved:<id>`
 */
export function deriveAdvisoryEventKeys(event: AdvisoryChangedEvent): string[] {
	switch (event.transition) {
		case "created":
			return [`advisory:created:${event.type}`];
		case "deleted":
			return [`advisory:resolved:${event.id}`];
		case "status": {
			const keys = [`advisory:${event.status}:${event.id}`];
			if (RESOLVING_STATUSES.has(event.status)) keys.push(`advisory:resolved:${event.id}`);
			return keys;
		}
	}
}
