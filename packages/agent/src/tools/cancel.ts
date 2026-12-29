import { findTaskInfraBinding, findThreadOwnerId, type TaskInfraBinding } from "@bound/core";
import { UNCANCELLABLE_TASK_TYPES } from "@bound/shared";
import { z } from "zod";
import { type CancelOutcome, cancelRefusal, cancelTask } from "../task-cancel";
import { taskMutationAuthorizer } from "../task-ownership.js";
import type { RegisteredTool, ToolContext } from "../types";
import { defineToolSchema } from "./tool-schema";

/** How the operator retires the binding that owns a protected task. */
function bindingReleaseHint(binding: TaskInfraBinding): string {
	switch (binding.kind) {
		case "webhook":
			return "delete the webhook to retire its task";
		case "check":
			return "delete the pre-check to retire its task";
		case "connector":
			return "detach the connector handle to retire its task";
	}
}

const SKIPPED_REASON = "bound to a live webhook, pre-check, or connector handle";
const SELF_CANCEL =
	"a task cannot cancel itself from its own run (cancelling would abort this reply); let the run finish, or cancel it from another thread";

/** What happened to a run the cancel interrupted (#1032). */
function runNote(outcome: CancelOutcome): string {
	if (outcome.stopped) return " (its run on this host was stopped)";
	if (outcome.wasRunning)
		return " (its run is still finishing on another host and stops at that host's next heartbeat, within about a minute)";
	return "";
}

const cancelSchema = z.object({
	task_id: z.string().optional().describe("Task ID to cancel"),
	payload_match: z.string().optional().describe("Cancel all tasks matching this payload substring"),
	background_id: z
		.string()
		.optional()
		.describe(
			"Cancel an in-flight background tool execution (bms_bash / boundless_shell / MCP command run with background: true) by the id its placeholder reported",
		),
});

export function createCancelTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"cancel",
		"Cancel a scheduled task (supports task-id or payload-match) or an in-flight background tool execution (background_id)",
		cancelSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Idempotent: cancelling an already-cancelled task is a no-op (terminal
		// state). payload_match resolves to a set; re-running matches the same
		// set or a subset.
		idempotent: true,
		execute: async (raw: Record<string, unknown>) => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			try {
				if (input.background_id) {
					const manager = ctx.backgroundTools;
					if (!manager) return "Error: background execution is not available on this host";
					const missing = `Error: no in-flight background execution with id ${input.background_id} on this host`;
					// An execution belongs to the owner of the thread it runs for; the
					// task rule decides who may stop it, and a foreign id reads as missing (#891).
					const job = manager.list().find((j) => j.id === input.background_id);
					if (!job) return missing;
					const jobOwner = findThreadOwnerId(ctx.db, job.threadId);
					if (!taskMutationAuthorizer(ctx)({ owner_user_id: jobOwner })) return missing;
					// Read before cancelling: the cancel replaces the waiting result (#1052).
					const finished = manager.resultPending(input.background_id);
					if (!manager.cancel(input.background_id, "cancelled via the cancel tool")) {
						return missing;
					}
					return finished
						? `Background execution ${input.background_id} had already finished; its result was not stored yet and has been discarded`
						: `Background execution cancelled: ${input.background_id}`;
				}

				const payloadMatch = input.payload_match;
				const taskId = input.task_id;

				if (payloadMatch) {
					// Find all pending, claimed or running tasks whose payload contains the match string.
					// Heartbeat and consolidation tasks are excluded — they are uncancellable by design.
					const mayChange = taskMutationAuthorizer(ctx);
					const excluded = UNCANCELLABLE_TASK_TYPES.map(() => "?").join(", ");
					const matched = (
						ctx.db
							.prepare(
								`SELECT id, owner_user_id FROM tasks WHERE payload LIKE ? AND type NOT IN (${excluded}) AND status IN ('pending', 'claimed', 'running') AND deleted = 0`,
							)
							.all(`%${payloadMatch}%`, ...UNCANCELLABLE_TASK_TYPES) as Array<{
							id: string;
							owner_user_id: string | null;
						}>
					).filter(mayChange);
					// The calling task's own run is never swept up (#1032).
					const tasks = matched.filter((t) => t.id !== ctx.taskId);
					const selfNote = tasks.length < matched.length ? ` (${SELF_CANCEL})` : "";

					if (tasks.length === 0) {
						return `No tasks found matching payload: ${payloadMatch}${selfNote}`;
					}

					// Skip tasks a live webhook / pre-check / connector binding still points at — same
					// foreign-key guard as the single-task path, applied silently here the
					// way heartbeats are excluded above.
					const cancellable = tasks.filter((t) => !findTaskInfraBinding(ctx.db, t.id));
					const skipped = tasks.length - cancellable.length;

					if (cancellable.length === 0) {
						return `No cancellable tasks matching payload: ${payloadMatch} (${skipped} skipped — ${SKIPPED_REASON})`;
					}

					let stopped = 0;
					let finishing = 0;
					for (const task of cancellable) {
						const outcome = cancelTask(ctx.db, task.id, ctx.siteId);
						if (outcome.stopped) stopped++;
						else if (outcome.wasRunning) finishing++;
					}

					const suffix = skipped > 0 ? ` (${skipped} skipped — ${SKIPPED_REASON})` : "";
					const runs = [
						stopped > 0 ? `${stopped} run(s) on this host stopped` : "",
						finishing > 0
							? `${finishing} run(s) still finishing on another host, stopping at its next heartbeat`
							: "",
					]
						.filter(Boolean)
						.join("; ");
					return `Cancelled ${cancellable.length} tasks matching payload: ${payloadMatch}${suffix}${runs ? ` (${runs})` : ""}${selfNote}`;
				}

				if (!taskId) {
					return "Error: must specify task_id, payload_match, or background_id";
				}

				// Missing and unauthorized ids answer alike, so ids cannot be probed.
				// Ownership comes before the guards below, which would name the task.
				const existing = ctx.db
					.prepare("SELECT id, type, owner_user_id FROM tasks WHERE id = ? AND deleted = 0")
					.get(taskId) as { id: string; type: string; owner_user_id: string | null } | null;

				if (!existing || !taskMutationAuthorizer(ctx)(existing)) {
					return `Error: Task not found: ${taskId}`;
				}

				// Heartbeat and consolidation tasks are perpetual system tasks,
				// uncancellable by design; the same refusal guards every cancel path.
				const refusal = cancelRefusal(existing);
				if (refusal) return `Error: ${refusal}`;

				// Cancelling its own run would abort this tool call mid-flight and lose the reply.
				if (ctx.taskId && existing.id === ctx.taskId) return `Error: ${SELF_CANCEL}`;

				// Webhook handlers, scheduled pre-checks, and connector subscriptions
				// own a backing event task (webhooks.task_id / checks.task_id /
				// connector_handles.task_id). Those tasks
				// share type "event" with ordinary --on tasks, so the guard keys off
				// the live binding rather than the type — the application-level
				// equivalent of a foreign-key constraint (#20: synced tables carry no
				// FK clauses). Cancelling the task out from under a live binding
				// orphans it and silently darks the event stream; the sanctioned
				// teardown (webhook deregister / check delete / connector detach) soft-deletes the
				// binding first, which releases the task for normal cancellation.
				const binding = findTaskInfraBinding(ctx.db, taskId);
				if (binding) {
					const release = bindingReleaseHint(binding);
					return `Error: Cannot cancel task ${taskId}: it backs ${binding.kind} '${binding.label}' (${release}; uncancellable while the binding is live)`;
				}

				const outcome = cancelTask(ctx.db, taskId, ctx.siteId);
				return `Task cancelled: ${taskId}${runNote(outcome)}`;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return `Error: ${message}`;
			}
		},
	};
}
