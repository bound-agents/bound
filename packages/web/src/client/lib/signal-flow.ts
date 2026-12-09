import type {
	CheckListEntry,
	ConnectorBindingEntry,
	RssFeedListEntry,
	TaskListEntry,
	WebhookListEntry,
} from "@bound/client";

/**
 * Pure aggregation behind the Timetable Signal Flow schematic (#503). Every
 * event driver collapses to a bounded count per category — the schematic
 * never plots individual items, so it stays readable however many tasks,
 * feeds, or checks exist.
 *
 *   Event Sources            Pre-checks & Filters        Firing Lines
 *   cron / webhooks /   ──►  pre-checks (gated)    ──►   target threads
 *   rss / connectors         pass-through (direct)       + tasks
 */

export type SignalNodeId =
	"cron" | "webhooks" | "rss" | "connectors" | "prechecks" | "direct" | "firing";

export interface SignalNode {
	id: SignalNodeId;
	label: string;
	active: number;
	paused: number;
	/** Triggers inside the recent window (count only). */
	pulses: number;
}

interface SignalEdge {
	from: SignalNodeId;
	to: SignalNodeId;
	/** Pulses flowing along this edge in the recent window. */
	pulses: number;
}

export interface SignalFlow {
	sources: SignalNode[];
	filters: SignalNode[];
	firing: SignalNode;
	/** Distinct target threads and tasks behind the firing-lines node. */
	targets: { threads: number; tasks: number };
	edges: SignalEdge[];
}

export interface SignalFlowInput {
	tasks: TaskListEntry[];
	webhooks: WebhookListEntry[];
	rssFeeds: RssFeedListEntry[];
	connectors: ConnectorBindingEntry[];
	checks: CheckListEntry[];
	nowMs: number;
	/** Recent-pulse window; default 15 minutes. */
	windowMs?: number;
}

const DEFAULT_WINDOW_MS = 15 * 60_000;
const LIVE_STATUSES = new Set(["pending", "claimed", "running"]);

/** True when `iso` falls within the recent signal window (`nowMs - windowMs .. nowMs`). */
export function isRecentSignal(
	iso: string | null | undefined,
	nowMs = Date.now(),
	windowMs = DEFAULT_WINDOW_MS,
): boolean {
	if (!iso) return false;
	const t = Date.parse(iso);
	return !Number.isNaN(t) && t <= nowMs && nowMs - t <= windowMs;
}

export function buildSignalFlow(input: SignalFlowInput): SignalFlow {
	const windowMs = input.windowMs ?? DEFAULT_WINDOW_MS;
	const { nowMs } = input;
	const taskById = new Map(input.tasks.map((t) => [t.id, t]));
	const recentTask = (taskId: string | null | undefined): boolean =>
		taskId ? isRecentSignal(taskById.get(taskId)?.last_run_at, nowMs, windowMs) : false;
	const countBy = <T>(items: T[], pred: (item: T) => boolean): number =>
		items.reduce((n, item) => (pred(item) ? n + 1 : n), 0);

	const cronTasks = input.tasks.filter((t) => t.type === "cron");
	const cron: SignalNode = {
		id: "cron",
		label: "Cron",
		active: countBy(cronTasks, (t) => LIVE_STATUSES.has(t.status)),
		paused: countBy(cronTasks, (t) => t.status === "cancelled"),
		pulses: countBy(cronTasks, (t) => isRecentSignal(t.last_run_at, nowMs, windowMs)),
	};
	const webhooks: SignalNode = {
		id: "webhooks",
		label: "Webhooks",
		active: input.webhooks.length,
		paused: 0,
		pulses: countBy(input.webhooks, (w) => recentTask(w.task_id)),
	};
	const rss: SignalNode = {
		id: "rss",
		label: "RSS",
		active: input.rssFeeds.length,
		paused: 0,
		pulses: countBy(input.rssFeeds, (f) => recentTask(f.task_id)),
	};
	const connectors: SignalNode = {
		id: "connectors",
		label: "Connectors",
		active: countBy(input.connectors, (c) => c.task_status !== "cancelled"),
		paused: countBy(input.connectors, (c) => c.task_status === "cancelled"),
		pulses: countBy(input.connectors, (c) => recentTask(c.task_id)),
	};

	const prechecks: SignalNode = {
		id: "prechecks",
		label: "Pre-checks",
		active: countBy(input.checks, (c) => !c.paused),
		paused: countBy(input.checks, (c) => c.paused),
		pulses: countBy(input.checks, (c) => isRecentSignal(c.last_fired_at, nowMs, windowMs)),
	};
	const directPulses = cron.pulses + webhooks.pulses + rss.pulses + connectors.pulses;
	const direct: SignalNode = {
		id: "direct",
		label: "Pass-through",
		active: cron.active + webhooks.active + rss.active + connectors.active,
		paused: cron.paused + connectors.paused,
		pulses: directPulses,
	};

	const threads = new Set<string>();
	const taskIds = new Set<string>();
	const addTarget = (taskId: string | null | undefined, threadId: string | null | undefined) => {
		if (taskId) taskIds.add(taskId);
		if (threadId) threads.add(threadId);
	};
	for (const t of cronTasks) addTarget(t.id, t.thread_id);
	for (const w of input.webhooks) addTarget(w.task_id, w.thread_id);
	for (const f of input.rssFeeds) addTarget(f.task_id, f.thread_id);
	for (const c of input.connectors) addTarget(c.task_id, c.task_thread_id);
	for (const c of input.checks) addTarget(c.task_id, c.thread_id);

	const firing: SignalNode = {
		id: "firing",
		label: "Firing lines",
		active: countBy(input.tasks, (t) => t.status === "running" || t.status === "claimed"),
		paused: 0,
		pulses: directPulses + prechecks.pulses,
	};

	const sources = [cron, webhooks, rss, connectors];
	return {
		sources,
		filters: [prechecks, direct],
		firing,
		targets: { threads: threads.size, tasks: taskIds.size },
		edges: [
			// Checks run on their own cadence: drawn from Cron into the gate.
			{ from: "cron", to: "prechecks", pulses: 0 },
			...sources.map((s) => ({ from: s.id, to: "direct" as const, pulses: s.pulses })),
			{ from: "prechecks", to: "firing", pulses: prechecks.pulses },
			{ from: "direct", to: "firing", pulses: directPulses },
		],
	};
}

/** Hash route a schematic node opens, or `null` for informational summary nodes. */
export function signalNodeHash(id: SignalNodeId): string | null {
	switch (id) {
		case "cron":
			return "#/timetable";
		case "webhooks":
			return "#/timetable/webhooks";
		case "rss":
			return "#/timetable/rss";
		case "prechecks":
			return "#/timetable/prechecks";
		case "connectors":
			return "#/interchanges/connectors";
		default:
			return null;
	}
}
