import { insertMessageRow } from "@bound/core";
import { type Message, randomUUID } from "@bound/shared";
import { z } from "zod";
import { ORDER_PAIRING, pairResults } from "../purge-substitution/pair-results";
import type { RegisteredTool, ToolContext } from "../types";
import { isYardClientBookkeepingRow } from "../yard-client-rows";
import { defineToolSchema } from "./tool-schema";

const purgeSchema = z.object({
	message_ids: z.string().optional().describe("Comma-separated message IDs to purge"),
	last_n: z.number().int().optional().describe("Purge the last N messages from the thread"),
	thread_id: z.string().optional().describe("Thread ID (defaults to current thread)"),
	summary: z.string().optional().describe("Optional summary text for the purge"),
});

type TargetRow = { id: string; thread_id: string };

/**
 * The results to purge with the targets, paired as context assembly does (#1028): those of a targeted
 * call and all that may be its own, or for a targeted result those that may answer its call. The
 * threads are read once, in the order of context assembly and without the text of the results.
 */
function resultsToPurge(db: ToolContext["db"], targets: TargetRow[]): string[] {
	const threads = [...new Set(targets.map((target) => target.thread_id))];
	const rows = db
		.prepare(
			`SELECT id, thread_id, role, tool_name, metadata,
			        CASE WHEN role = 'tool_call' THEN content ELSE '' END AS content
			 FROM messages
			 WHERE thread_id IN (${threads.map(() => "?").join(", ")}) AND deleted = 0
			 ORDER BY created_at ASC, rowid ASC`,
		)
		.all(...threads) as Message[];
	const byThread = new Map<string, Message[]>(threads.map((thread) => [thread, []]));
	for (const row of rows) {
		if (!isYardClientBookkeepingRow(row)) byThread.get(row.thread_id)?.push(row);
	}
	return [...byThread].flatMap(([thread, messages]) => {
		const { callOf, resultsOf, mayAnswer } = pairResults(messages);
		const ids = targets.filter((target) => target.thread_id === thread).map(({ id }) => id);
		return [
			...ids.flatMap((id) => resultsOf.get(id) ?? []),
			...mayAnswer(ids.map((id) => callOf.get(id) ?? id)),
		];
	});
}

export function createPurgeTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"purge",
		"Clear your head by purging unnecessary thoughts. Use this when you've realized a message is useless or too distracting for you to be productive.",
		purgeSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Non-idempotent: each call inserts a new purge record (with a fresh
		// generated id). Two calls with identical args produce two records.
		idempotent: false,
		execute: async (raw: Record<string, unknown>) => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			try {
				const now = new Date().toISOString();
				let targetIds: string[] = [];

				const messageIds = input.message_ids;
				const lastN = input.last_n;
				const threadIdParam = input.thread_id;
				const summaryText = input.summary;

				if (messageIds) {
					// Parse comma-separated IDs
					targetIds = messageIds.split(",").map((id) => id.trim());
				} else if (lastN && (threadIdParam || ctx.threadId)) {
					// Get last N messages from thread
					const n = lastN;

					if (n <= 0) {
						return "Error: last_n must be a positive integer";
					}

					const threadId = threadIdParam || ctx.threadId || "";

					if (!threadId) {
						return "Error: thread_id is required when using last_n";
					}

					const messages = ctx.db
						.prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?")
						.all(threadId, n) as Array<{ id: string }>;

					targetIds = messages.map((m) => m.id);
				} else {
					return "Error: must specify message_ids or (last_n and thread_id)";
				}

				// Tool-pair integrity: when a tool row is targeted, auto-include its paired tool_results
				if (targetIds.length > 0) {
					const placeholders = targetIds.map(() => "?").join(", ");
					const targeted = ctx.db
						.prepare(
							`SELECT id, thread_id FROM messages WHERE id IN (${placeholders}) AND role IN ('tool_call', 'tool_result')`,
						)
						.all(...targetIds) as TargetRow[];

					if (targeted.length > 0) {
						targetIds = [...new Set([...targetIds, ...resultsToPurge(ctx.db, targeted)])];
					}
				}

				// Create a purge message referencing the target IDs
				const purgeMessageId = randomUUID();
				const summary = summaryText ?? "Messages purged from conversation";
				const threadId = threadIdParam || ctx.threadId || "";

				// Store content as JSON with target_ids for context-assembly.ts to parse
				const content = JSON.stringify({
					target_ids: targetIds,
					summary,
					pairing: ORDER_PAIRING,
				});

				insertMessageRow(
					ctx.db,
					{
						id: purgeMessageId,
						thread_id: threadId,
						role: "purge",
						content,
						model_id: null,
						tool_name: null,
						created_at: now,
						modified_at: now,
						host_origin: ctx.siteId,
						deleted: 0,
						exit_code: null,
						metadata: null,
					},
					ctx.siteId,
				);

				return `Purge message created: ${purgeMessageId}\nTargeted ${targetIds.length} messages`;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return `Error: ${message}`;
			}
		},
	};
}
