import type { TurnProvenanceInfo } from "@bound/client";

/** Thread-level route-failover notice model (2026-11-21-model-routing.md §9.2). */
export interface RouteFailoverInfo {
	failedRoute: string;
	failedCount: number;
	windowSize: number;
	servingRoute: string;
	/** True below the repeated-failure threshold: a one-off failover (#391). */
	compact: boolean;
	/** Stable id for per-thread dismissal: failing route + the turn that last failed on it. */
	noticeId: string;
}

const FAILOVER_WINDOW = 5;
const FAILOVER_THRESHOLD = 3;

/**
 * Count route-error attempts per route over the last `window` turns and report
 * the worst offender when a different route now serves the thread. Any failure
 * surfaces (#391): at or above `threshold` as the full notice, below it as the
 * compact one-off form, so the first failover is visible.
 */
export function buildRouteFailover(
	turns: readonly TurnProvenanceInfo[],
	label: (routeId: string) => string,
	window = FAILOVER_WINDOW,
	threshold = FAILOVER_THRESHOLD,
): RouteFailoverInfo | null {
	// An open turn has not finished (#1087): it neither takes a window slot nor
	// names the serving route.
	const sorted = turns
		.filter((t) => t.status !== "open")
		.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
	const recent = sorted.slice(-window);
	if (recent.length === 0) return null;
	const failures = new Map<string, { count: number; lastTurnId: string }>();
	for (const t of recent) {
		for (const a of t.attempts ?? []) {
			if (a.outcome !== "route-error" || !a.route_id) continue;
			const prev = failures.get(a.route_id);
			failures.set(a.route_id, { count: (prev?.count ?? 0) + 1, lastTurnId: t.id });
		}
	}
	let worst: { route: string; count: number; lastTurnId: string } | null = null;
	for (const [route, f] of failures) {
		if (!worst || f.count > worst.count) worst = { route, ...f };
	}
	if (!worst) return null;
	const serving = recent[recent.length - 1]?.route_id;
	if (!serving || serving === worst.route) return null;
	return {
		failedRoute: label(worst.route),
		failedCount: worst.count,
		windowSize: recent.length,
		servingRoute: label(serving),
		compact: worst.count < threshold,
		noticeId: `failover:${worst.route}:${worst.lastTurnId}`,
	};
}
