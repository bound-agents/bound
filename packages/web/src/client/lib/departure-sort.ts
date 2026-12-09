interface DepartureTask {
	id: string;
	type: string;
	displayName: string;
	status: string;
	schedule: string | null;
	hostName: string | null;
	next_run_at: string | null;
	last_run_at: string | null;
}

function isActiveOrUpcoming(t: DepartureTask, nowMs: number): boolean {
	if (t.status === "completed" || t.status === "cancelled") return false;
	if (t.status === "running" || t.status === "claimed") return true;
	const next = Date.parse(t.next_run_at || "");
	return Number.isFinite(next) && next >= nowMs;
}

function departureTimeRank(stamp: string | null): number {
	const ms = stamp ? Date.parse(stamp) : NaN;
	return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

export function rankDepartures(
	tasks: DepartureTask[],
	limit = 6,
	nowMs = Date.now(),
): DepartureTask[] {
	return [...tasks]
		.filter((task) => isActiveOrUpcoming(task, nowMs))
		.sort((a, b) => {
			const aActive = a.status === "running" || a.status === "claimed" ? 0 : 1;
			const bActive = b.status === "running" || b.status === "claimed" ? 0 : 1;

			if (aActive !== bActive) return aActive - bActive;

			const aNext = departureTimeRank(a.next_run_at);
			const bNext = departureTimeRank(b.next_run_at);
			return aNext === bNext ? 0 : aNext - bNext;
		})
		.slice(0, limit);
}
