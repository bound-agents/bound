import type { Database } from "bun:sqlite";
import {
	type ExternalWakeGate,
	type ExternalWakeRouteWatch,
	type ExternalWakeRunOptions,
	type ExternalWakeUnstartedProbe,
	findRunExternalWake,
	markExternalWakeOutcomeTaken,
	retireRunExternalWakes,
	withTx,
} from "@bound/core";
import type { Task } from "@bound/shared";
import {
	type ExternalTurnHook,
	resumeRunExternalTurn,
	runExternalTurn,
} from "./external-turn-runner";
import { createTaskMarkConfirm, type TaskMark } from "./task-mark-confirm";
import { computeFiringKey } from "./task-resolution";

type RunLogger = Parameters<typeof runExternalTurn>[0]["logger"];

/**
 * The host side a task run's hook reads (`ExternalTurnDeps` in the CLI, built once per
 * process). Only the members a task run uses.
 */
export interface TaskExternalTurnDeps {
	admits(): boolean;
	pathSupported(routeSiteId: string): boolean;
	/**
	 * #1085 R-ET175, R-ET201: whether the hub's stored copy of the task names the wake and
	 * the lease. Absent: this host's own committed copy counts (the hub, or the only host).
	 */
	confirmTaskMark?(mark: TaskMark, signal?: AbortSignal): Promise<boolean>;
	forRun(signals: { stopSignal?: AbortSignal; releaseSignal?: AbortSignal }): {
		gate: ExternalWakeGate;
		requestStop: ExternalWakeRunOptions["requestStop"];
		probe: ExternalWakeUnstartedProbe;
		routeWatch: ExternalWakeRouteWatch;
		stopSignal?: AbortSignal;
		releaseSignal: AbortSignal;
	};
}

/** What a task run's end says about its external turn (the loop result). */
interface TaskExternalTurnEnd {
	externalTurn?: { kind: string; take: string | null };
	mayHaveRun?: boolean;
}

export interface TaskExternalTurn {
	hook: ExternalTurnHook;
	/** The occurrence that owns the run's wakes. */
	ownerId: string;
	/**
	 * Ends the run: `write` stores the task's status (a value of null or false means its
	 * compare-and-swap lost, and nothing is marked). In the same transaction `take` is
	 * marked and the owner's settled records retired. A release writes nothing and returns
	 * undefined; a hook that threw (mayHaveRun, no outcome or a redirect) marks only the
	 * redirect's take and retires nothing.
	 */
	finish<T>(end: TaskExternalTurnEnd, write: () => T): T | undefined;
	/**
	 * True while this run waits on, or runs, an external turn: set once a resume finds a
	 * record or the hook runs, cleared by a redirect (as `createAuxExternalTurn`). A hard
	 * failure while true may follow a wake that went out, so it is never retried.
	 */
	external(): boolean;
}

type ReadScope = "all" | ReadonlySet<string> | readonly string[] | null;

/**
 * #1085 S5e: the owner of a task run's external turn. One scheduled occurrence: a later
 * firing of the same task (another `next_run_at`) never resumes this one's record. A
 * firing with no scheduled instant (an event firing) is owned by its own wakeup message,
 * so the next event firing never resumes it either.
 */
function taskExternalTurnOwner(
	task: Pick<Task, "id" | "next_run_at">,
	triggerMessageId: string,
): string {
	return computeFiringKey(task.id, task.next_run_at) ?? `event:${task.id}:${triggerMessageId}`;
}

/**
 * #1085 S5e: the external-turn hook of one scheduled task run and the write that ends it.
 * `forRun` is called once here. No deadline: a task run has no limit of its own.
 *
 * `stopSignal` is the run's cancel; `releaseSignal` fires on a lost lease or this
 * scheduler stopping. A release never reaches the turn as a stop (R-ET187): the stop is
 * forwarded only while the run is not released.
 */
export function createTaskExternalTurn(options: {
	deps: TaskExternalTurnDeps;
	db: Database;
	siteId: string;
	logger: RunLogger;
	task: Pick<Task, "id" | "next_run_at">;
	ownerUserId: string;
	/** The firing's `<task-wakeup>` message: the wake's trigger. */
	triggerMessageId: string;
	stopSignal: AbortSignal;
	releaseSignal: AbortSignal;
	/** Event tasks: folds the pending intake into the thread before the wake is assembled. */
	beforeAssemble?: () => void;
	/**
	 * The native run's read scope (`resolveReadScope` for the task's thread, task and host
	 * operator, as its caller fs). Read only when a wake is built; null reads shared files only.
	 */
	fileReadScope?: () => ReadScope;
	/** #1085 R-ET174: the run's lease; the mark is written under it before each send. */
	leaseId?: string;
}): TaskExternalTurn {
	const { deps, db, siteId } = options;
	const ownerId = taskExternalTurnOwner(options.task, options.triggerMessageId);
	const run = deps.forRun({
		stopSignal: stopUnlessReleased(options.stopSignal, options.releaseSignal),
		releaseSignal: options.releaseSignal,
	});
	const signals = {
		db,
		siteId,
		logger: options.logger,
		kind: "task" as const,
		ownerId,
		gate: run.gate,
		...(run.stopSignal && { stopSignal: run.stopSignal }),
		releaseSignal: run.releaseSignal,
		requestStop: run.requestStop,
		probe: run.probe,
		routeWatch: run.routeWatch,
		...(options.leaseId && {
			taskMark: {
				taskId: options.task.id,
				leaseId: options.leaseId,
				confirm: (mark: TaskMark, signal?: AbortSignal) =>
					deps.confirmTaskMark
						? deps.confirmTaskMark(mark, signal)
						: createTaskMarkConfirm({ db, siteId, hubSiteId: null })(mark),
			},
		}),
	};
	let external = false;
	/** The resume's read found nothing, so a native finish needs no second read. */
	let noRecord = false;
	const hook: ExternalTurnHook = {
		admits: () => deps.admits(),
		pathSupported: (routeSiteId) => deps.pathSupported(routeSiteId),
		// One indexed read when no record is left; a restart or re-claim resumes its record.
		resume: async () => {
			if (findRunExternalWake(db, "task", ownerId) === null) {
				noRecord = true;
				return null;
			}
			external = true;
			const resumed = await resumeRunExternalTurn(signals);
			if (resumed === null || resumed.kind === "redirect") external = false;
			return resumed;
		},
		run: async (input) => {
			external = true;
			options.beforeAssemble?.();
			const outcome = await runExternalTurn({
				...signals,
				assemble: () => ({
					...input.assemble({
						triggers: [{ message_id: options.triggerMessageId }],
						triggerCount: 1,
						ownerUserId: options.ownerUserId,
						fileReadScope: wakeReadScope(options.fileReadScope),
						thinkingLevel: "high",
					}),
					// R-ET176: a task run's wake carries the task's ID.
					taskId: options.task.id,
				}),
				redirected: input.redirected,
				...(input.redirectedFrom !== undefined && { redirectedFrom: input.redirectedFrom }),
			});
			if (outcome.kind === "redirect") external = false;
			return outcome;
		},
	};
	const finish = <T>(end: TaskExternalTurnEnd, write: () => T): T | undefined => {
		const turn = end.externalTurn;
		if (turn?.kind === "released") return undefined;
		const threw = end.mayHaveRun === true && (turn === undefined || turn.kind === "redirect");
		// A native run with no record left writes exactly as before.
		if (!turn && !threw && (noRecord || findRunExternalWake(db, "task", ownerId) === null)) {
			return write();
		}
		return withTx(
			db,
			() => {
				const written = write();
				if (written === null || written === false || written === undefined) return written;
				if (turn?.take) markExternalWakeOutcomeTaken(db, turn.take);
				if (!threw) retireRunExternalWakes(db, "task", ownerId);
				return written;
			},
			{ immediate: true },
		);
	};
	return { hook, ownerId, finish, external: () => external };
}

/** The wake's read scope, as an array (a set of user ids, or none: shared files only). */
function wakeReadScope(scope: (() => ReadScope) | undefined): "all" | string[] {
	const value = scope?.() ?? null;
	return value === "all" ? "all" : [...(value ?? [])];
}

/** The run's cancel, never fired once the run is released. */
function stopUnlessReleased(stop: AbortSignal, release: AbortSignal): AbortSignal {
	const out = new AbortController();
	const forward = () => {
		if (!release.aborted) out.abort(stop.reason);
	};
	if (stop.aborted) forward();
	else stop.addEventListener("abort", forward, { once: true });
	return out.signal;
}
