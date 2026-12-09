const STATUS_WEIGHT = {
	running: 0,
	failed: 1,
	pending: 2,
	claimed: 2,
	cancelled: 3,
	completed: 4,
} as const;

interface Task {
	id: string;
	status: keyof typeof STATUS_WEIGHT;
	next_run_at: string | null;
	last_run_at: string | null;
}

function timeRank(stamp: string | null): number {
	const ms = stamp ? Date.parse(stamp) : NaN;
	return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

export function sortTasks(tasks: Task[]): Task[] {
	return [...tasks].sort((a, b) => {
		// Primary sort: by next_run_at descending (missing/unreadable times last).
		const aNext = timeRank(a.next_run_at);
		const bNext = timeRank(b.next_run_at);
		if (aNext !== bNext) return bNext - aNext;

		// Secondary sort: by status weight
		const aWeight = STATUS_WEIGHT[a.status];
		const bWeight = STATUS_WEIGHT[b.status];

		if (aWeight !== bWeight) {
			return aWeight - bWeight;
		}

		// Tertiary sort: most recently active first (missing/unreadable times last).
		const aLast = timeRank(a.last_run_at);
		const bLast = timeRank(b.last_run_at);
		return aLast === bLast ? 0 : bLast - aLast;
	});
}
