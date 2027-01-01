import {
	drainExternalWakeErasures,
	findLiveThreadById,
	findThreadArchiveBlocker,
	listLiveThreadIdsOlderThan,
	softDelete,
	type ThreadArchiveBlocker,
} from "@bound/core";
import { z } from "zod";
import { taskMutationAuthorizer } from "../task-ownership.js";
import type { RegisteredTool, ToolContext } from "../types";
import { defineToolSchema } from "./tool-schema";

function parseTimeOffset(offset: string): Date {
	const now = new Date();
	const match = offset.match(/^(\d+)(d|w|m)$/);

	if (!match) {
		throw new Error(`Invalid time offset format: ${offset}`);
	}

	const [, num, unit] = match;
	const n = Number.parseInt(num, 10);

	switch (unit) {
		case "d":
			now.setDate(now.getDate() - n);
			break;
		case "w":
			now.setDate(now.getDate() - n * 7);
			break;
		case "m":
			now.setMonth(now.getMonth() - n);
			break;
		default:
			throw new Error(`Unknown time unit: ${unit}`);
	}

	return now;
}

const archiveSchema = z.object({
	thread_id: z.string().optional().describe("Single thread ID to archive"),
	older_than: z
		.string()
		.optional()
		.describe("Archive threads older than this (e.g., '30d', '2w', '3m')"),
});

function formatArchiveBlockerError(threadId: string, blocker: ThreadArchiveBlocker): string {
	switch (blocker.kind) {
		case "webhook":
			return `Error: Cannot archive thread ${threadId}: it backs webhook '${blocker.label}' (delete the webhook to retire its thread)`;
		case "rss":
			return `Error: Cannot archive thread ${threadId}: it backs RSS feed '${blocker.label}' (delete the RSS feed to retire its thread)`;
		case "check":
			return `Error: Cannot archive thread ${threadId}: it backs scheduled check '${blocker.label}' (delete the check to retire its thread)`;
		case "connector":
			return `Error: Cannot archive thread ${threadId}: it backs connector '${blocker.label}' (detach the connector handle to retire its thread)`;
		case "task":
			return `Error: Cannot archive thread ${threadId}: it is bound to active task '${blocker.label}' (cancel the task first)`;
	}
}

export function createArchiveTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"archive",
		"Archive a thread to long-term storage",
		archiveSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Idempotent: archiving an already-archived thread is a no-op.
		idempotent: true,
		execute: async (raw: Record<string, unknown>) => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			try {
				const threadId = input.thread_id;
				const olderThan = input.older_than;
				// A thread is archived only by a caller the task rule lets change its
				// owner's work; anything else reads as missing and is never named (#891).
				const mayChange = taskMutationAuthorizer(ctx);
				const mayArchive = (thread: { user_id: string }) =>
					mayChange({ owner_user_id: thread.user_id });

				// Archive a specific thread
				if (threadId) {
					const existing = findLiveThreadById(ctx.db, threadId);

					if (!existing || !mayArchive(existing)) {
						return `Error: Thread not found: ${threadId}`;
					}

					const blocker = findThreadArchiveBlocker(ctx.db, threadId);
					if (blocker) {
						return formatArchiveBlockerError(threadId, blocker);
					}

					// Soft-delete the thread
					softDelete(ctx.db, "threads", threadId, ctx.siteId);
					// R-ET113: a queued external wake for the thread goes with it.
					drainExternalWakeErasures(ctx.db, ctx.siteId);

					return `Thread archived: ${threadId}`;
				}

				// Archive threads with no messages in N days
				if (olderThan) {
					const cutoffDate = parseTimeOffset(olderThan);
					const cutoffTime = cutoffDate.toISOString();

					// Find threads not modified since cutoff
					const threads = listLiveThreadIdsOlderThan(ctx.db, cutoffTime).filter(mayArchive);

					if (threads.length === 0) {
						return "No threads matched the criteria";
					}

					// Skip threads owned by live infrastructure bindings or active tasks.
					const archivable = threads.filter((t) => !findThreadArchiveBlocker(ctx.db, t.id));
					const skipped = threads.length - archivable.length;

					if (archivable.length === 0) {
						return `No archivable threads matched the criteria (${skipped} skipped — bound to a live connector, webhook, RSS feed, or active task)`;
					}

					// Archive matching threads
					for (const thread of archivable) {
						softDelete(ctx.db, "threads", thread.id, ctx.siteId);
					}
					drainExternalWakeErasures(ctx.db, ctx.siteId);

					const suffix =
						skipped > 0
							? ` (${skipped} skipped — bound to a live connector, webhook, RSS feed, or active task)`
							: "";
					return `Archived ${archivable.length} thread(s)${suffix}`;
				}

				return "Error: must specify thread_id or older_than";
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return `Error: ${message}`;
			}
		},
	};
}
