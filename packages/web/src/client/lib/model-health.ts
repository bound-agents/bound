/**
 * Shared route-health vocabulary for the model picker, Settings › Models, and
 * the health dot. "degraded" (amber) means only backing-off / retrying routes
 * can serve; it is distinct from a model's fallback policy.
 */

export type ModelHealthState = "healthy" | "degraded" | "none" | "unknown";

export interface HealthRoute {
	drained: boolean;
	health: "healthy" | "backoff" | "half_open" | "unknown";
	next_trial_at?: number | null;
	health_source?: "local" | "remote" | null;
	health_observed_at?: number | null;
	health_unknown_reason?: string | null;
}

/** Operator-facing text for each server-reported unknown-health reason. */
const UNKNOWN_HEALTH_REASON_LABELS: Record<string, string> = {
	no_local_backend: "no local backend serves this route",
	peer_health_unavailable: "this host cannot ask peers for health",
	heartbeat_stale: "host heartbeat is stale",
	no_snapshot_yet: "no health report from the host yet",
	fetch_failed: "health request to the host failed",
	fetch_timed_out: "health request to the host timed out",
	route_not_in_snapshot: "host did not report this route",
};

/** Why a route reads Unknown, or null when its health is known or no reason was sent. */
function unknownHealthReason(r: HealthRoute): string | null {
	if (r.drained || r.health !== "unknown" || !r.health_unknown_reason) return null;
	return UNKNOWN_HEALTH_REASON_LABELS[r.health_unknown_reason] ?? r.health_unknown_reason;
}

/** Age of a peer-reported observation, e.g. "reported 3m ago"; null for local or unknown health. */
function observedAgeLabel(r: HealthRoute, at: number): string | null {
	if (r.drained || r.health === "unknown" || r.health_source !== "remote") return null;
	if (r.health_observed_at == null) return null;
	const secs = Math.max(0, Math.round((at - r.health_observed_at) / 1000));
	const span = secs >= 60 ? `${Math.round(secs / 60)}m` : `${secs}s`;
	return `reported ${span} ago`;
}

/**
 * Route health text with its context: the unknown reason, or the age of a
 * peer-reported observation. "Unknown (host heartbeat is stale)".
 */
export function routeHealthDetail(r: HealthRoute, at: number): string {
	const label = routeHealthLabel(r, at);
	const extra = unknownHealthReason(r) ?? observedAgeLabel(r, at);
	return extra ? `${label} (${extra})` : label;
}

export const HEALTH_STATE_LABELS: Record<ModelHealthState, string> = {
	healthy: "Healthy",
	degraded: "Degraded",
	none: "No route available",
	unknown: "Unknown",
};
/** Model-level state: green if any live route is healthy, amber if only backoff/half-open, grey otherwise. */
export function modelHealthState(
	routes: readonly HealthRoute[] | null | undefined,
): ModelHealthState {
	if (!routes) return "unknown";
	const live = routes.filter((r) => !r.drained);
	if (live.length === 0) return "none";
	if (live.some((r) => r.health === "healthy")) return "healthy";
	if (live.some((r) => r.health === "backoff" || r.health === "half_open")) return "degraded";
	return "unknown";
}

/** Route-level label; `at` adds a retry countdown for backing-off routes. */
export function routeHealthLabel(r: HealthRoute, at?: number): string {
	if (r.drained) return "Disabled";
	if (r.health === "healthy") return "Healthy";
	if (r.health === "half_open") return "Retrying";
	if (r.health === "backoff") {
		if (at === undefined || !r.next_trial_at) return "Backing off";
		const secs = Math.max(0, Math.round((r.next_trial_at - at) / 1000));
		const span = secs >= 60 ? `${Math.round(secs / 60)}m` : `${secs}s`;
		return `Backing off, retrying in ${span}`;
	}
	return "Unknown";
}
