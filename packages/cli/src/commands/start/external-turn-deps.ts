import type { Database } from "bun:sqlite";
import { createTaskMarkConfirm, type TaskMark, type TaskRowPullResult } from "@bound/agent";
import {
	createExternalWakeStopRequest,
	createExternalWakeUnstartedProbe,
	EXTERNAL_WAKE_MIN_VERSION,
	type ExternalWakeGate,
	ExternalWakeRouteWatch,
	type ExternalWakeRunOptions,
	type ExternalWakeStopForwardReport,
	type ExternalWakeUnstartedProbe,
	externalWakePathSupported,
} from "@bound/core";

/** The thread_cancel forwarder (#1077) as the external-turn wiring calls it: always scoped. */
export type ExternalTurnForward = (
	threadId: string,
	boundary: undefined,
	scope: { wakeId: string; targetSiteId: string; onlyIfUnstarted?: boolean },
) => Promise<Array<ExternalWakeStopForwardReport & { wake?: string }>>;

/** What one external run reads from its host (the `runExternalTurn` inputs the host owns). */
interface ExternalTurnRunDeps {
	gate: ExternalWakeGate;
	requestStop: ExternalWakeRunOptions["requestStop"];
	probe: ExternalWakeUnstartedProbe;
	/** One per run, shared by that run's rebuild; never one per process. */
	routeWatch: ExternalWakeRouteWatch;
	stopSignal?: AbortSignal;
	/** Fires on the caller's release or when this host shuts down (D9-5). */
	releaseSignal: AbortSignal;
}

/**
 * Piece 13 step 9 S5w: the host side of {@link ExternalTurnHook} callers (S5e tasks, S5f aux
 * runs, S5g message turns), built once per process by `initServer`. `admits()` is false
 * when the minimum is null (tests only) or no forwarder is attached; the shipped minimum is `EXTERNAL_WAKE_MIN_VERSION`.
 *
 * Before the forwarder is attached, and after `close()`: `admits()` and `pathSupported()` are
 * false (so no wake is ever queued), a run's `requestStop` is unconfirmed and its `probe` has no
 * answer, with nothing forwarded; `forRun` after `close()` returns an already released signal.
 */
export interface ExternalTurnDeps {
	readonly gate: ExternalWakeGate;
	/** The message sweep's probe: exactly `createExternalWakeUnstartedProbe(forward)`; null until attached. */
	readonly unstartedProbe: ExternalWakeUnstartedProbe | null;
	admits(): boolean;
	pathSupported(routeSiteId: string): boolean;
	/** #1085 R-ET175, R-ET201, R-ET207: the hub's stored copy names the task's mark. */
	confirmTaskMark(mark: TaskMark, signal?: AbortSignal): Promise<boolean>;
	/** Once the sync transport exists on a spoke: how the hub's copy of a task row is pulled. */
	attachTaskRowPull(pull: (taskId: string) => Promise<TaskRowPullResult>): void;
	/** Once per process; a second call throws. Returns the sweep's probe. */
	attachForwarder(forward: ExternalTurnForward): ExternalWakeUnstartedProbe;
	forRun(signals: { stopSignal?: AbortSignal; releaseSignal?: AbortSignal }): ExternalTurnRunDeps;
	/**
	 * Graceful-restart drain (#530): release every run, past and future, and admit nothing new.
	 * One-way and idempotent, like the rest of the drain. Never a stop: `requestStop` and `probe`
	 * still reach the route host until `close()`.
	 */
	drain(): void;
	/** Shutdown: release every run, refuse new ones. Idempotent. */
	close(): void;
}

export function createExternalTurnDeps(options: {
	db: Database;
	siteId: string;
	/** The keyring hub; this host's own site ID or undefined means a direct path. */
	hubSiteId: string | undefined;
	/** Tests only: overrides the shipped minimum. */
	minVersion?: string | null;
	/**
	 * #1085 R-ET175: pulls the hub's stored copy of one task row and applies it here. Absent
	 * on a spoke, no task mark is ever confirmed there and no task wake is sent (R-ET207).
	 */
	pullTaskRow?: (taskId: string) => Promise<TaskRowPullResult>;
	/** Tests only: how long a task mark waits for the hub. */
	taskMarkTimeoutMs?: number;
}): ExternalTurnDeps {
	const { db, siteId } = options;
	const minimum = options.minVersion === undefined ? EXTERNAL_WAKE_MIN_VERSION : options.minVersion;
	const hubSiteId =
		options.hubSiteId === undefined || options.hubSiteId === siteId ? null : options.hubSiteId;
	const gate: ExternalWakeGate =
		options.minVersion === undefined ? { hubSiteId } : { hubSiteId, minVersion: minimum };
	let pullTaskRow = options.pullTaskRow ?? null;
	const confirmTaskMark = createTaskMarkConfirm({
		db,
		siteId,
		hubSiteId,
		pullTaskRow: async (taskId) => {
			if (!pullTaskRow) throw new Error("no task row pull attached");
			return pullTaskRow(taskId);
		},
		...(options.taskMarkTimeoutMs !== undefined && { timeoutMs: options.taskMarkTimeoutMs }),
	});
	const shutdown = new AbortController();
	const draining = new AbortController();
	let sweepProbe: ExternalWakeUnstartedProbe | null = null;
	let stop: ExternalWakeRunOptions["requestStop"] | null = null;
	const live = () => !shutdown.signal.aborted && stop !== null;
	const admitting = () => live() && !draining.signal.aborted;

	const requestStop: ExternalWakeRunOptions["requestStop"] = async (target) =>
		live() && stop ? stop(target) : false;
	const probe: ExternalWakeUnstartedProbe = async (target) =>
		live() && sweepProbe ? sweepProbe(target) : null;

	return {
		gate,
		confirmTaskMark,
		attachTaskRowPull(pull) {
			pullTaskRow = pull;
		},
		get unstartedProbe() {
			return sweepProbe;
		},
		admits: () => admitting() && minimum !== null,
		pathSupported: (routeSiteId) =>
			admitting() && externalWakePathSupported(db, routeSiteId, hubSiteId, minimum),
		attachForwarder(forward) {
			if (sweepProbe) throw new Error("external turn forwarder already attached");
			stop = createExternalWakeStopRequest(forward);
			sweepProbe = createExternalWakeUnstartedProbe(forward);
			return sweepProbe;
		},
		forRun(signals) {
			const releases = [
				shutdown.signal,
				draining.signal,
				...(signals.releaseSignal ? [signals.releaseSignal] : []),
			];
			return {
				gate,
				requestStop,
				probe,
				routeWatch: new ExternalWakeRouteWatch(db, siteId),
				...(signals.stopSignal && { stopSignal: signals.stopSignal }),
				releaseSignal: AbortSignal.any(releases),
			};
		},
		drain() {
			draining.abort();
		},
		close() {
			shutdown.abort();
		},
	};
}
