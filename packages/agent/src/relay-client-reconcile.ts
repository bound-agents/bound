import type { Database } from "bun:sqlite";
import {
	findLatestToolResultRowByCallId,
	listRelayPendingClientToolResults,
	updateRow,
} from "@bound/core";
import {
	capToolResultContent,
	clientResultPayloadSchema,
	errorPayloadSchema,
	parseJsonSafe,
} from "@bound/shared";
import { readDurableResponseEntry } from "./relay-await-helpers";

/**
 * Metadata key on a producer `tool_result` row whose relayed client tool wait
 * ended (timeout or loop abort) before the session host's verdict arrived
 * (#788). `await_id` is the relay request id the late response correlates by.
 */
export const RELAY_CLIENT_PENDING_KEY = "relay_client_pending";

/** Content of the producer row while a relayed call's outcome is unknown. */
export function relayClientPendingContent(toolName: string): string {
	return `Error: no result arrived for client tool "${toolName}" before the relay wait ended. The call may still have run on the session host, so its outcome is unknown; check its effect before repeating it.`;
}

function parseMetadata(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * Settle producer placeholders for relayed client tool calls whose verdict
 * landed after the waiting loop gave up (#788).
 *
 * The placeholder row IS the call's single answer: a known late outcome
 * rewrites it in place, so the call is never replayed and no second
 * `tool_result` row is appended. The verdict comes from the late relay
 * response in this host's spool (claimed, delivered, then acked), or from
 * the session host's synced `tool_result` row for the call. A call with
 * neither keeps its indeterminate placeholder.
 *
 * Returns the number of placeholders settled.
 */
export function reconcileRelayedClientResults(
	db: Database,
	siteId: string,
	threadId?: string,
): number {
	let settled = 0;
	for (const row of listRelayPendingClientToolResults(db, threadId)) {
		let verdict: { content: string; isError: boolean } | null = null;
		let ack: (() => void) | null = null;
		const entry = readDurableResponseEntry(db, row.await_id, siteId);
		if (entry) {
			ack = entry.settle;
			if (entry.kind === "client_result") {
				const parsed = parseJsonSafe(clientResultPayloadSchema, entry.payload, entry.kind);
				verdict = parsed.ok
					? { content: parsed.value.content, isError: parsed.value.is_error }
					: { content: "Error: malformed client_result payload", isError: true };
			} else if (entry.kind === "error") {
				const parsed = parseJsonSafe(errorPayloadSchema, entry.payload, entry.kind);
				verdict = {
					content: `Error: ${parsed.ok ? parsed.value.error : entry.payload}`,
					isError: true,
				};
			} else {
				verdict = {
					content: `Error: unexpected relay response kind "${entry.kind}"`,
					isError: true,
				};
			}
		} else {
			// The session host's own row for the call, synced here.
			const latest = findLatestToolResultRowByCallId(db, row.thread_id, row.tool_name);
			if (latest && latest.id !== row.id && latest.exit_code !== null) {
				verdict = { content: latest.content, isError: latest.exit_code !== 0 };
			}
		}
		if (!verdict) continue;

		const { [RELAY_CLIENT_PENDING_KEY]: _pending, ...rest } = parseMetadata(row.metadata);
		updateRow(
			db,
			"messages",
			row.id,
			{
				content: capToolResultContent(verdict.content),
				exit_code: verdict.isError ? 1 : 0,
				metadata: JSON.stringify({ ...rest, relay_client_reconciled: true }),
			},
			siteId,
		);
		// Deliver before ack: the row now holds the verdict.
		ack?.();
		settled++;
	}
	return settled;
}
