import { insertMessageRow } from "@bound/core";
import { randomUUID } from "@bound/shared";
import { z } from "zod";
import type { RegisteredTool, ToolContext } from "../types";
import { defineToolSchema } from "./tool-schema";

const purgeSchema = z.object({
	message_ids: z.string().optional().describe("Comma-separated message IDs to purge"),
	last_n: z.number().int().optional().describe("Purge the last N messages from the thread"),
	thread_id: z.string().optional().describe("Thread ID (defaults to current thread)"),
	summary: z.string().optional().describe("Optional summary text for the purge"),
});

type CallRow = { id: string; thread_id: string; created_at: string };

/**
 * Finds the result of a call: the first that names it, else the next one in its thread that names
 * none (#1021). Context assembly adds any further results. The results are read once for all calls.
 */
function resultFinder(db: ToolContext["db"], calls: CallRow[]) {
	const threads = [...new Set(calls.map((call) => call.thread_id))];
	const results = db
		.prepare(
			`SELECT id, thread_id, created_at,
			        CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.call_message') END AS named
			 FROM messages
			 WHERE thread_id IN (${threads.map(() => "?").join(", ")}) AND role = 'tool_result'
			 ORDER BY created_at ASC`,
		)
		.all(...threads) as Array<CallRow & { named: string | null }>;
	const own = new Map<string, string>();
	const unnamed = new Map<string, CallRow[]>(threads.map((thread) => [thread, []]));
	for (const result of results) {
		if (result.named === null) unnamed.get(result.thread_id)?.push(result);
		else {
			const key = `${result.thread_id}\0${result.named}`;
			if (!own.has(key)) own.set(key, result.id);
		}
	}
	return (call: CallRow): string | undefined => {
		const named = own.get(`${call.thread_id}\0${call.id}`);
		if (named !== undefined) return named;
		const rows = unnamed.get(call.thread_id) ?? [];
		let low = 0;
		let high = rows.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (rows[middle].created_at > call.created_at) high = middle;
			else low = middle + 1;
		}
		return rows[low]?.id;
	};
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

				// Tool-pair integrity: when a tool_call is targeted, auto-include its paired tool_result
				if (targetIds.length > 0) {
					const targetSet = new Set(targetIds);
					const placeholders = targetIds.map(() => "?").join(", ");
					const targeted = ctx.db
						.prepare(
							`SELECT id, thread_id, created_at FROM messages WHERE id IN (${placeholders}) AND role = 'tool_call'`,
						)
						.all(...targetIds) as CallRow[];

					const additionalIds: string[] = [];
					const findResult = targeted.length > 0 ? resultFinder(ctx.db, targeted) : null;
					for (const call of targeted) {
						const paired = findResult?.(call);
						if (paired && !targetSet.has(paired)) {
							additionalIds.push(paired);
							targetSet.add(paired);
						}
					}

					if (additionalIds.length > 0) {
						targetIds = [...targetIds, ...additionalIds];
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
