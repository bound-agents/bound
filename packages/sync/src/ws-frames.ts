// WebSocket frame codec for sync protocol with XChaCha20-Poly1305 encryption

import { MAX_SYNC_RECOVERY_RETRY_MS } from "@bound/core";
import { parseHlc, type Result } from "@bound/shared";
import { decryptBody, encryptBody } from "./encryption.js";
import {
	RECOVERY_CAPABILITY,
	RECOVERY_NOTICE_CAPABILITY,
	RECOVERY_PAGE_CAPABILITY,
	RECOVERY_PROOF_CAPABILITY,
	type RecoveryCapability,
} from "./recovery-capability.js";
import type { RecoveryObligation } from "./recovery-obligation.js";
import {
	RECOVERY_PAGE_FAILURES,
	RECOVERY_TRANSFER_BODY_BYTES,
	type RecoveryPageReply,
	type RecoveryPageRequest,
} from "./recovery-page-wire.js";
import type { RecoveryProofReply, RecoveryProofRequest } from "./recovery-session.js";

export enum WsMessageType {
	CHANGELOG_PUSH = 0x01,
	CHANGELOG_ACK = 0x02,
	RELAY_SEND = 0x03,
	RELAY_DELIVER = 0x04,
	RELAY_ACK = 0x05,
	DRAIN_REQUEST = 0x06,
	DRAIN_COMPLETE = 0x07,
	/** Plaintext in-band handshake (handshake suites only); never passes through encode/decodeFrame. */
	HANDSHAKE_INIT = 0x08,
	HANDSHAKE_RESPONSE = 0x09,
	HANDSHAKE_FINISH = 0x0a,
	SNAPSHOT_BEGIN = 0x10,
	SNAPSHOT_CHUNK = 0x11,
	SNAPSHOT_END = 0x12,
	SNAPSHOT_ACK = 0x13,
	RESEED_REQUEST = 0x14,
	CONSISTENCY_REQUEST = 0x20,
	CONSISTENCY_RESPONSE = 0x21,
	SYNC_STREAM_CANCEL = 0x22,
	ROW_PULL_REQUEST = 0x30,
	ROW_PULL_RESPONSE = 0x31,
	ROW_PULL_ACK = 0x32,
	SPOOL_TRANSFER = 0x40,
	SPOOL_TRANSFER_ACK = 0x41,
	/** Symmetric vault key ring exchange (R-CS9/R-CS10); post-handshake encrypted sessions only. */
	VAULT_KEY_SYNC = 0x50,
	RECOVERY_PROOF = 0x51,
	RECOVERY_GAP = 0x52,
	RECOVERY_PAGE_REQUEST = 0x53,
	RECOVERY_PAGE_REPLY = 0x54,
	ERROR = 0xff,
}

/**
 * True if a raw frame's leading type byte is a durable-work spool-family frame
 * (SPOOL_TRANSFER 0x40 or SPOOL_TRANSFER_ACK 0x41). `encodeFrame` writes the type
 * byte PLAINTEXT at offset 0, so this survives encryption and decode failure — it
 * is safe to test against `frame[0]` on both the send and raw-receive paths before
 * `decodeFrame` runs. Single source of truth for the #253 spool-wedge canaries so
 * both ends agree on which bytes are worth a per-frame log.
 */
export function isSpoolFrameByte(byte: number | undefined): boolean {
	return byte === WsMessageType.SPOOL_TRANSFER || byte === WsMessageType.SPOOL_TRANSFER_ACK;
}

export type ChangelogPushPayload = {
	entries: Array<{
		hlc: string;
		table_name: string;
		row_id: string;
		site_id: string;
		timestamp: string;
		row_data: Record<string, unknown>;
	}>;
};

export type ChangelogAckPayload = {
	cursor: string;
};

export type RelaySendPayload = {
	entries: Array<{
		id: string;
		target_site_id: string;
		kind: string;
		ref_id: string | null;
		idempotency_key: string | null;
		stream_id: string | null;
		expires_at: string;
		payload: unknown;
		trace_context?: string | null;
	}>;
};

export type RelayDeliverPayload = {
	entries: Array<{
		id: string;
		source_site_id: string;
		kind: string;
		ref_id: string | null;
		idempotency_key: string | null;
		stream_id: string | null;
		expires_at: string;
		payload: unknown;
		trace_context?: string | null;
	}>;
};

export type RelayAckPayload = {
	ids: string[];
};

/**
 * Spool transfer of durable_work rows to a peer's local work table (R-DW10/R-DW11).
 * Carries IMMUTABLE work identity PLUS the sender's transfer-generation `token`
 * (minted by beginDurableWorkTransfer) — no other mutable claim state
 * (claim_state, claimed_at, attempt_count) travels. The receiver inserts a fresh
 * pending row, echoes the token back in the ack so the sender fences the exact
 * generation it sent (see {@link SpoolTransferAckPayload}), and claims the row
 * locally. The token crosses only the authenticated, encrypted WS channel
 * between peers that already exchange full row payloads, so it exposes no new
 * trust surface. Batched like RELAY_SEND for drain efficiency.
 */
export type SpoolTransferPayload = {
	entries: Array<{
		id: string;
		target_site_id: string;
		source_site: string | null;
		kind: string;
		payload: unknown;
		idempotency_key: string;
		ref_id: string | null;
		stream_id: string | null;
		expires_at: string | null;
		received_at: string | null;
		trace_context?: string | null;
		/** Sender's transfer-generation token; echoed back in the ack to fence staleness. */
		token: string;
	}>;
};

/**
 * Acknowledges that the listed ids are now durable on the receiver — both
 * newly-inserted rows AND rows the (kind, idempotency_key) fence deduplicated.
 * Each entry echoes back the exact transfer-generation `token` the sender sent
 * on the SPOOL_TRANSFER, so the sender retires ONLY the generation it shipped:
 * a stale ack for a row that was reclaimed by boot recovery and re-begun with a
 * new token is fenced end-to-end by {@link acknowledgeDurableWorkTransfer} and
 * is a no-op. Without the echoed token the handler would have to read whatever
 * token is currently on the row, silently converting any ack into an ack for
 * the current generation.
 */
export type SpoolTransferAckPayload = {
	entries: Array<{ id: string; token: string }>;
};

/**
 * Carries the sender's full vault key ring (R-CS10). Travels only inside the
 * post-handshake XChaCha20-Poly1305 session (R-CS29); the receiver validates
 * every entry before merging.
 */
export type VaultKeySyncPayload = {
	keys: Record<string, unknown>;
};

export type DrainRequestPayload = {
	reason: string;
};

export type DrainCompletePayload = {
	success: boolean;
};

export type SnapshotBeginPayload = {
	/** HLC at the moment seeding started — changelog catchup starts from here. */
	snapshot_hlc: string;
	/** Ordered list of table names that will be seeded. */
	tables: string[];
};

export type SnapshotChunkPayload = {
	table_name: string;
	/** Byte offset within the table (for resume). */
	offset: number;
	/** Rows in this chunk. Each row is { column: value }. Empty for column-chunk frames. */
	rows: Array<Record<string, unknown>>;
	/** Whether this is the final chunk for this table. */
	last: boolean;
	/** PK value of the row being column-chunked (absent for normal row frames). */
	col_chunk_row_id?: string;
	/** Column name being sent in pieces. */
	col_chunk_column?: string;
	/** 0-based index of this chunk within the column value. */
	col_chunk_index?: number;
	/** True if this is the last chunk for this column of this row. */
	col_chunk_final?: boolean;
	/** The chunk content (substring of the column value). */
	col_chunk_data?: string;
};

export type SnapshotEndPayload = {
	/** Total tables seeded. */
	table_count: number;
	/** Total rows seeded. */
	row_count: number;
};

export type SnapshotAckPayload = {
	/** The snapshot_hlc from SNAPSHOT_BEGIN, confirming successful application. */
	snapshot_hlc: string;
};

export type ReseedRequestPayload = {
	/** Human-readable reason for this reseed request (logged, not acted upon). */
	reason: string;
};

type W3CTraceCarrier = {
	traceparent: string;
	tracestate?: string;
};

export type ConsistencyRequestPayload = {
	tables: string[];
	request_id?: string;
	/**
	 * Resume cursor: tells the hub to start streaming from this position
	 * instead of (0, 0). Used when a consistency exchange is interrupted by
	 * a connection drop and the spoke reconnects to continue where it left off.
	 */
	resume_table_index?: number;
	resume_offset?: number;
	/** Optional W3C parent context for hub-side serving telemetry. */
	trace_context?: W3CTraceCarrier;
	/**
	 * Requester's per-table state digests (`v1:<sha256 hex>`), keyed by table
	 * name. A responder whose own digest for a table is equal answers that table
	 * with a single `digest_match` frame instead of its row advertisement.
	 * Optional: older responders ignore it, and an absent or malformed digest
	 * keeps the full row stream for that table.
	 */
	table_digests?: Record<string, string>;
	/**
	 * Requester's per-bucket state digests (#410): for each table, exactly
	 * `TABLE_DIGEST_BUCKET_COUNT` `b1:<sha256 hex>` entries indexed by bucket. A
	 * responder that understands them streams only the rows of mismatched
	 * buckets, or answers the table with one `digest_match` frame whose `digest`
	 * is the `bt1:` summary when every bucket matches. Older responders ignore
	 * the field; a missing or malformed entry falls back to `table_digests`.
	 */
	table_bucket_digests?: Record<string, string[]>;
	/**
	 * Bucket scope of the table at `resume_table_index`, echoed from the
	 * interrupted stream's `bucket_scope` so the responder resumes `resume_offset`
	 * inside the same `(bucket, pk)`-ordered row set.
	 */
	resume_bucket_scope?: number[];
};

export type ConsistencyResponsePayload = {
	table: string;
	pks: string[];
	/**
	 * Per-row state entries parallel to `pks` (same length, same order). Each
	 * entry pairs a primary key with a content hash and `modified_at` for
	 * bidirectional last-writer-wins resolution on mismatched hashes.
	 *
	 * Optional for backward compatibility: older hubs return only `pks`, in
	 * which case the receiver falls back to PK-presence diff (legacy behavior,
	 * which does not detect tier flips, soft-deletes, or value mutations on
	 * rows whose PK exists on both sides).
	 */
	entries?: Array<{ pk: string; hash: string; modified_at: string | null }>;
	count: number;
	has_more: boolean;
	table_index: number;
	table_count: number;
	all_done: boolean;
	request_id?: string;
	/** Serialized hub-side serving spans, present only on the terminal frame. */
	trace_data?: string;
	/**
	 * The responder's digest for `table` equals the requester's `table_digests`
	 * entry, so this frame carries no rows (`pks`/`entries` are empty) and the
	 * requester skips the table's diff. Optional for backward compatibility.
	 */
	digest_match?: boolean;
	/** The responder's table digest, echoed so the requester can verify a match. */
	digest?: string;
	/**
	 * Ascending bucket indexes this table's advertisement is limited to (#410).
	 * Present on every frame of a bucket-scoped table; the requester diffs only
	 * its local rows in these buckets. Absent means the whole table.
	 */
	bucket_scope?: number[];
};

export type RowPullRequestPayload = {
	request_id: string;
	tables: Array<{ table: string; pks: string[] }>;
	/** Opt in to outcome ACKs; absent on legacy spokes. */
	apply_report?: true;
};

export type RowPullResponsePayload = {
	request_id: string;
	table_name: string;
	rows: Array<Record<string, unknown>>;
	last: boolean;
	/** A hub that consumes outcome ACKs echoes the request's opt-in. */
	apply_report?: true;
	col_chunk_row_id?: string;
	col_chunk_column?: string;
	col_chunk_index?: number;
	col_chunk_final?: boolean;
	col_chunk_data?: string;
};

export type RowPullResult = {
	applied: number;
	skipped: number;
	failed: number;
	by_table: Record<string, { applied: number; skipped: number; failed: number }>;
};

export type RowPullAckPayload = { request_id: string } & Partial<RowPullResult>;

export type ErrorPayload = {
	code: string;
	request_id?: string;
	message: string;
	/** Serialized terminal spans for a failed request, if tracing was requested. */
	trace_data?: string;
};

export type WsFrame =
	| { type: WsMessageType.HANDSHAKE_FINISH; payload: { capability: RecoveryCapability } }
	| { type: WsMessageType.RECOVERY_GAP; payload: RecoveryObligation }
	| { type: WsMessageType.RECOVERY_PAGE_REQUEST; payload: RecoveryPageRequest }
	| { type: WsMessageType.RECOVERY_PAGE_REPLY; payload: RecoveryPageReply }
	| { type: WsMessageType.RECOVERY_PROOF; payload: RecoveryProofRequest | RecoveryProofReply }
	| {
			type: WsMessageType.CHANGELOG_PUSH;
			payload: ChangelogPushPayload;
	  }
	| {
			type: WsMessageType.CHANGELOG_ACK;
			payload: ChangelogAckPayload;
	  }
	| {
			type: WsMessageType.RELAY_SEND;
			payload: RelaySendPayload;
	  }
	| {
			type: WsMessageType.RELAY_DELIVER;
			payload: RelayDeliverPayload;
	  }
	| {
			type: WsMessageType.RELAY_ACK;
			payload: RelayAckPayload;
	  }
	| {
			type: WsMessageType.DRAIN_REQUEST;
			payload: DrainRequestPayload;
	  }
	| {
			type: WsMessageType.DRAIN_COMPLETE;
			payload: DrainCompletePayload;
	  }
	| {
			type: WsMessageType.SNAPSHOT_BEGIN;
			payload: SnapshotBeginPayload;
	  }
	| {
			type: WsMessageType.SNAPSHOT_CHUNK;
			payload: SnapshotChunkPayload;
	  }
	| {
			type: WsMessageType.SNAPSHOT_END;
			payload: SnapshotEndPayload;
	  }
	| {
			type: WsMessageType.SNAPSHOT_ACK;
			payload: SnapshotAckPayload;
	  }
	| {
			type: WsMessageType.RESEED_REQUEST;
			payload: ReseedRequestPayload;
	  }
	| { type: WsMessageType.SYNC_STREAM_CANCEL; payload: SyncStreamCancelPayload }
	| {
			type: WsMessageType.CONSISTENCY_REQUEST;
			payload: ConsistencyRequestPayload;
	  }
	| {
			type: WsMessageType.CONSISTENCY_RESPONSE;
			payload: ConsistencyResponsePayload;
	  }
	| {
			type: WsMessageType.ROW_PULL_REQUEST;
			payload: RowPullRequestPayload;
	  }
	| {
			type: WsMessageType.ROW_PULL_RESPONSE;
			payload: RowPullResponsePayload;
	  }
	| {
			type: WsMessageType.ROW_PULL_ACK;
			payload: RowPullAckPayload;
	  }
	| {
			type: WsMessageType.ERROR;
			payload: ErrorPayload;
	  }
	| {
			type: WsMessageType.SPOOL_TRANSFER;
			payload: SpoolTransferPayload;
	  }
	| {
			type: WsMessageType.SPOOL_TRANSFER_ACK;
			payload: SpoolTransferAckPayload;
	  }
	| {
			type: WsMessageType.VAULT_KEY_SYNC;
			payload: VaultKeySyncPayload;
	  };

export type SyncStreamCancelPayload = {
	stream: "consistency" | "row_pull";
	request_id: string;
};

export type WsFrameError =
	"frame_too_short" | "unknown_type" | "decryption_failed" | "invalid_payload";

/**
 * Encode a message into a WebSocket frame with XChaCha20-Poly1305 encryption.
 * Frame format: [1 byte type][24 bytes nonce][N bytes ciphertext (includes auth tag)]
 */
export function encodeFrame(
	type: WsMessageType,
	payload: unknown,
	symmetricKey: Uint8Array,
): Uint8Array {
	const jsonStr = JSON.stringify(payload);
	const plaintext = new TextEncoder().encode(jsonStr);

	const { ciphertext, nonce } = encryptBody(plaintext, symmetricKey);

	const frameSize = 1 + 24 + ciphertext.length;
	const frame = new Uint8Array(frameSize);
	frame[0] = type;
	frame.set(nonce, 1);
	frame.set(ciphertext, 25);

	return frame;
}

/**
 * Decode a WebSocket frame with XChaCha20-Poly1305 decryption.
 * Validates frame format, type, and decrypts payload.
 * Decryption failures (tampered ciphertext) are handled gracefully
 * and do not throw — they return an error result.
 */
export function decodeFrame(
	frame: Uint8Array,
	symmetricKey: Uint8Array,
): Result<WsFrame, WsFrameError> {
	// Minimum frame size: 1 (type) + 24 (nonce) + 16 (minimum ciphertext with auth tag)
	if (frame.length < 41) {
		return { ok: false, error: "frame_too_short" };
	}

	const typeByte = frame[0];
	if (
		((typeByte === WsMessageType.RECOVERY_PROOF ||
			typeByte === WsMessageType.RECOVERY_GAP ||
			typeByte === WsMessageType.RECOVERY_PAGE_REQUEST) &&
			frame.length > 2048) ||
		(typeByte === WsMessageType.RECOVERY_PAGE_REPLY &&
			frame.length > RECOVERY_TRANSFER_BODY_BYTES + 2048)
	)
		return { ok: false, error: "invalid_payload" };

	if (!Object.values(WsMessageType).includes(typeByte)) {
		return { ok: false, error: "unknown_type" };
	}

	const nonce = frame.slice(1, 25);
	const ciphertext = frame.slice(25);

	let plaintext: Uint8Array;
	try {
		plaintext = decryptBody(ciphertext, nonce, symmetricKey);
	} catch {
		return { ok: false, error: "decryption_failed" };
	}

	let payload: unknown;
	try {
		const pageFrame =
			typeByte === WsMessageType.RECOVERY_PAGE_REPLY ||
			typeByte === WsMessageType.RECOVERY_PAGE_REQUEST;
		payload = JSON.parse(new TextDecoder("utf-8", { fatal: pageFrame }).decode(plaintext));
	} catch {
		return { ok: false, error: "invalid_payload" };
	}

	if (!isValidPayloadForType(typeByte as WsMessageType, payload)) {
		return { ok: false, error: "invalid_payload" };
	}

	const framePayload = { type: typeByte as WsMessageType, payload } as unknown;
	return { ok: true, value: framePayload as WsFrame };
}

function validGapClock(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 256) return false;
	const [timestamp, counter, siteId] = parseHlc(value);
	const millis = Date.parse(timestamp);
	return (
		/^\d{4}-/.test(timestamp) &&
		Number.isFinite(millis) &&
		new Date(millis).toISOString() === timestamp &&
		/^[0-9a-f]{4,}$/.test(counter) &&
		/^[^\s\p{Cc}_]+$/u.test(siteId) &&
		`${timestamp}_${counter}_${siteId}` === value
	);
}

function validGap(p: Record<string, unknown>): boolean {
	return (
		validGapClock(p.first_missed_hlc) &&
		validGapClock(p.pruned_through_hlc) &&
		p.first_missed_hlc <= p.pruned_through_hlc
	);
}

function validPageSequence(sequence: unknown): boolean {
	return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0;
}

/**
 * Validates that a parsed payload object has the expected fields for its message type.
 * Returns false if required fields are clearly missing or wrong types for core fields.
 * Note: We're lenient on structure to allow flexible payloads for non-critical fields.
 */
function isValidPayloadForType(type: WsMessageType, payload: unknown): boolean {
	if (typeof payload !== "object" || payload === null) {
		return false;
	}

	const p = payload as Record<string, unknown>;

	switch (type) {
		case WsMessageType.HANDSHAKE_FINISH:
			return (
				p.capability === RECOVERY_CAPABILITY ||
				p.capability === RECOVERY_NOTICE_CAPABILITY ||
				p.capability === RECOVERY_PAGE_CAPABILITY ||
				p.capability === RECOVERY_PROOF_CAPABILITY
			);
		case WsMessageType.RECOVERY_GAP:
			return Object.keys(p).length === 2 && validGap(p);
		case WsMessageType.RECOVERY_PAGE_REQUEST:
			return (
				Object.keys(p).length === 4 &&
				p.kind === "recovery-page-request" &&
				validGap(p) &&
				validPageSequence(p.sequence)
			);
		case WsMessageType.RECOVERY_PAGE_REPLY:
			return (
				p.kind === "recovery-page-reply" &&
				validGap(p) &&
				validPageSequence(p.sequence) &&
				(p.status === "page"
					? Object.keys(p).length === 6 && Object.hasOwn(p, "page")
					: Object.keys(p).length === 5 &&
						RECOVERY_PAGE_FAILURES.some((status) => status === p.status))
			);
		case WsMessageType.RECOVERY_PROOF: {
			const validAttemptId = typeof p.attemptId === "string" && /^[0-9a-f-]{36}$/.test(p.attemptId);
			if (p.kind === "receipt") return validAttemptId;
			if (p.kind === "result") {
				if (typeof p.status !== "string" || p.status.length > 40) return false;
				if (p.status !== "verification-backoff") return p.retryAfterMs === undefined;
				return (
					typeof p.retryAfterMs === "number" &&
					Number.isInteger(p.retryAfterMs) &&
					p.retryAfterMs > 0 &&
					p.retryAfterMs <= MAX_SYNC_RECOVERY_RETRY_MS
				);
			}
			return (
				(p.kind === "verify" || (p.kind === "accept" && validAttemptId)) &&
				typeof p.peerSiteId === "string" &&
				p.peerSiteId.length > 0 &&
				p.peerSiteId.length <= 128 &&
				typeof p.first_missed_hlc === "string" &&
				p.first_missed_hlc.length <= 256 &&
				typeof p.pruned_through_hlc === "string" &&
				p.pruned_through_hlc.length <= 256 &&
				typeof p.digestVersion === "string" &&
				p.digestVersion.length <= 32 &&
				typeof p.digest === "string" &&
				p.digest.length <= 128
			);
		}
		case WsMessageType.CHANGELOG_PUSH:
			// Required: entries array
			return Array.isArray(p.entries);
		case WsMessageType.CHANGELOG_ACK:
			// Required: cursor string
			return typeof p.cursor === "string";
		case WsMessageType.RELAY_SEND:
			// Required: entries array
			return Array.isArray(p.entries);
		case WsMessageType.RELAY_DELIVER:
			// Required: entries array
			return Array.isArray(p.entries);
		case WsMessageType.RELAY_ACK:
			// Required: ids array
			return Array.isArray(p.ids);
		case WsMessageType.SNAPSHOT_BEGIN:
			// Required: snapshot_hlc string, tables array
			return typeof p.snapshot_hlc === "string" && Array.isArray(p.tables);
		case WsMessageType.SNAPSHOT_CHUNK:
			// Required: table_name string, offset number, rows array
			return (
				typeof p.table_name === "string" && typeof p.offset === "number" && Array.isArray(p.rows)
			);
		case WsMessageType.SNAPSHOT_END:
			// Required: table_count number, row_count number
			return typeof p.table_count === "number" && typeof p.row_count === "number";
		case WsMessageType.SNAPSHOT_ACK:
			// Required: snapshot_hlc string
			return typeof p.snapshot_hlc === "string";
		case WsMessageType.RESEED_REQUEST:
			return typeof p.reason === "string";
		case WsMessageType.CONSISTENCY_REQUEST:
			return (
				Array.isArray(p.tables) &&
				(p.trace_context === undefined ||
					(isW3CTraceCarrier(p.trace_context) &&
						Object.keys(p.trace_context).every(
							(key) => key === "traceparent" || key === "tracestate",
						)))
			);
		case WsMessageType.SYNC_STREAM_CANCEL:
			return (
				(p.stream === "consistency" || p.stream === "row_pull") &&
				typeof p.request_id === "string" &&
				p.request_id.length > 0
			);
		case WsMessageType.CONSISTENCY_RESPONSE:
			return (
				typeof p.table === "string" &&
				Array.isArray(p.pks) &&
				typeof p.count === "number" &&
				typeof p.all_done === "boolean"
			);
		case WsMessageType.ROW_PULL_REQUEST:
			return typeof p.request_id === "string" && Array.isArray(p.tables);
		case WsMessageType.ROW_PULL_RESPONSE:
			return (
				typeof p.request_id === "string" &&
				typeof p.table_name === "string" &&
				Array.isArray(p.rows) &&
				typeof p.last === "boolean"
			);
		case WsMessageType.ROW_PULL_ACK:
			return typeof p.request_id === "string";
		case WsMessageType.DRAIN_REQUEST:
			// Lenient: allow any object (reason is optional or may be in different format)
			return true;
		case WsMessageType.DRAIN_COMPLETE:
			// Lenient: allow any object (success may be optional)
			return true;
		case WsMessageType.ERROR:
			// Lenient: allow any object (code/message are optional or may be in different format)
			return true;
		case WsMessageType.SPOOL_TRANSFER:
			// Required: entries array
			return Array.isArray(p.entries);
		case WsMessageType.SPOOL_TRANSFER_ACK:
			// Required: entries array (each { id, token }).
			return Array.isArray(p.entries);
		case WsMessageType.VAULT_KEY_SYNC:
			// Required: keys object (entries are validated during the merge).
			return typeof p.keys === "object" && p.keys !== null && !Array.isArray(p.keys);
		default:
			return false;
	}
}

function isW3CTraceCarrier(value: unknown): value is W3CTraceCarrier {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const carrier = value as Record<string, unknown>;
	return (
		typeof carrier.traceparent === "string" &&
		(carrier.tracestate === undefined || typeof carrier.tracestate === "string")
	);
}
