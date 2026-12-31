import type { Database } from "bun:sqlite";
import {
	findLiveThreadById,
	findTaskById,
	insertRow,
	listPendingRateLimitParkTasksForThread,
	listRecentRateLimitParkTasksForThread,
	readResumeEvidence,
	updateRow,
	withTx,
} from "@bound/core";
import { classifyRouteError } from "@bound/loop";
import { randomUUID, type Task } from "@bound/shared";
import { WARM_POKE_MARKER } from "./cache-warm-poke";

/**
 * Usage-limit parking (#387). When the only route serving a model returns a
 * usage/rate-limit error with a known future reset time, the turn parks: a
 * one-shot deferred resume task fires on the same thread at `resetsAt` plus a
 * small jitter, instead of the turn failing outright or spinning on retries.
 * Aux threads never park (#969): the resume would run as the main agent.
 */

/** Longest wait a turn auto-parks for. A later (or unknown) reset ends the turn. */
export const RATE_LIMIT_PARK_MAX_MS = 6 * 60 * 60 * 1000;

/** Added to `resetsAt` so the resume lands just after the provider's window reopens. */
export const RATE_LIMIT_PARK_JITTER_MS = 2_000;

/**
 * Consecutive parks one thread may chain (park → resume → capped again → park)
 * before the turn ends with a terminal error. Bounds a provider whose reset
 * time keeps sliding forward.
 */
export const RATE_LIMIT_PARK_MAX_CHAIN = 3;

/** `trigger_spec.reason` marking a deferred task as a usage-limit resume. */
const RATE_LIMIT_PARK_REASON = "rate_limit_park";

export interface RateLimitParkSpec {
	type: "deferred";
	at: string;
	reason: typeof RATE_LIMIT_PARK_REASON;
	model: string;
	route_id: string | null;
	resets_at: string;
	/** 1 for the first park in a chain, incremented on each re-park. */
	attempt: number;
}

export type RateLimitParkDecision =
	| { kind: "park"; resetsAt: number; waitMs: number }
	| {
			kind: "terminal";
			reason: "unknown_reset" | "reset_passed" | "beyond_cap" | "chain_exhausted" | "aux_thread";
			resetsAt?: number;
	  };

/** The valid provider-reported reset time an error or relay outcome carries. */
export function readResetsAt(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value = (error as { resetsAt?: unknown }).resetsAt;
	return typeof value === "number" && Number.isFinite(new Date(value).getTime())
		? value
		: undefined;
}

/**
 * The reset time of an error that is a usage/rate limit. Providers send
 * rate-limit headers on other failures too, and those say nothing about when
 * the route works again (#973).
 */
export function readUsageLimitReset(error: unknown): number | undefined {
	return classifyRouteError(error) === "rate_limit" ? readResetsAt(error) : undefined;
}

/**
 * Decide whether a terminal model error should park the turn. Returns null for
 * errors that are not usage/rate limits (those keep the ordinary terminal
 * path). `priorAttempts` is the park chain length that led to this run (0 when
 * the run was not itself a park resume).
 */
export function decideRateLimitPark(
	error: unknown,
	nowMs: number,
	priorAttempts = 0,
	maxWaitMs: number = RATE_LIMIT_PARK_MAX_MS,
): RateLimitParkDecision | null {
	if (classifyRouteError(error) !== "rate_limit") return null;
	const resetsAt = readResetsAt(error);
	if (resetsAt === undefined) return { kind: "terminal", reason: "unknown_reset" };
	const waitMs = resetsAt - nowMs;
	if (waitMs <= 0) return { kind: "terminal", reason: "reset_passed", resetsAt };
	if (waitMs > maxWaitMs) return { kind: "terminal", reason: "beyond_cap", resetsAt };
	if (priorAttempts >= RATE_LIMIT_PARK_MAX_CHAIN) {
		return { kind: "terminal", reason: "chain_exhausted", resetsAt };
	}
	return { kind: "park", resetsAt, waitMs };
}

/** Parse a task `trigger_spec` as a park spec, or null when it is not one. */
export function parseRateLimitParkSpec(
	triggerSpec: string | null | undefined,
): RateLimitParkSpec | null {
	if (!triggerSpec) return null;
	try {
		const parsed = JSON.parse(triggerSpec) as Partial<RateLimitParkSpec>;
		if (parsed?.type === "deferred" && parsed.reason === RATE_LIMIT_PARK_REASON) {
			return parsed as RateLimitParkSpec;
		}
	} catch {
		// Not JSON → not a park spec.
	}
	return null;
}

/** How a notification row starts. Each is written when a turn takes it up. */
const NOTIFICATION_HEADS = ["[notification", "[introspect request", WARM_POKE_MARKER];

type ResumeEnding = "completed" | "cancelled";

/**
 * Which run wrote a reply, tool call or park message, kept in the message's
 * metadata as `agent_run` (#983). Context assembly never reads it.
 */
export interface AgentRunMarker {
	id: string;
	/** The task the run fired for. */
	task_id?: string;
	/** On the run's first such message: the resumes that had ended, or that it replaced. */
	ended_resumes?: Record<string, ResumeEnding>;
}

/**
 * Build a run's marker. Call it once the run has cancelled the pending resumes it
 * replaces. It also replaces one that is claimed but has no wakeup yet, whose copy
 * may be stale or on another host, and one whose park message is here before its
 * task row (#989). Only the thread records those. A resume that has begun is left
 * alone: it may still be running, or be retried.
 */
export function createAgentRunMarker(
	db: Database,
	threadId: string,
	taskId: string | undefined,
): AgentRunMarker {
	const isResume =
		taskId !== undefined && parseRateLimitParkSpec(findTaskById(db, taskId)?.trigger_spec) !== null;
	const ended: Record<string, ResumeEnding> = {};
	for (const { id, status, woke } of listRecentRateLimitParkTasksForThread(db, threadId)) {
		if (id === taskId) continue;
		if (status === "completed" || status === "cancelled") ended[id] = status;
		else if (!isResume && !woke) ended[id] = "cancelled";
	}
	return {
		id: randomUUID(),
		...(taskId ? { task_id: taskId } : {}),
		...(Object.keys(ended).length > 0 ? { ended_resumes: ended } : {}),
	};
}

/**
 * How a usage-limit resume ended, as its thread shows it, or null when nothing
 * there says that it did (#982). The task row can sync long after the thread.
 *
 * Rows are read in thread order from the message that the park left. A row with
 * a run marker is judged by that alone (#983). For one without, a reply or tool
 * call before the resume's own wakeup counts only after a row that starts a
 * turn: scheduled runs do not take the thread's lock, so a turn that began
 * before the park can still be writing. After the wakeup, a tool call may come
 * from a run that was cut off, which is still retried.
 *
 * `missing` receives the ID of a task row that the answer depends on and that
 * this host does not have.
 */
export function findResumeEnding(
	db: Database,
	task: Pick<Task, "id" | "thread_id" | "trigger_spec" | "created_at">,
	missing?: Set<string>,
): ResumeEnding | null {
	const spec = parseRateLimitParkSpec(task.trigger_spec);
	if (!spec || !task.thread_id) return null;
	const resume = { taskId: task.id, at: spec.at };
	return readResumeEvidence(db, task.thread_id, task.created_at, resume, (rows) => {
		let parked = false;
		let woke = false;
		let turnStarted = false;
		let assumed: string | null = null;
		const replaced = (): ResumeEnding => {
			if (assumed) missing?.add(assumed);
			return "cancelled";
		};
		for (const row of rows) {
			const isPark = row.head.startsWith("[Usage limit]");
			if (row.parks) {
				parked = true;
			} else if (row.run) {
				const run = JSON.parse(row.run) as Partial<AgentRunMarker>;
				const ended = run.ended_resumes?.[task.id];
				if (ended) return ended;
				if (run.task_id === task.id) {
					if (row.role === "assistant" || isPark) return "completed";
				} else if (isPark && (parked || woke)) {
					// The new park has a resume of its own, which continues the thread.
					return "cancelled";
				}
			} else if (row.wakeup === task.id) {
				woke = true;
			} else if (!parked && !woke) {
				// The park message is missing, so there is no order to go by yet.
			} else if (row.role === "user") {
				return "cancelled";
			} else if (row.role === "assistant") {
				if (woke) return "completed";
				if (turnStarted) return replaced();
			} else if (row.role === "tool_call") {
				if (turnStarted && !woke) return replaced();
			} else if (row.head.startsWith("Agent cancelled by user")) {
				return "cancelled";
			} else if (isPark) {
				// Every park cancels the resume before it.
				return woke ? "completed" : "cancelled";
			} else if (row.wakeup) {
				// Another resume does not supersede this one; any other task's run does.
				const waker = findTaskById(db, row.wakeup);
				if (!waker) {
					if (!turnStarted) assumed = row.wakeup;
					turnStarted = true;
				} else if (!parseRateLimitParkSpec(waker.trigger_spec)) {
					turnStarted = true;
					assumed = null;
				}
			} else if (NOTIFICATION_HEADS.some((head) => row.head.startsWith(head))) {
				turnStarted = true;
				assumed = null;
			}
		}
		return null;
	});
}

/**
 * Cancel every pending park resume task on `threadId`. Called when a newer run
 * supersedes the park (a user message, a model switch, or a thread cancel), so
 * a stale resume never fires later. A claimed or running copy may be live on
 * another host, so it is left alone; if it is stale, {@link findResumeEnding}
 * stops it when it is next due. With `createdBefore` (ISO), a resume created at or after it
 * is newer than the cancel and is kept (#1077). Returns the cancelled task ids.
 */
export function cancelRateLimitParkTasks(
	db: Database,
	siteId: string,
	threadId: string,
	createdBefore?: string,
): string[] {
	const pending = listPendingRateLimitParkTasksForThread(db, threadId).filter(
		(task) => createdBefore === undefined || task.created_at < createdBefore,
	);
	const now = new Date().toISOString();
	for (const task of pending) {
		updateRow(
			db,
			"tasks",
			task.id,
			{ status: "cancelled", next_run_at: null, modified_at: now },
			siteId,
		);
	}
	return pending.map((t) => t.id);
}

export interface ScheduleRateLimitResumeParams {
	threadId: string;
	/** Logical model the parked turn requested; the resume reruns on it. */
	model: string;
	/** Thread/task model hint to carry onto the resume task. */
	modelHint: string | null;
	routeId: string | null;
	resetsAt: number;
	attempt: number;
	/** Thread that owns the parked turn (for task provenance). */
	originThreadId?: string | null;
}

/**
 * Schedule the one-shot resume for a parked turn. Idempotent per thread: any
 * earlier pending park task for the thread is cancelled first, so a thread
 * holds at most one pending resume. Returns the new task id and run instant.
 */
export function scheduleRateLimitResume(
	db: Database,
	siteId: string,
	params: ScheduleRateLimitResumeParams,
): { taskId: string; runAt: string } {
	const taskId = randomUUID();
	const now = new Date().toISOString();
	const runAt = new Date(params.resetsAt + RATE_LIMIT_PARK_JITTER_MS).toISOString();
	const resetsAtIso = new Date(params.resetsAt).toISOString();
	const spec: RateLimitParkSpec = {
		type: "deferred",
		at: runAt,
		reason: RATE_LIMIT_PARK_REASON,
		model: params.model,
		route_id: params.routeId,
		resets_at: resetsAtIso,
		attempt: params.attempt,
	};
	// The resume runs on the parked thread itself, so it is owned by that
	// thread's user. A missing/deleted thread leaves the owner NULL, which the
	// scheduler parks fail-closed instead of guessing an identity.
	const ownerUserId = findLiveThreadById(db, params.threadId)?.user_id ?? null;
	withTx(db, () => {
		cancelRateLimitParkTasks(db, siteId, params.threadId);
		insertRow(
			db,
			"tasks",
			{
				id: taskId,
				type: "deferred",
				status: "pending",
				trigger_spec: JSON.stringify(spec),
				payload:
					`The previous turn on this thread was parked because ${params.model} hit its usage limit ` +
					`(route ${params.routeId ?? "unknown"}, reset at ${resetsAtIso}). The limit has now reset: ` +
					"continue the interrupted work from where it stopped.",
				created_at: now,
				created_by: siteId,
				thread_id: params.threadId,
				origin_thread_id: params.originThreadId ?? params.threadId,
				owner_user_id: ownerUserId,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: runAt,
				last_run_at: null,
				run_count: 0,
				max_runs: 1,
				requires: null,
				model_hint: params.modelHint,
				no_history: 0,
				inject_mode: "results",
				depends_on: null,
				require_success: 0,
				alert_threshold: 1,
				consecutive_failures: 0,
				event_depth: 0,
				no_quiescence: 1,
				heartbeat_at: null,
				result: null,
				error: null,
				modified_at: now,
				deleted: 0,
				allow_fallback: 0,
				system_prompt_addition: null,
			},
			siteId,
		);
	});
	return { taskId, runAt };
}

/** Operator-facing reason text for a usage-limit error that did not park. */
export function describeRateLimitTerminal(
	decision: Extract<RateLimitParkDecision, { kind: "terminal" }>,
	model: string,
): string {
	const at = decision.resetsAt !== undefined ? new Date(decision.resetsAt).toISOString() : null;
	switch (decision.reason) {
		case "unknown_reset":
			return `${model} hit its usage limit and the provider did not report a reset time, so the turn was not parked. Switch models or retry later.`;
		case "reset_passed":
			return `${model} hit its usage limit; the reported reset time ${at} has already passed. Retry, or switch models if the limit persists.`;
		case "beyond_cap":
			return `${model} hit its usage limit and resets at ${at}, beyond the ${RATE_LIMIT_PARK_MAX_MS / 3_600_000}h auto-park window, so the turn was not parked. Switch models or retry after the reset.`;
		case "chain_exhausted":
			return `${model} is still usage-limited after ${RATE_LIMIT_PARK_MAX_CHAIN} parked resumes (latest reset ${at}); the turn was not parked again. Switch models or retry after the reset.`;
		case "aux_thread":
			return `${model} hit its usage limit and resets at ${at}. An auxiliary agent does not wait for the reset, so the errand ended here. Invoke it again after the reset, or on another model.`;
	}
}
