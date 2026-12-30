import type { Database } from "bun:sqlite";
import {
	findLiveThreadById,
	findLiveUserIdById,
	findSystemProducerBindingForTask,
	findTaskById,
	findThreadById,
} from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID, SYSTEM_TASK_OWNER, type Task } from "@bound/shared";

/** Task types the scheduler itself seeds; they are system-owned by construction. */
const SYSTEM_SEEDED_TASK_TYPES: ReadonlySet<string> = new Set(["heartbeat", "consolidation"]);

/** Park reason for tasks whose ownership provenance cannot be established. */
export const TASK_OWNERSHIP_PARK_REASON = "task ownership unresolved";

export type TaskExecutionOwnership =
	| {
			ok: true;
			/** Durable owner stored on the task (a `users.id` or `SYSTEM_TASK_OWNER`). */
			ownerUserId: string;
			/** `user_id` for any execution thread the scheduler mints for this firing. */
			threadUserId: string;
			/** True when the owner was resolved from legacy state and must be persisted. */
			backfill: boolean;
			/**
			 * Set when a system task is bound to a thread another operator owns: the
			 * firing must mint a new system-owned thread and rebind the task.
			 */
			freshThread?: true;
	  }
	| { ok: false; error: string };

/**
 * Legacy (NULL-owner) rows are backfilled ONLY from provenance written by a
 * system producer, never from the scheduler's own execution threads: releases
 * before `owner_user_id` minted every execution thread as the executing host's
 * default user, so a legacy execution thread records where a task ran, not who
 * scheduled it. Promoting it would make that wrong identity durable.
 *
 * Accepted evidence:
 * - the scheduler-seeded system types (`heartbeat`, `consolidation`), and
 * - an `event` task named by a live webhook / check / RSS / connector binding,
 *   whose delivery thread (when the binding has one) is the task's thread and
 *   is still owned by `SYSTEM_TASK_OWNER`.
 *
 * Everything else is ambiguous and parks.
 */
function resolveLegacyOwner(
	db: Database,
	task: Pick<Task, "id" | "type" | "thread_id">,
): string | null {
	if (SYSTEM_SEEDED_TASK_TYPES.has(task.type)) return SYSTEM_TASK_OWNER;
	if (task.type !== "event") return null;
	const binding = findSystemProducerBindingForTask(db, task.id);
	if (!binding) return null;
	if (binding.threadId !== null && binding.threadId !== task.thread_id) return null;
	if (task.thread_id) {
		const thread = findThreadById(db, task.thread_id);
		if (!thread || thread.deleted === 1 || thread.user_id !== SYSTEM_TASK_OWNER) return null;
	}
	return SYSTEM_TASK_OWNER;
}

/**
 * Resolve the identity a task firing runs as.
 *
 * - A user-owned task runs as its stored `owner_user_id`, which must be a live
 *   user; an already-bound execution thread owned by someone else fails closed.
 * - A system-owned task (`SYSTEM_TASK_OWNER`) mints execution threads as the
 *   executing host's operator. That is the system-task policy: heartbeat and
 *   binding handlers act for the operator of the host running them. A bound
 *   thread owned by anyone other than this operator or the system belongs to
 *   another host's operator, so the firing gets a new thread owned by the
 *   system (#915), which every host keeps: a task that alternates between
 *   hosts with different operators moves once, not on every firing. The
 *   seeded heartbeat and consolidation tasks fire on every host and keep
 *   their one thread; their runs are system work, not any operator's.
 * - A legacy row (NULL owner) resolves only through `resolveLegacyOwner`.
 *   `origin_thread_id` and legacy execution threads are never trusted.
 */
export function resolveTaskExecutionOwnership(
	db: Database,
	task: Pick<Task, "id" | "type" | "thread_id" | "owner_user_id">,
	operatorUserId: string,
): TaskExecutionOwnership {
	let ownerUserId = task.owner_user_id ?? null;
	let backfill = false;

	if (!ownerUserId) {
		ownerUserId = resolveLegacyOwner(db, task);
		if (!ownerUserId) {
			return {
				ok: false,
				error: `task ${task.id} predates task ownership and has no system-producer provenance; its legacy execution thread records the host it ran on, not the user who scheduled it, so it will not run under a guessed identity. Have the operator cancel it, then schedule a replacement from the owning user's thread.`,
			};
		}
		backfill = true;
	}

	if (ownerUserId === SYSTEM_TASK_OWNER) {
		if (task.thread_id && !SYSTEM_SEEDED_TASK_TYPES.has(task.type)) {
			const bound = findThreadById(db, task.thread_id);
			if (
				bound &&
				bound.deleted !== 1 &&
				bound.user_id !== SYSTEM_TASK_OWNER &&
				bound.user_id !== operatorUserId
			) {
				return {
					ok: true,
					ownerUserId,
					threadUserId: SYSTEM_TASK_OWNER,
					backfill,
					freshThread: true,
				};
			}
		}
		return { ok: true, ownerUserId, threadUserId: operatorUserId, backfill };
	}

	if (!findLiveUserIdById(db, ownerUserId)) {
		return {
			ok: false,
			error: `task ${task.id} is owned by user ${ownerUserId}, which does not exist or was deleted; the task will not run under another identity.`,
		};
	}

	if (task.thread_id) {
		const bound = findThreadById(db, task.thread_id);
		if (bound && bound.deleted !== 1 && bound.user_id !== ownerUserId) {
			return {
				ok: false,
				error: `task ${task.id} is owned by user ${ownerUserId} but bound to thread ${task.thread_id} owned by ${bound.user_id}; the task will not run in another user's thread.`,
			};
		}
	}

	return { ok: true, ownerUserId, threadUserId: ownerUserId, backfill };
}

/**
 * Identities a tool caller may act for when it addresses another thread
 * (`notify`, `task(schedule, thread_id)`) or changes a task.
 *
 * A caller always acts for the owner of its calling thread. A SYSTEM-ACTING
 * caller additionally acts for both `SYSTEM_TASK_OWNER` and the executing
 * host's operator, because that is the system-task policy
 * `resolveTaskExecutionOwnership` already applies: system-owned firings mint
 * their execution threads as the operator, while system-producer bindings
 * (connector, webhook, RSS, check) mint their delivery threads as
 * `SYSTEM_TASK_OWNER`. Both halves belong to one principal.
 *
 * A caller is system-acting when its calling thread is owned by
 * `SYSTEM_TASK_OWNER` or by the host operator, or when the task it runs for is
 * system-owned. Distinct human users never gain each other's identity: a
 * non-operator user's thread acts only for that user.
 */
export function callerActingIdentities(
	db: Database,
	caller: { threadUserId: string; taskId?: string | null; operatorUserId?: string | null },
): ReadonlySet<string> {
	const identities = new Set<string>([caller.threadUserId]);
	const operator = caller.operatorUserId ?? null;
	let systemActing =
		caller.threadUserId === SYSTEM_TASK_OWNER ||
		(operator !== null && caller.threadUserId === operator);
	if (!systemActing && caller.taskId) {
		const task = findTaskById(db, caller.taskId);
		systemActing = task?.deleted !== 1 && task?.owner_user_id === SYSTEM_TASK_OWNER;
	}
	if (systemActing) {
		identities.add(SYSTEM_TASK_OWNER);
		if (operator) identities.add(operator);
	}
	return identities;
}

/** The executing host's operator (`users.id` of `allowlist.default_web_user`), when configured. */
export function hostOperatorUserId(
	config: { allowlist?: { default_web_user?: string } } | undefined,
): string | undefined {
	const name = config?.allowlist?.default_web_user;
	return name ? deterministicUUID(BOUND_NAMESPACE, name) : undefined;
}

export interface ReadCaller {
	/** Required even for shared-only callers: pass null/undefined deliberately, never an empty caller. */
	threadId: string | null | undefined;
	taskId?: string | null;
	operatorUserId?: string | null;
}

/**
 * Whose rows a caller may read (#843, #865). The system/operator principal
 * (heartbeat, system-owned tasks, webhook/check/RSS/connector delivery threads,
 * operator threads, and aux agents dispatched from them) reads `"all"`. Any
 * other caller reads for the returned user ids. Null: no thread with an owner.
 */
export function resolveReadScope(
	db: Database,
	caller: ReadCaller,
): "all" | ReadonlySet<string> | null {
	const thread = caller.threadId ? findThreadById(db, caller.threadId) : null;
	if (!thread?.user_id) return null;
	const identities = callerActingIdentities(db, {
		threadUserId: thread.user_id,
		taskId: caller.taskId,
		operatorUserId: caller.operatorUserId,
	});
	return identities.has(SYSTEM_TASK_OWNER) ? "all" : identities;
}

/**
 * Which tasks a tool caller may change (`task(update)`, `cancel`): those owned
 * by an identity it acts for. An ownerless legacy row has no provable human
 * owner, so it belongs to the system/operator principal. A caller with no live
 * thread may change nothing.
 */
export function taskMutationAuthorizer(caller: {
	db: Database;
	threadId?: string | null;
	taskId?: string | null;
	operatorUserId?: string | null;
}): (task: { owner_user_id: string | null }) => boolean {
	const thread = caller.threadId ? findLiveThreadById(caller.db, caller.threadId) : null;
	if (!thread?.user_id) return () => false;
	const identities = callerActingIdentities(caller.db, {
		threadUserId: thread.user_id,
		taskId: caller.taskId,
		operatorUserId: caller.operatorUserId,
	});
	return (task) => identities.has(task.owner_user_id ?? SYSTEM_TASK_OWNER);
}
