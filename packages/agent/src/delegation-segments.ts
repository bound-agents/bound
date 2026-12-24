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
 * deep-equals `p.producerMessages` byte-for-byte.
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
	exceedsLiveMessageProjectionLimit,
	getLatestChangeLogHlcForRows,
	listLiveMessageProjectionByThreadNewestFirst,
	listLiveMessageProjectionPrefix,
} from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { type ContextSegment, HLC_ZERO, type Message } from "@bound/shared";
import { getConfirmedSyncWatermark } from "@bound/sync";
import { annotateMessages } from "./annotation/annotate";
import { getMessageSourceId } from "./source-locator";
import { isYardClientBookkeepingRow } from "./yard-client-rows";

// Part of the legacy receiver's range semantics: it takes its newest 100,000
// live rows BEFORE reversing and filtering Yard bookkeeping rows.
const HARD_LIMIT = 100_000;

/** Driver-agnostic deep equality via canonical JSON. */
function bytesEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** Legacy wire range window. Keep the read order and filters for old pointers. */
function loadRowsAsc(db: Database, threadId: string): Message[] {
	const newestFirst = listLiveMessageProjectionByThreadNewestFirst(db, threadId, HARD_LIMIT);
	// `.reverse()` mutates, but `newestFirst` is a fresh array from the finder.
	return newestFirst.reverse().filter((row) => !isYardClientBookkeepingRow(row));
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

/** Production gate: look up HLCs only for the bounded range candidates. */
export function segmentConfirmedMessages(
	params: Omit<SegmentAssembledMessagesParams, "isRangeCoverable">,
	minConfirmedWatermark: string,
): ContextSegment[] {
	if (minConfirmedWatermark === HLC_ZERO) return inlineMessages(params.producerMessages);
	return segmentMessages(params, (rows) => {
		const hlcs = getLatestChangeLogHlcForRows(
			params.db,
			rows.map((row) => row.id),
		);
		return (row) => {
			const hlc = hlcs.get(row.id);
			return hlc !== undefined && hlc <= minConfirmedWatermark;
		};
	});
}

function inlineMessages(messages: LLMMessage[]): ContextSegment[] {
	return messages.map((message) => ({ kind: "inline", message }));
}

/** Segment with an explicit coverability predicate (used by codec tests). */
export function segmentAssembledMessages(params: SegmentAssembledMessagesParams): ContextSegment[] {
	return segmentMessages(params, () => params.isRangeCoverable);
}

function segmentMessages(
	{
		db,
		threadId,
		producerMessages,
		nowMs,
	}: Omit<SegmentAssembledMessagesParams, "isRangeCoverable">,
	makeGate: (rows: Message[]) => (row: Message) => boolean,
): ContextSegment[] {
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
	const annotated = annotateMessages({ messages: rows, nowMs });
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
	let count = 0;
	while (count < matchedRows && isRangeCoverable(rows[count])) count++;
	if (count === 0) return inlineMessages(producerMessages);

	// The receiver only annotates the exact range. In particular, a model-switch
	// notice belongs to its following row, and tool-result ID resolution can
	// depend on tool calls outside a shortened range. Compare again after a cut.
	const prefix =
		count === rows.length ? annotated : annotateMessages({ messages: rows.slice(0, count), nowMs });
	const runLen = prefix.length;
	if (
		runLen > completeMessages ||
		!prefix.every((message, i) => bytesEqual(message, producerMessages[i]))
	) {
		return inlineMessages(producerMessages);
	}
	return [
		{ kind: "range", thread_id: threadId, anchor_created_at: rows[count - 1].created_at, count },
		...inlineMessages(producerMessages.slice(runLen)),
	];
}

/**
 * CONSUMER. Rebuilds the `LLMMessage[]` the producer assembled, segment by
 * segment, using only the replicated DB + the same annotator. Throws if a range
 * points past the rows actually present (R-UD10: cannot happen by construction;
 * a missing row is a hard error, not a silent short context).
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

		// range: load live rows ASC, clamp to the anchor, take the leading count.
		const rowsAsc = loadRowsAsc(db, segment.thread_id);
		const upToAnchor = rowsAsc.filter((r) => r.created_at <= segment.anchor_created_at);
		if (upToAnchor.length < segment.count) {
			throw new Error(
				`resolveSegments: range for thread ${segment.thread_id} expects ${segment.count} rows up to ${segment.anchor_created_at} but only ${upToAnchor.length} are present (the confirmed-synced history prefix has not reached this host yet)`,
			);
		}
		const window = upToAnchor.slice(0, segment.count);
		for (const m of annotateMessages({ messages: window, nowMs })) {
			out.push(m);
		}
	}
	return out;
}
