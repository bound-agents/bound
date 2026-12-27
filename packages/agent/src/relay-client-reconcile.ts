import type { Database } from "bun:sqlite";
import {
	expireRelayOwnedClientToolCalls,
	findClientCallResult,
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
import { routeRelayResponse } from "./relay-router";
import type { TopologyRole } from "./topology";

/**
 * Error a session host relays for a call it sent to the client but can no
 * longer answer for (#786): the call may have run, so it must not be retried.
 */
export const RELAY_CLIENT_INDETERMINATE_ERROR =
	"The session host restarted while this client tool call was running; its outcome is unknown. Check its effect before repeating it.";

/**
 * Session-host boot recovery for relay-owned client tool calls (#786).
 *
 * The relay awaiter that would have returned a verdict died with the previous
 * process, and the inbound request was already consumed, so the ordinary
 * client-call reset would redeliver the call to a reconnecting client and
 * repeat its side effect with no route back to the producer. Instead every
 * in-flight relay-owned call is expired (never redelivered) and answered:
 * a persisted result relays as `client_result`; a call never sent to the
 * client relays a retriable error that attests it did not run; a call sent
 * to the client relays a non-retriable indeterminate error. Responses use the
 * awaiter's `response:<requestId>` fence, so one that already left is not
 * duplicated. No local wake is queued: the producer owns the loop.
 *
 * Must run before `resetProcessingClientToolCalls`. Returns calls answered.
 */
export function recoverRelayOwnedClientToolCalls(
	db: Database,
	siteId: string,
	topologyRole?: TopologyRole,
): number {
	let answered = 0;
	for (const entry of expireRelayOwnedClientToolCalls(db)) {
		if (!entry.relay_request_id || !entry.relay_source_site || !entry.event_payload) continue;
		let callId: string | undefined;
		try {
			callId = (JSON.parse(entry.event_payload) as { call_id?: string }).call_id;
		} catch {
			callId = undefined;
		}
		if (!callId) continue;
		// As on the live path, only a persisted row can justify `client_result`:
		// the producer will not append a row for that response kind.
		const known = findClientCallResult(db, entry.thread_id, callId, entry.message_id);
		const response = known
			? {
					kind: "client_result" as const,
					payload: {
						call_id: callId,
						content: known.content,
						is_error: known.isError,
					},
				}
			: entry.status === "pending"
				? {
						kind: "error" as const,
						payload: {
							error:
								"The session host restarted before sending this client tool call to the client",
							retriable: true,
							definitely_not_executed: true,
						},
					}
				: {
						kind: "error" as const,
						payload: { error: RELAY_CLIENT_INDETERMINATE_ERROR, retriable: false },
					};
		const routed = routeRelayResponse(db, {
			targetSiteId: entry.relay_source_site,
			sourceSiteId: siteId,
			kind: response.kind,
			refId: entry.relay_request_id,
			idempotencyKey: `response:${entry.relay_request_id}`,
			payload: JSON.stringify(response.payload),
			timeoutMs: 5 * 60 * 1000,
			topologyRole,
		});
		if (routed.path !== "error") answered++;
	}
	return answered;
}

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
			const { call_message: named } = parseMetadata(row.metadata);
			const latest = findLatestToolResultRowByCallId(
				db,
				row.thread_id,
				row.tool_name,
				typeof named === "string" ? named : undefined,
			);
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
