import type { Database } from "bun:sqlite";
import {
	type ExternalTurnHook,
	type ExternalTurnRunResult,
	resumeRunExternalTurn,
	runExternalTurn,
} from "@bound/agent";
import {
	ExecutorTimeoutError,
	findRunExternalWake,
	markExternalWakeOutcomeTaken,
	retireRunExternalWakes,
} from "@bound/core";
import { isReasoningEffortLevel } from "@bound/shared";
import type { ExternalTurnDeps } from "./external-turn-deps.js";

type RunLogger = Parameters<typeof runExternalTurn>[0]["logger"];

/** What an aux run's end says about its external turn (loop result, carried by the runner). */
export interface AuxExternalTurnEnd {
	externalTurn?: { kind: string; take: string | null };
	mayHaveRun?: boolean;
}

/**
 * #1085 S5f: the external-turn hook of one aux run, owned by its seed message, and the
 * write that ends the run. `forRun` is called once here, and only its probe is used.
 */
export function createAuxExternalTurn(options: {
	deps: ExternalTurnDeps;
	db: Database;
	siteId: string;
	logger: RunLogger;
	seedMessageId: string;
	ownerUserId: string;
	/** The invocation's effort: the wake's thinking level when it names one. */
	effort?: string;
	/**
	 * The native run's read scope (`resolveReadScope` for the aux thread, inherited from
	 * its parent's caller identity). Never wider: a null scope reads shared files only.
	 */
	fileReadScope?: "all" | readonly string[] | null;
	/** The run's own limit (epoch ms). */
	deadline?: number;
	/**
	 * The executor's abort signal. A user's cancel stops the turn; the executor's own
	 * timeout does not (the waiter enforces `deadline` and asks the route host itself).
	 */
	stopSignal?: AbortSignal;
	/**
	 * Delivers the aux thread's pending notifications as rows and returns their message
	 * ids (`deliverPendingAuxNotifications`). Called before the first assemble and again
	 * after each result; a delivery after a result starts one more wake, triggered by it.
	 */
	deliverNotifications?: () => string[];
	/**
	 * The claimed messages that started this turn (R-ET75): the first wake's triggers. Empty or
	 * absent: the seed.
	 */
	triggerMessageIds?: readonly string[];
}): {
	hook: ExternalTurnHook;
	/**
	 * Ends the run in one transaction: `write` stores the report, then `take` is marked or
	 * the owner's settled records retired. A release stores nothing and returns false; a
	 * hook that threw (mayHaveRun, no outcome or a redirect) marks only the redirect's take.
	 */
	finish(end: AuxExternalTurnEnd, write: () => void): boolean;
	/**
	 * True while this run waits on, or runs, an external turn (S5f onTimeout): set once a
	 * resume finds a record or the hook runs, cleared by a redirect, after which a native
	 * route may serve the run with the executor's ordinary attempt count.
	 */
	external(): boolean;
} {
	const { deps, db, siteId, seedMessageId } = options;
	const userStop = userStopOf(options.stopSignal);
	const run = deps.forRun({ ...(userStop && { stopSignal: userStop }) });
	const deliver = options.deliverNotifications ?? (() => []);
	const signals = {
		db,
		siteId,
		logger: options.logger,
		kind: "aux" as const,
		ownerId: seedMessageId,
		gate: run.gate,
		...(options.deadline !== undefined && { deadline: options.deadline }),
		...(run.stopSignal && { stopSignal: run.stopSignal }),
		releaseSignal: run.releaseSignal,
		requestStop: run.requestStop,
		probe: run.probe,
		routeWatch: run.routeWatch,
	};
	let external = false;
	/** S5f: the resume's read found nothing, so a native finish needs no second read. */
	let noRecord = false;
	const hook: ExternalTurnHook = {
		admits: () => deps.admits(),
		pathSupported: (routeSiteId) => deps.pathSupported(routeSiteId),
		// #1085 S5f: one indexed read when no record is left; a restart resumes its record.
		// External from the read on: an executor timeout during the wait is the waiter's.
		resume: async () => {
			if (findRunExternalWake(db, "aux", seedMessageId) === null) {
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
			const attempt = (
				triggers: Array<{ message_id: string }>,
				redirectedFrom: string | null | undefined,
			) =>
				runExternalTurn({
					...signals,
					assemble: () =>
						input.assemble({
							triggers,
							triggerCount: triggers.length,
							ownerUserId: options.ownerUserId,
							fileReadScope:
								options.fileReadScope === "all" ? "all" : [...(options.fileReadScope ?? [])],
							thinkingLevel: isReasoningEffortLevel(options.effort) ? options.effort : "high",
						}),
					redirected: input.redirected,
					...(redirectedFrom !== undefined && { redirectedFrom }),
				});
			// #1085 S5f: steering queued before the wake is in its context.
			deliver();
			const started = options.triggerMessageIds?.length
				? options.triggerMessageIds
				: [seedMessageId];
			let outcome = await attempt(
				started.map((id) => ({ message_id: id })),
				input.redirected ? (input.redirectedFrom ?? null) : undefined,
			);
			if (outcome.kind === "redirect") external = false;
			// As a native aux run does after its final answer: a notification delivered now
			// would strand, so it starts one more wake. Never after a stop, release or limit.
			for (;;) {
				if (outcome.kind !== "result" || ended(run, options.deadline)) return outcome;
				const delivered = deliver();
				if (delivered.length === 0) return outcome;
				const next = await attempt(
					delivered.map((id) => ({ message_id: id })),
					outcome.take,
				);
				// Nothing sent: the run ends with the result it already has.
				if (notSent(next)) return outcome;
				outcome = next;
			}
		},
	};
	const finish = (end: AuxExternalTurnEnd, write: () => void): boolean => {
		const turn = end.externalTurn;
		if (turn?.kind === "released") return false;
		const threw = end.mayHaveRun === true && (turn === undefined || turn.kind === "redirect");
		// A native run with no record left writes exactly as before: one indexed read, no
		// transaction around the report.
		if (!turn && !threw && (noRecord || findRunExternalWake(db, "aux", seedMessageId) === null)) {
			write();
			return true;
		}
		db.transaction(() => {
			write();
			// Any end but a throw also retires what a further attempt left settled (a refusal
			// after a delivered notification); retiring never touches a wake still running.
			if (turn?.take) markExternalWakeOutcomeTaken(db, turn.take);
			if (!threw) retireRunExternalWakes(db, "aux", seedMessageId);
		})();
		return true;
	};
	return { hook, finish, external: () => external };
}

/** The executor's signal without its own timeout: only a user's cancel stops the turn. */
function userStopOf(signal: AbortSignal | undefined): AbortSignal | undefined {
	if (!signal) return undefined;
	const stop = new AbortController();
	const forward = () => {
		if (!(signal.reason instanceof ExecutorTimeoutError)) stop.abort(signal.reason);
	};
	if (signal.aborted) forward();
	else signal.addEventListener("abort", forward, { once: true });
	return stop.signal;
}

function ended(
	run: { stopSignal?: AbortSignal; releaseSignal: AbortSignal },
	deadline: number | undefined,
): boolean {
	return (
		run.releaseSignal.aborted ||
		run.stopSignal?.aborted === true ||
		(deadline !== undefined && Date.now() >= deadline)
	);
}

/** A further attempt that provably sent nothing (gate, fence, build refusal, refusal). */
function notSent(outcome: ExternalTurnRunResult): boolean {
	return (
		(outcome.kind === "redirect" || outcome.kind === "failed") &&
		(outcome.reason === "refused" ||
			outcome.reason === "dead_lettered" ||
			outcome.reason === "version_gate" ||
			outcome.reason === "build_refused")
	);
}
