import type { Database as BunDatabase } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { findLiveThreadById, findThreadAgentIdById, writeMessageMetadata } from "@bound/core";
import { z } from "zod";
import { isAuxLoopRunning } from "../aux-agent-loop.js";
import { clientSessionWakeupWarning } from "../delegation.js";
import { callerActingIdentities } from "../task-ownership.js";
import { describeThreadAgent } from "../thread-identity.js";
import type { RegisteredTool, ToolContext } from "../types";
import { routeNotificationWakeup } from "../wakeup-routing.js";
import { defineToolSchema } from "./tool-schema";

const notifySchema = z.object({
	thread_id: z.string().describe("Target thread ID"),
	message: z.string().describe("Message to deliver to the target thread"),
	background: z
		.boolean()
		.optional()
		.describe(
			"Fire-and-forget: enqueue the message and return immediately without waiting for a reply (default false)",
		),
	timeout: z
		.number()
		.optional()
		.describe(
			"Milliseconds to wait for the target thread's reply (default 300000; ignored when background)",
		),
});

const POLL_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 300000; // 5 minutes

// Read at call-time so tests can collapse the 2s production sleep to a few ms
// without altering behavior (set in scripts/test-preload.ts).
function pollIntervalMs(): number {
	const override = Number(process.env.BOUND_NOTIFY_POLL_INTERVAL_MS);
	return Number.isFinite(override) && override > 0 ? override : POLL_INTERVAL_MS;
}

/**
 * Cross-thread messaging (#538). Synchronous by default: the wakeup carries a
 * correlation id and the call polls synced `messages` metadata until the target
 * turn's final assistant message is stamped by `runIntrospectResponseStamp`.
 * `background: true` enqueues a proactive wakeup and returns at once.
 *
 * The wire payload types (`introspect` with `correlation_id`, `proactive`) and
 * the `introspect_id` / `introspect_response_id` metadata keys are unchanged so
 * queued rows and peers on older builds keep interoperating.
 */
export function createNotifyTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"notify",
		"Send a message to another thread and trigger inference there. By default waits for that thread's reply and returns it (up to `timeout`); pass `background: true` to enqueue and return immediately. In your own threads you are both the sender and the receiver: write a note to yourself, and say so when you are passing on something the user said. An aux thread belongs to a different agent, which sees the message as coming from the main agent. Check that the target thread has the capabilities to act on the message before using this.",
		notifySchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Non-idempotent: each call sends another message to the target.
		idempotent: false,
		execute: async (raw: Record<string, unknown>) => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const { thread_id, message, background } = parsed.value;

			try {
				if (!thread_id.trim()) {
					return "Error: thread_id is required and cannot be empty";
				}
				if (!message.trim()) {
					return "Error: Missing notification message";
				}

				if (thread_id === ctx.threadId) {
					return "Error: Cannot notify the current thread (self-target). Run notify from a background task to deliver to this thread.";
				}

				const thread = findLiveThreadById(ctx.db, thread_id);
				if (!thread) {
					return `Error: Thread not found or is deleted: ${thread_id}`;
				}

				const caller = ctx.threadId ? findLiveThreadById(ctx.db, ctx.threadId) : null;
				// Cross-user isolation stays strict between distinct humans; the
				// system/operator principal spans both `system` delivery threads and
				// operator-owned task threads (#645, #647).
				if (
					caller?.user_id &&
					thread.user_id &&
					!callerActingIdentities(ctx.db, {
						threadUserId: caller.user_id,
						taskId: ctx.taskId,
						operatorUserId: ctx.operatorUserId,
					}).has(thread.user_id)
				) {
					return "Error: Cannot notify a thread owned by a different user.";
				}

				// An aux thread is owned by its nested loop; the dispatcher never claims
				// for it (#294). Only a loop running here drains the queue between
				// turns, so anything else would strand the row while this tool
				// reported success.
				const targetAgentId = findThreadAgentIdById(ctx.db, thread.id)?.agent_id ?? null;
				const isAuxTarget = targetAgentId !== null;
				// #724: who sent this, as the receiving agent knows them.
				const sender = describeThreadAgent(ctx.db, ctx.agentId ?? null, targetAgentId);
				if (isAuxTarget && !isAuxLoopRunning(thread.id)) {
					return `Error: aux thread ${thread_id} has no loop running on this host, so nothing would deliver the notification. Not enqueued.`;
				}

				// Non-fatal advisory (#96): a sessionless boundless target still
				// enqueues, but the woken loop can't run client tools until reconnect.
				const warning = clientSessionWakeupWarning(ctx.db, thread.id);

				// Aux loops inject notifications mid-run and never stamp correlated
				// replies (only the main dispatcher runs runIntrospectResponseStamp),
				// so a synchronous wait would always time out. Deliver in background.
				if (background || isAuxTarget) {
					// Route the wakeup to the host that should run the woken loop (#91,
					// #818): a live WS session's host, else the thread's live loop host. A
					// local enqueue on THIS host would mint a second loop beside that one.
					const routed = routeNotificationWakeup(
						ctx.db,
						ctx.eventBus,
						ctx.siteId,
						thread.id,
						{
							type: "proactive",
							source_thread: ctx.threadId ?? null,
							sender,
							content: message.trim(),
							notification_id: randomUUID(),
						},
						ctx.topologyRole,
					);
					const confirmation = isAuxTarget
						? `Notification queued for running aux thread ${thread_id}; its loop injects it before its next model call.${background ? "" : " Aux threads do not return correlated replies, so this was delivered in background mode."}`
						: routed.delivery === "relayed"
							? `Notification enqueued for thread ${thread_id} (routed to host ${routed.targetHostName}).`
							: `Notification enqueued for thread ${thread_id}.`;
					return warning ? `${confirmation}\n${warning}` : confirmation;
				}

				const withWarning = (result: string): string =>
					warning ? `${warning}\n\n${result}` : result;

				const correlationId = randomUUID();
				// Same routing as above; the reply comes back via synced messages
				// metadata, so the polling below works regardless of which host runs
				// the target loop.
				routeNotificationWakeup(
					ctx.db,
					ctx.eventBus,
					ctx.siteId,
					thread.id,
					{
						type: "introspect",
						correlation_id: correlationId,
						source_thread: ctx.threadId ?? null,
						sender,
						content: message,
						notification_id: randomUUID(),
					},
					ctx.topologyRole,
				);

				const timeout = parsed.value.timeout ?? DEFAULT_TIMEOUT_MS;
				const startTime = Date.now();
				// 5-second clock-skew buffer for cross-host scenarios
				const dispatchTime = new Date(Date.now() - 5000).toISOString();

				while (true) {
					const candidates = ctx.db
						.query(
							"SELECT id, content, metadata FROM messages WHERE thread_id = ? AND role = 'assistant' AND metadata IS NOT NULL AND created_at >= ? AND deleted = 0",
						)
						.all(thread.id, dispatchTime) as Array<{
						id: string;
						content: string;
						metadata: string;
					}>;

					for (const row of candidates) {
						const meta = parseMetadata(row.metadata);
						// A single string, or an array when several requests share a turn.
						if (
							meta?.introspect_response_id === correlationId ||
							(Array.isArray(meta?.introspect_response_id) &&
								meta.introspect_response_id.includes(correlationId))
						) {
							return withWarning(row.content);
						}
					}

					// An external turn keeps the start time of its open record, which can
					// predate this notification, and its end shows only in modified_at
					// (2026-12-29-antigravity-external-turns.md R-ET146). A later open turn
					// stays the latest, so an earlier error does not end the wait (R-ET150).
					// A soft delete also bumps modified_at, so deleted external turns are
					// skipped; native turns match as before.
					const latestTurn = ctx.db
						.query(
							"SELECT status FROM turns WHERE thread_id = ?1 AND (session_id IS NULL OR deleted = 0) AND (created_at >= ?2 OR (session_id IS NOT NULL AND modified_at >= ?2)) ORDER BY CASE WHEN session_id IS NOT NULL THEN modified_at ELSE created_at END DESC LIMIT 1",
						)
						.get(thread.id, dispatchTime) as { status: string | null } | null;

					if (latestTurn?.status === "error") {
						return withWarning("Error: Target thread encountered an error during processing.");
					}
					if (latestTurn?.status === "aborted") {
						return withWarning("Error: Target thread's turn was aborted.");
					}

					if (Date.now() - startTime >= timeout) {
						return withWarning(
							`Error: notify timed out after ${timeout}ms waiting for a reply from thread ${thread_id}. The message stays queued there; use background: true when no reply is needed.`,
						);
					}

					// Never sleep past the remaining timeout budget.
					const remaining = timeout - (Date.now() - startTime);
					const sleepMs = Math.min(pollIntervalMs(), remaining);
					await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
				}
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return `Error: ${msg}`;
			}
		},
	};
}

/** Parsed message metadata, or null when the column holds malformed JSON. */
function parseMetadata(raw: string): Record<string, unknown> | null {
	try {
		return JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Post-loop hook: stamp the last assistant message with `introspect_response_id`.
 * Called after the agent loop drains to mark the reply to every synchronous
 * `notify` request (wakeup payload type `introspect`) that arrived during the
 * turn. No-op when the turn carried none; a single assistant reply answers all
 * requests that shared the turn.
 *
 * A thread holding a future-dated message dates every later row past the clock, so
 * `created_at` alone would also match earlier turns; `modified_at` keeps the time a
 * row was written (#917).
 */
export async function runIntrospectResponseStamp(params: {
	db: BunDatabase;
	siteId: string;
	threadId: string;
	turnStartAt: string;
}): Promise<void> {
	const devMessages = params.db
		.query(
			"SELECT id, metadata FROM messages WHERE thread_id = ?1 AND role = 'developer' AND created_at >= ?2 AND COALESCE(modified_at, created_at) >= ?2 AND metadata IS NOT NULL AND deleted = 0",
		)
		.all(params.threadId, params.turnStartAt) as Array<{
		id: string;
		metadata: string;
	}>;

	const correlationIds: string[] = [];
	for (const msg of devMessages) {
		const introspectId = parseMetadata(msg.metadata)?.introspect_id;
		if (typeof introspectId === "string") correlationIds.push(introspectId);
	}

	if (correlationIds.length === 0) return;

	const lastAssistant = params.db
		.query(
			"SELECT id FROM messages WHERE thread_id = ?1 AND role = 'assistant' AND created_at >= ?2 AND COALESCE(modified_at, created_at) >= ?2 AND deleted = 0 ORDER BY created_at DESC LIMIT 1",
		)
		.get(params.threadId, params.turnStartAt) as { id: string } | null;

	if (!lastAssistant) return;

	// Single string for one ID, array for several.
	const metadataEntries: Record<string, unknown> = {
		introspect_response_id: correlationIds.length === 1 ? correlationIds[0] : correlationIds,
	};

	writeMessageMetadata(params.db, lastAssistant.id, metadataEntries, params.siteId);
}
