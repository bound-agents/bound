import type { Database } from "bun:sqlite";
import {
	type ExternalWakeGate,
	type ExternalWakeSend,
	emitDurableWorkWritten,
	findMemoryValueById,
	findMessageById,
	findThreadById,
	type NewDurableWork,
	queueExternalWake,
	readRedactionMark,
} from "@bound/core";
import {
	EXTERNAL_WAKE_MAX_PAYLOAD_BYTES,
	type ExternalNotifyWakeupPayload,
	externalNotifyWakeupPayloadSchema,
	type RepeatedHashEntry,
} from "@bound/shared";
import { getConfirmedSyncWatermark } from "@bound/sync";
import { type ContextAssemblyResult, hashStoredRow } from "./context-assembly";
import { candidatesRenderSenderMetadata, segmentConfirmedMessages } from "./delegation-segments";
import { hashRepeatedText } from "./external-wake-checks";

/**
 * Why no wake was built. `no_parts`: assembled without `withParts`.
 * `repeated_unknown`: the context repeats text with no key to erase it by (D7).
 * `repeated_changed` / `history_changed`: a repeated source or history row was
 * changed, redacted or deleted after assembly; assemble again. `invalid`: the
 * result does not pass the wake schema (e.g. project text without its origin).
 */
type ExternalWakeBuildRefusal =
	"no_parts" | "repeated_unknown" | "repeated_changed" | "history_changed" | "invalid";

export interface ExternalWakeBuildInput {
	assembled: Pick<ContextAssemblyResult, "parts" | "promptSources" | "tailSources">;
	threadId: string;
	model: string;
	routeId: string;
	routeHostSiteId: string;
	thinkingLevel: ExternalNotifyWakeupPayload["thinking_level"];
	triggers: ExternalNotifyWakeupPayload["triggers"];
	/** The triggers the turn started with, before any erasure (D7). */
	triggerCount: number;
	ownerUserId: string;
	agent: ExternalNotifyWakeupPayload["agent"];
	tools: ExternalNotifyWakeupPayload["tools"];
	fileReadScope: ExternalNotifyWakeupPayload["file_read_scope"];
	/** The AssemblyClock instant history was annotated with. */
	nowMs: number;
	/** Defaults to `getConfirmedSyncWatermark(db, routeHostSiteId)`. */
	confirmedWatermark?: string;
	/** #1085 R-ET176: the task of a task run's wake. */
	taskId?: string;
	/**
	 * #1085 piece 14d (R-ET38): set when the turn continues a failed turn. Prepended to the
	 * varying tail, so the prompt says the work stopped partway and is to be continued.
	 */
	continuationCue?: string;
	/** R-ET108: the run uses no thread history. */
	noHistory?: boolean;
}

export type ExternalWakeBuildResult =
	{ ok: true; wake: ExternalNotifyWakeupPayload } | { ok: false; reason: ExternalWakeBuildRefusal };

/**
 * Piece 13 step 8: an external wake from an assembled turn (R-ET75 to R-ET79,
 * R-ET106, R-ET113). Reads only, in one transaction so every row is read and
 * hashed from one snapshot; queues and sends nothing. A caller that queues the
 * result must call this and `queueExternalWake` in one transaction, so no
 * change can land between build and queue.
 */
export function buildExternalWake(
	db: Database,
	input: ExternalWakeBuildInput,
): ExternalWakeBuildResult {
	const parts = input.assembled.parts;
	if (!parts) return { ok: false, reason: "no_parts" };
	if (!parts.repeated.known) return { ok: false, reason: "repeated_unknown" };
	const repeatedKeys = parts.repeated.keys;
	return db.transaction((): ExternalWakeBuildResult => {
		// Every history row must still hold the text the context was built from.
		for (const source of parts.historySources) {
			const row = findMessageById(db, source.id);
			if (!row || row.deleted === 1 || hashStoredRow(row) !== source.contentHash)
				return { ok: false, reason: "history_changed" };
		}
		const sources = [input.assembled.promptSources, input.assembled.tailSources];
		const memoryVersions = new Map(
			sources.flatMap((s) => s.memories.map((m) => [m.id, m.modifiedAt] as const)),
		);
		const hashes: Record<string, RepeatedHashEntry> = {};
		// Keys whose shown text repeats nothing erasable: a quoted empty summary of an
		// untitled thread renders only the placeholder title.
		const empty = new Set<string>();
		for (const key of repeatedKeys) {
			const id = key.slice(key.indexOf(":") + 1);
			if (key.startsWith("memory:")) {
				const m = findMemoryValueById(db, id);
				if (!m || m.deleted === 1 || m.modified_at !== memoryVersions.get(id))
					return { ok: false, reason: "repeated_changed" };
				hashes[key] = { value: hashRepeatedText(m.value) };
				continue;
			}
			const t = findThreadById(db, id);
			if (!t || t.deleted === 1) return { ok: false, reason: "repeated_changed" };
			const entry: RepeatedHashEntry = {};
			if (id === input.threadId && parts.summaryIndex !== undefined && parts.ownSummary) {
				// The thread's own summary, carried in the marker message exactly as rendered.
				if (t.summary !== parts.ownSummary) return { ok: false, reason: "repeated_changed" };
				entry.summary = hashRepeatedText(t.summary);
			}
			let quotedEmpty = false;
			for (const q of sources.flatMap((s) => s.summaries)) {
				if (q.threadId !== id) continue;
				if (
					t.summary === null ||
					t.summary_through !== q.through ||
					readRedactionMark(db, id, q.through) !== q.redactions ||
					// A quoted summary is rendered with the title it had when quoted.
					t.title !== q.title
				)
					return { ok: false, reason: "repeated_changed" };
				// An empty summary renders no text: only the title repeats.
				if (t.summary) entry.summary = hashRepeatedText(t.summary);
				else quotedEmpty = true;
				if (t.title) entry.title = hashRepeatedText(t.title);
			}
			for (const shown of sources.flatMap((s) => s.titles ?? [])) {
				if (shown.threadId !== id) continue;
				if (t.title !== shown.title) return { ok: false, reason: "repeated_changed" };
				entry.title = hashRepeatedText(shown.title);
			}
			if (entry.summary === undefined && entry.title === undefined) {
				if (!quotedEmpty) return { ok: false, reason: "repeated_changed" };
				empty.add(key);
				continue;
			}
			hashes[key] = entry;
		}
		const keys = repeatedKeys.filter((k) => !empty.has(k));
		const route = [{ site_id: input.routeHostSiteId }];
		const history = segmentConfirmedMessages(
			{
				db,
				threadId: input.threadId,
				producerMessages: parts.history,
				nowMs: input.nowMs,
				senderMetadata: candidatesRenderSenderMetadata(db, route),
			},
			input.confirmedWatermark ?? getConfirmedSyncWatermark(db, input.routeHostSiteId),
		);
		const parsed = externalNotifyWakeupPayloadSchema.safeParse({
			thread_id: input.threadId,
			model: input.model,
			route_id: input.routeId,
			thinking_level: input.thinkingLevel,
			triggers: input.triggers,
			trigger_count: input.triggerCount,
			repeated: { known: true, keys, hashes },
			owner_user_id: input.ownerUserId,
			agent: input.agent,
			tools: input.tools,
			file_read_scope: input.fileReadScope,
			...(input.taskId && { task_id: input.taskId }),
			no_history: Boolean(input.noHistory),
			context: {
				identity: parts.identity,
				stable: parts.stable,
				project: parts.project ?? null,
				history: JSON.parse(JSON.stringify(history)),
				history_sources: parts.historySources.map((s) => ({
					id: s.id,
					content_hash: s.contentHash,
					use: s.use,
				})),
				varying: withContinuationCue(parts.varying, input.continuationCue),
			},
		});
		return parsed.success ? { ok: true, wake: parsed.data } : { ok: false, reason: "invalid" };
	})();
}

/** The varying tail with the R-ET38 cue at its head; unchanged without a cue. */
type VaryingTail = NonNullable<ContextAssemblyResult["parts"]>["varying"];
function withContinuationCue(varying: VaryingTail, cue: string | undefined): VaryingTail {
	if (!cue) return varying;
	if (typeof varying === "string") return varying ? `${cue}\n\n${varying}` : cue;
	return [{ type: "text", text: cue }, ...varying];
}

/**
 * `not_queued`: the path is below the version gate or the work fence exists.
 * `too_large`: the serialized wake is over the payload limit in UTF-8 bytes;
 * it is refused whole, never cut (R-ET37).
 */
type ExternalWakeQueueRefusal = ExternalWakeBuildRefusal | "not_queued" | "too_large";

export type ExternalWakeQueueResult =
	| {
			ok: true;
			wake: ExternalNotifyWakeupPayload;
			/** What to pass to `emitDurableWorkWritten` after an enclosing transaction commits. */
			written: { id: string; target_site_id: string };
	  }
	| { ok: false; reason: ExternalWakeQueueRefusal };

/**
 * Builds and queues an external wake as one operation: one BEGIN IMMEDIATE
 * transaction (a savepoint when the caller is already in one), so no write
 * lands between the builder's reads and the queue. The version gate is applied
 * by `queueExternalWake` inside it, before any write.
 *
 * `durable_work:written` is announced only when this call's own transaction
 * committed: a caller that is already inside a transaction gets no
 * announcement, since its outer rollback could still erase the row; it must
 * call `emitDurableWorkWritten([result.written])` after its own commit. No
 * production caller yet (step 9).
 */
export function buildAndQueueExternalWake(
	db: Database,
	input: ExternalWakeBuildInput,
	row: Omit<NewDurableWork, "payload" | "target_site_id">,
	send: ExternalWakeSend,
	gate: ExternalWakeGate,
	options: { maxPayloadBytes?: number } = {},
): ExternalWakeQueueResult {
	const maxPayloadBytes = options.maxPayloadBytes ?? EXTERNAL_WAKE_MAX_PAYLOAD_BYTES;
	const outer = db.inTransaction;
	const result = db
		.transaction((): ExternalWakeQueueResult => {
			const built = buildExternalWake(db, input);
			if (!built.ok) return built;
			const payload = JSON.stringify(built.wake);
			// Bytes, not characters: both hops carry this text byte-for-byte.
			if (Buffer.byteLength(payload, "utf8") > maxPayloadBytes)
				return { ok: false, reason: "too_large" };
			const queued = queueExternalWake(
				db,
				{ ...row, target_site_id: input.routeHostSiteId, payload },
				send,
				gate,
			);
			if (!queued) return { ok: false, reason: "not_queued" };
			return {
				ok: true,
				wake: built.wake,
				written: { id: row.id, target_site_id: input.routeHostSiteId },
			};
		})
		.immediate();
	if (result.ok && !outer) emitDurableWorkWritten([result.written]);
	return result;
}
