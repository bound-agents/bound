/**
 * Unified-delegation context-segment codec (R-UD3).
 *
 * A delegated context ships over the inference relay as a `ContextSegment[]`
 * (see the type's doc comment in `@bound/shared`). This module is the single
 * producer/consumer pair that round-trips an assembled message list through
 * that wire format:
 *
 *   - The producer compresses a bounded, confirmed-synced leading prefix of
 *     its assembled messages into one `range` pointer and ships the rest as
 *     `inline` segments.
 *   - {@link resolveSegments} (CONSUMER) rebuilds the exact same `LLMMessage[]`
 *     on the target host by re-running the Stage-1 projection finder + Stage-5
 *     annotation the producer used for the range, and trusting `inline` bytes.
 *
 * INVARIANT (tested): `resolveSegments(segmentAssembledMessages(p), db, nowMs)`
 * deep-equals `p.producerMessages` byte-for-byte when `p.senderMetadata` is set,
 * except that tied results of one call ({@link areInterchangeableResults}) come
 * in the target's insertion order.
 * Otherwise it equals the same messages with sender metadata left out of every
 * row-backed `<user-message>` envelope, whichever release resolves it. Text that
 * quotes an envelope (folded history) ships inline as assembled.
 *
 * The consumer deliberately does NOT depend on `assembleContext` /
 * AssemblyAuthority — it knows only segments, the projection finder, and the
 * annotator. Keep it that way: the whole point of the range pointer is that a
 * confirmed-synced prefix is reproducible from the replicated DB alone.
 *
 * See docs/design/specs/2026-06-29-unified-delegation.md §3/§4.
 */

import type { Database } from "bun:sqlite";
import {
	countLiveMessageProjectionAt,
	exceedsLiveMessageProjectionLimit,
	findHostNameAndVersionById,
	listConfirmedMessageIds,
	listDeletedMessagesThrough,
	listLiveMessageProjectionPrefix,
	listLiveMessageProjectionRange,
	listUserMessageEnvelopeInputs,
} from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import {
	type ContextSegment,
	compareSemver,
	HLC_ZERO,
	type Message,
	SENDER_METADATA_MIN_VERSION,
} from "@bound/shared";
import { getConfirmedSyncWatermark } from "@bound/sync";
import { annotateMessages, omitSenderMetadata } from "./annotation/annotate";
import { getMessageSourceId, recordMessageSourceId } from "./source-locator";
import { extractToolUseIds } from "./tool-pair-sanitize/helpers";
import { isYardClientBookkeepingRow } from "./yard-client-rows";

// Part of the legacy receiver's range semantics: it takes its newest 100,000
// live rows BEFORE reversing and filtering Yard bookkeeping rows.
const HARD_LIMIT = 100_000;

/** Driver-agnostic deep equality via canonical JSON. */
function bytesEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

export interface SegmentAssembledMessagesParams {
	db: Database;
	threadId: string;
	/**
	 * The fully-assembled annotated message list the producer is about to ship
	 * (history + volatile tail, possibly with purge stubs / truncation markers /
	 * a developer tail). The leading prefix that is byte-identical to what the
	 * consumer can independently reproduce becomes the range.
	 */
	producerMessages: LLMMessage[];
	/**
	 * The AssemblyClock instant used for annotation. MUST equal the `nowMs` the
	 * producer annotated history with, and the `nowMs` the consumer will resolve
	 * with, or the range bytes diverge.
	 */
	nowMs: number;
	/**
	 * True only when every candidate host renders sender metadata
	 * ({@link candidatesRenderSenderMetadata}). When false or absent, row-backed
	 * user envelopes are shipped without it, in the range and inline alike.
	 */
	senderMetadata?: boolean;
	/**
	 * The caller's confirmed-synced gate. A row that is NOT confirmed-synced ends
	 * the range run even if its annotated bytes match — the consumer might not
	 * have that row yet (R-UD6). Returns true for rows safe to point at.
	 */
	isRangeCoverable: (messageRow: Message) => boolean;
}

/** A range has to resolve on every eligible route, including failover routes. */
export function getCandidateConfirmedWatermark(
	db: Database,
	candidates: readonly { site_id: string }[],
): string {
	const watermarks = candidates.map(({ site_id }) => getConfirmedSyncWatermark(db, site_id));
	return watermarks.length > 0
		? // biome-ignore lint/complexity/useMathMinMax: HLC watermarks are strings
			watermarks.reduce((min, watermark) => (watermark < min ? watermark : min))
		: HLC_ZERO;
}

/**
 * Whether every candidate advertises a release that honours `sender_metadata`
 * on a range. A missing, dev or unparseable version counts as too old.
 */
export function candidatesRenderSenderMetadata(
	db: Database,
	candidates: readonly { site_id: string }[],
): boolean {
	return (
		candidates.length > 0 &&
		candidates.every(({ site_id }) => {
			const version = findHostNameAndVersionById(db, site_id)?.version;
			const order = version ? compareSemver(version, SENDER_METADATA_MIN_VERSION) : null;
			return order !== null && order >= 0;
		})
	);
}

/**
 * The assembled messages as they go on the wire. Without `senderMetadata`, every
 * user message with a source row loses its sender attributes, not only those in
 * the range: otherwise a row's bytes would change when it moves from the inline
 * tail into the range. Folded history has no single source row and never enters
 * a range, so its quoted envelopes stay as assembled.
 */
function wireMessages({
	db,
	producerMessages,
	nowMs,
	senderMetadata,
}: Omit<SegmentAssembledMessagesParams, "isRangeCoverable">): LLMMessage[] {
	if (senderMetadata) return producerMessages;
	const ids = producerMessages.flatMap((message) => {
		const id = message.role === "user" ? getMessageSourceId(message) : undefined;
		return id === undefined ? [] : [id];
	});
	const rows = new Map(listUserMessageEnvelopeInputs(db, ids).map((row) => [row.id, row]));
	if (rows.size === 0) return producerMessages;
	return producerMessages.map((message) => {
		const id = getMessageSourceId(message);
		const row = id === undefined ? undefined : rows.get(id);
		if (!row) return message;
		const bare = omitSenderMetadata(message, row, nowMs);
		if (bare !== message) recordMessageSourceId(bare, id);
		return bare;
	});
}

/** Annotate range rows the way both ends of an (un)flagged range must. */
function annotateRange(rows: Message[], nowMs: number, senderMetadata: boolean): LLMMessage[] {
	return annotateMessages({
		messages: senderMetadata ? rows : rows.map((row) => ({ ...row, metadata: null })),
		nowMs,
	});
}

/**
 * Production gate: look up HLCs only for the bounded range candidates. A row is
 * coverable only if its current version is confirmed, and only if it precedes
 * every deletion that is not: the target still counts such a row as live, so a
 * range across it would resolve to that row's text and drop another.
 */
export function segmentConfirmedMessages(
	params: Omit<SegmentAssembledMessagesParams, "isRangeCoverable">,
	minConfirmedWatermark: string,
): ContextSegment[] {
	if (minConfirmedWatermark === HLC_ZERO) return inlineMessages(wireMessages(params));
	return segmentMessages(params, (rows) => {
		const { db, threadId } = params;
		const confirmed = listConfirmedMessageIds(
			db,
			rows.map((row) => row.id),
			minConfirmedWatermark,
		);
		const firstUnconfirmed = rows.findIndex((row) => !confirmed.has(row.id));
		const last = rows.at(firstUnconfirmed === -1 ? -1 : firstUnconfirmed - 1);
		if (firstUnconfirmed === 0 || !last) return () => false;

		const deleted = listDeletedMessagesThrough(db, threadId, last.created_at);
		const confirmedDeletes = listConfirmedMessageIds(
			db,
			deleted.map((row) => row.id),
			minConfirmedWatermark,
			{ prunedIsConfirmed: true },
		);
		// Rows sharing a timestamp can be ordered differently on the target.
		const end = deleted.find((row) => !confirmedDeletes.has(row.id))?.created_at;
		return (row) => confirmed.has(row.id) && (end === undefined || row.created_at < end);
	});
}

function inlineMessages(messages: LLMMessage[]): ContextSegment[] {
	return messages.map((message) => ({ kind: "inline", message }));
}

/** Segment with an explicit coverability predicate (used by codec tests). */
export function segmentAssembledMessages(params: SegmentAssembledMessagesParams): ContextSegment[] {
	return segmentMessages(params, () => params.isRangeCoverable);
}

/**
 * Whether `rows[start, end)`, which share a timestamp, mean the same in any
 * order: each is the only result, by ID, of a different call in the nearest
 * preceding `tool_call` row, with nothing but that row's other results between.
 * Annotation then pairs every result by its own ID wherever it lands.
 */
function areInterchangeableResults(rows: Message[], start: number, end: number): boolean {
	let callIndex = start - 1;
	while (callIndex >= 0 && rows[callIndex].role === "tool_result") callIndex--;
	if (rows[callIndex]?.role !== "tool_call") return false;
	const unanswered = new Set(extractToolUseIds(rows[callIndex].content));
	for (const { role, tool_name } of rows.slice(callIndex + 1, end)) {
		if (role !== "tool_result" || !tool_name || !unanswered.delete(tool_name)) return false;
	}
	return true;
}

function segmentMessages(
	params: Omit<SegmentAssembledMessagesParams, "isRangeCoverable">,
	makeGate: (rows: Message[]) => (row: Message) => boolean,
): ContextSegment[] {
	const { db, threadId, nowMs, senderMetadata = false } = params;
	const producerMessages = wireMessages(params);
	// An annotation-injected developer notice cannot open a range; it requires
	// a preceding assistant row. Synthetic heads (no-history, folds, etc.)
	// consequently need no DB work. Count only row-shaped messages in the bound.
	if (producerMessages[0]?.host_origin === undefined) return inlineMessages(producerMessages);
	const sourceIds: Array<string | undefined> = [];
	let byteLimit = 0;
	for (const message of producerMessages) {
		if (message.host_origin === undefined) {
			if (
				message.role === "developer" &&
				typeof message.content === "string" &&
				message.content.startsWith("Model switched from ")
			)
				continue;
			break;
		}
		sourceIds.push(getMessageSourceId(message));
		byteLimit += Buffer.byteLength(
			typeof message.content === "string" ? message.content : JSON.stringify(message.content),
		);
	}

	// Keep the receiver's live/Yard filters and (created_at, rowid) order.
	// Size candidates without materializing their content. A mismatching tool
	// result can still require an overflow read to check its Yard marker.
	const rows = listLiveMessageProjectionPrefix(db, threadId, sourceIds, byteLimit);
	if (rows.length === 0) return inlineMessages(producerMessages);

	// Check only the leading reproducible bytes. Stop at a skipped role rather
	// than accidentally applying the watermark check to the wrong backing row.
	const annotated = annotateRange(rows, nowMs, senderMetadata);
	let matchedRows = 0;
	let matchedMessages = 0;
	let completeMessages = 0;
	for (const message of annotated) {
		if (!bytesEqual(message, producerMessages[matchedMessages])) break;
		matchedMessages++;
		if (message.role === "developer" && message.host_origin === undefined) continue;
		if (!rows[matchedRows] || message.role !== rows[matchedRows].role) break;
		matchedRows++;
		completeMessages = matchedMessages;
	}
	if (matchedRows === 0 || exceedsLiveMessageProjectionLimit(db, threadId, HARD_LIMIT)) {
		return inlineMessages(producerMessages);
	}

	const isRangeCoverable = makeGate(rows.slice(0, matchedRows));
	let coverable = 0;
	while (coverable < matchedRows && isRangeCoverable(rows[coverable])) coverable++;

	// Hosts order rows sharing a timestamp by local insertion, so on the target a
	// tied result can precede its call and be lost at the model bridge. End the
	// single range before the first tied group whose order matters; inline keeps
	// the producer's order without changing the receiver or the wire.
	let count = 0;
	let groupStart = 0;
	while (count < coverable) {
		let end = count + 1;
		while (end < coverable && rows[end].created_at === rows[count].created_at) end++;
		if (end - count > 1 && !areInterchangeableResults(rows, count, end)) break;
		groupStart = count;
		count = end;
	}
	if (count === 0) return inlineMessages(producerMessages);

	// The last group may continue past the coverable rows. Ask the database: the
	// next row may be compacted, and so absent from the candidates.
	const covered = count - groupStart;
	const anchor = rows[groupStart].created_at;
	if (countLiveMessageProjectionAt(db, threadId, anchor, covered + 1) > covered) count = groupStart;
	if (count === 0) return inlineMessages(producerMessages);

	// The receiver only annotates the exact range. In particular, a model-switch
	// notice belongs to its following row, and tool-result ID resolution can
	// depend on tool calls outside a shortened range. Compare again after a cut.
	const prefix =
		count === rows.length ? annotated : annotateRange(rows.slice(0, count), nowMs, senderMetadata);
	const runLen = prefix.length;
	if (
		runLen > completeMessages ||
		!prefix.every((message, i) => bytesEqual(message, producerMessages[i]))
	) {
		return inlineMessages(producerMessages);
	}
	return [
		{
			kind: "range",
			thread_id: threadId,
			anchor_created_at: rows[count - 1].created_at,
			count,
			...(senderMetadata && { sender_metadata: true }),
		},
		...inlineMessages(producerMessages.slice(runLen)),
	];
}

/**
 * CONSUMER. Rebuilds the `LLMMessage[]` the producer assembled, segment by
 * segment, using only the replicated DB + the same annotator. Throws if a range
 * points past the rows actually present (R-UD10: cannot happen by construction;
 * a missing row is a hard error, not a silent short context). A range without
 * `sender_metadata` renders none, even when the replicated rows carry it.
 */
export function resolveSegments(
	segments: ContextSegment[],
	db: Database,
	nowMs: number,
): LLMMessage[] {
	const out: LLMMessage[] = [];
	for (const segment of segments) {
		if (segment.kind === "inline") {
			out.push(segment.message as LLMMessage);
			continue;
		}
		const window = resolveRangeRows(segment, db);
		for (const m of annotateRange(window, nowMs, segment.sender_metadata === true)) {
			out.push(m);
		}
	}
	return out;
}

/**
 * The stored rows a range segment names, exactly as {@link resolveSegments} reads
 * them. Throws when fewer rows are present than the range expects.
 */
export function resolveRangeRows(
	segment: Extract<ContextSegment, { kind: "range" }>,
	db: Database,
): Message[] {
	// range: the first `count` live, non-Yard rows up to the anchor, counted from
	// the start of the newest-HARD_LIMIT window. Reads stop at the last row.
	const window = listLiveMessageProjectionRange(
		db,
		segment.thread_id,
		{ anchorCreatedAt: segment.anchor_created_at, count: segment.count },
		HARD_LIMIT,
		isYardClientBookkeepingRow,
	);
	// A short read holds every matching row, so its length is the legacy count.
	if (window.length < segment.count) {
		throw new Error(
			`resolveSegments: range for thread ${segment.thread_id} expects ${segment.count} rows up to ${segment.anchor_created_at} but only ${window.length} are present (the confirmed-synced history prefix has not reached this host yet)`,
		);
	}
	return window;
}
