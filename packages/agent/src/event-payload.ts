import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	acknowledgeDurableWork,
	claimDurableWorkByIds,
	findActiveConnectorServerNameByThreadId,
	findFileIdContentDeletedByPath,
	findThreadOwnerId,
	insertMessageRow,
	insertRow,
	listPendingIntakeDurableWorkForRef,
	updateRow,
} from "@bound/core";
import type { ContentBlock } from "@bound/llm";
import type { Task } from "@bound/shared";
import {
	type ConnectorSender,
	connectorBatchSenders,
	countTokens,
	escapeXmlAttr,
} from "@bound/shared";
import {
	buildTaskWakeupContent,
	buildTaskWakeupMetadata,
	type TaskWakeupAttributes,
} from "./task-wakeup";
import { persistBinaryResource } from "./tool-result-images";

interface DurableWakeupClaim {
	/** The durable_work row id that was claimed for this wakeup. */
	id: string;
	/**
	 * The fresh claim token minted for this row. The caller MUST pass
	 * `(id, token)` to `acknowledgeDurableWork` after the wakeup messages are
	 * durably persisted, so the row transitions `processing -> consumed` under
	 * its own generation. On a persistence failure the caller does NOT ack; the
	 * row stays `processing` and boot recovery resets it to `pending`.
	 */
	token: string;
}

export interface EventWakeupContent {
	/**
	 * The payload body of the `<task-wakeup>` developer message for an event-task
	 * wakeup. When intake entries are folded in, this
	 * carries the actual webhook/connector/feed envelope(s); otherwise it falls
	 * back to the task's static payload (or a generic default).
	 */
	content: string;
	/**
	 * #506: image attachments carried by folded connector events, as
	 * `file_ref` image ContentBlocks (bytes live in the `files` table). The
	 * caller persists them alongside the text so Stage 5b substitution can
	 * hydrate them for vision-capable models. `content` never carries their
	 * base64 — each image is referenced there by `file_id` only. Empty when no
	 * folded event carried an image.
	 */
	images: ContentBlock[];
	/**
	 * durable_work rows claimed (pending -> processing) for this wakeup, each
	 * with its own fence token. The caller acknowledges these (-> consumed)
	 * once the wakeup messages have been durably persisted, so a mid-write
	 * failure leaves the rows unconsumed: a redundant event on a later run is
	 * strictly better than silently losing the payload. Empty when the spool
	 * held no pending intake rows for the thread.
	 */
	durableClaims: DurableWakeupClaim[];
	/**
	 * #1110: who sent each folded `connector_intake` event, in fold order.
	 * Stamped on the wakeup row as `metadata.connector_senders`. Empty when no
	 * connector event was folded.
	 */
	connectorSenders: ConnectorSender[];
}

interface IntakeEntry {
	received_at: string;
	kind: string;
	source_site_id: string;
	payload: string;
	durableId: string;
}

const DEFAULT_FALLBACK = "Execute scheduled task.";

export interface EventWakeupOptions {
	/**
	 * Token budget for the folded `<connector-events>` block: the room left in
	 * the turn after the rest of the assembled context (see `foldEventWakeup`).
	 * Rows past the budget stay `pending` and re-arm the task for the next
	 * firing.
	 */
	budgetTokens: number;
}

/** VFS path holding the full body of an event truncated to fit a wakeup. */
function wakeupPayloadPath(name: string): string {
	return `/home/user/.wakeup-payloads/${name}.txt`;
}

/**
 * Persist an oversized event's raw payload to the synced `files` table so the
 * truncated wakeup can point at it, and return its path. A re-fold of the same
 * row (boot recovery reset it to pending) reuses the stored copy, claiming it
 * when it has no owner. A row another user owns is left alone (#865) and the
 * payload goes to a fresh path instead.
 */
function persistWakeupPayload(
	db: Database,
	siteId: string,
	durableId: string,
	payload: string,
	createdBy: string | null,
): string {
	let path = wakeupPayloadPath(durableId);
	const existing = findFileIdContentDeletedByPath(db, path);
	const now = new Date().toISOString();
	if (existing && existing.created_by !== null && existing.created_by !== createdBy) {
		path = wakeupPayloadPath(`${durableId}-${randomUUID()}`);
	} else if (existing) {
		if (
			existing.deleted === 0 &&
			existing.content === payload &&
			existing.created_by === createdBy
		) {
			return path;
		}
		updateRow(
			db,
			"files",
			existing.id,
			{
				content: payload,
				size_bytes: payload.length,
				deleted: 0,
				modified_at: now,
				created_by: createdBy,
			},
			siteId,
		);
		return path;
	}
	insertRow(
		db,
		"files",
		{
			id: randomUUID(),
			path,
			content: payload,
			is_binary: 0,
			size_bytes: payload.length,
			created_at: now,
			modified_at: now,
			deleted: 0,
			created_by: createdBy,
			host_origin: siteId,
		},
		siteId,
	);
	return path;
}

function eventAttrs(entry: IntakeEntry, index: number): string {
	return [
		`index="${index}"`,
		`received="${escapeXmlAttr(entry.received_at)}"`,
		`kind="${escapeXmlAttr(entry.kind)}"`,
		`source-site="${escapeXmlAttr(entry.source_site_id)}"`,
	].join(" ");
}

/**
 * Side-effect-free token count of an event node, used to pick rows before
 * claiming them. Connector bodies are sized by their raw payload, which only
 * shrinks once inline base64 images are lifted out.
 */
function eventNodeTokens(entry: IntakeEntry, index: number): number {
	const body =
		entry.kind === "advisory_event"
			? renderAdvisoryEventBody(entry.payload)
			: entry.kind === "connector_intake"
				? entry.payload
				: inlineWebhookEnvelopeBody(entry.payload);
	return countTokens(`<event ${eventAttrs(entry, index)}>\n${body}\n</event>\n`);
}

/** The longest prefix of `body` whose exact token count fits `maxTokens`. */
function previewWithinTokens(body: string, maxTokens: number): string {
	if (maxTokens <= 0) return "";
	if (countTokens(body) <= maxTokens) return body;
	let lo = 0;
	let hi = body.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (countTokens(body.slice(0, mid)) <= maxTokens) lo = mid;
		else hi = mid - 1;
	}
	return body.slice(0, lo);
}

/**
 * #177: webhook envelopes are stored as a JSON string whose `body` field holds
 * the raw request body verbatim (see `webhook-handler.ts`). For JSON webhooks
 * (GitHub, Stripe, …) that body is itself JSON, so it lands double-escaped
 * inside the envelope — every quote in the event becomes `\"` on the wire,
 * inflating the wakeup with escape noise the model has to mentally un-escape.
 *
 * Parse the envelope and, when its `body` is a JSON string, inline the parsed
 * value so the wakeup carries structured JSON rather than an escaped blob.
 * Provider-agnostic: keyed only on the envelope's own `body` field, with no
 * webhook-source-specific knowledge. Anything that doesn't fit the shape —
 * a payload that isn't JSON, an envelope without a string `body`, or a body
 * that isn't itself JSON (form-encoded, plain text) — is returned verbatim, so
 * this can only ever reduce bloat, never lose or corrupt a payload.
 */
function inlineWebhookEnvelopeBody(rawPayload: string): string {
	let envelope: unknown;
	try {
		envelope = JSON.parse(rawPayload);
	} catch {
		return rawPayload; // not JSON — leave verbatim
	}
	if (
		envelope === null ||
		typeof envelope !== "object" ||
		Array.isArray(envelope) ||
		typeof (envelope as Record<string, unknown>).body !== "string"
	) {
		return rawPayload; // not the envelope shape we fold
	}
	const env = envelope as Record<string, unknown>;
	let parsedBody: unknown;
	try {
		parsedBody = JSON.parse(env.body as string);
	} catch {
		return rawPayload; // body isn't JSON — nothing to un-nest
	}
	// A body that parses to a bare scalar ("ok", 42, true) gains nothing from
	// inlining and would lose its string-ness; only fold structured values.
	if (parsedBody === null || typeof parsedBody !== "object") {
		return rawPayload;
	}
	return JSON.stringify({ ...env, body: parsedBody });
}

/**
 * #343: render an `advisory_event` intake payload as a readable advisory node:
 * id/type/status/transition/resolved-by as escaped attributes, the title and the
 * operator's resolution note as body lines. A payload that is not the expected
 * JSON object is returned verbatim.
 */
function renderAdvisoryEventBody(rawPayload: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawPayload);
	} catch {
		return rawPayload;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return rawPayload;
	const ev = parsed as Record<string, unknown>;
	const str = (value: unknown): string => (typeof value === "string" ? value : "");
	const attrs = [
		`id="${escapeXmlAttr(str(ev.id))}"`,
		`type="${escapeXmlAttr(str(ev.type))}"`,
		`status="${escapeXmlAttr(str(ev.status))}"`,
		`transition="${escapeXmlAttr(str(ev.transition))}"`,
		`resolved-by="${escapeXmlAttr(str(ev.resolved_by))}"`,
	].join(" ");
	const lines = [`Title: ${str(ev.title)}`];
	const note = str(ev.resolution_note);
	if (note) lines.push(`Note: ${note}`);
	return `<advisory ${attrs}>\n${lines.join("\n")}\n</advisory>`;
}

/**
 * #506: lift image attachments out of a `connector_intake` payload into
 * `file_ref` image ContentBlocks (appended to `images`), replacing each image
 * block in the JSON text with a light `{ type: "image", file_id, media_type,
 * attachment_index }` reference. The registry already persists connector
 * images to `files` before intake; a legacy row that still carries inline
 * base64 is persisted here so no base64 survives into `messages.content`.
 * A payload that is not JSON, or carries no images, is returned verbatim.
 */
function extractConnectorImages(
	db: Database,
	siteId: string,
	rawPayload: string,
	images: ContentBlock[],
	createdBy: string | null,
): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawPayload);
	} catch {
		return rawPayload;
	}
	let changed = false;
	const walk = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(walk);
		if (value === null || typeof value !== "object") return value;
		const obj = value as Record<string, unknown>;
		const source = obj.source as
			{ type?: unknown; file_id?: unknown; data?: unknown; media_type?: unknown } | undefined;
		if (obj.type === "image" && source && typeof source === "object") {
			let fileId: string | null = null;
			if (source.type === "file_ref" && typeof source.file_id === "string") {
				fileId = source.file_id;
			} else if (source.type === "base64" && typeof source.data === "string" && source.data) {
				fileId = persistBinaryResource(db, siteId, source.data, createdBy);
			}
			if (fileId) {
				changed = true;
				const mediaType =
					typeof source.media_type === "string"
						? (source.media_type as "image/jpeg" | "image/png" | "image/gif" | "image/webp")
						: undefined;
				const filename = typeof obj.filename === "string" ? obj.filename : undefined;
				images.push({
					type: "image",
					source: { type: "file_ref", file_id: fileId, media_type: mediaType },
					...(filename ? { description: filename } : {}),
				} as ContentBlock);
				return {
					type: "image",
					file_id: fileId,
					media_type: mediaType,
					...(filename ? { filename } : {}),
					attachment_index: images.length,
				};
			}
		}
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(obj)) out[key] = walk(child);
		return out;
	};
	const rewritten = walk(parsed);
	return changed ? JSON.stringify(rewritten) : rawPayload;
}

/**
 * Builds wakeup content for an event task, folding in the pending passive-intake
 * durable_work rows for the task's thread. Producers (the webhook handler and
 * the connector/RSS pollers) write intake rows keyed by `ref_id = thread_id`
 * and emit a `connector:event`.
 *
 * Non-event task types (cron, deferred, heartbeat) do not consume intake: they
 * have their own wakeup paths and must not be hijacked by stray intake rows that
 * happen to share a thread_id.
 *
 * The read is scoped to the passive intake kinds (webhook_intake,
 * connector_intake, rss_intake, check_intake, advisory_event) owned by this consumer. Rows of other
 * intake-shaped kinds sharing a `ref_id` have non-interchangeable payload
 * schemas and must not be folded in as event envelopes.
 *
 * The claim is taken here (pending -> processing, one fresh token per row) so
 * that folding and ownership are a single decision. The caller acknowledges
 * (-> consumed) only after the wakeup messages persist; a mid-write failure
 * leaves the rows `processing` for boot recovery to reset.
 */
export function buildEventWakeupContent(
	db: Database,
	task: Task,
	targetSiteId: string,
	options: EventWakeupOptions,
): EventWakeupContent {
	const fallback = task.payload ?? DEFAULT_FALLBACK;
	const budget = Math.max(0, Math.floor(options.budgetTokens));

	if (task.type !== "event" || !task.thread_id) {
		return { content: fallback, durableClaims: [], images: [], connectorSenders: [] };
	}
	const threadId = task.thread_id;

	const durableRows = listPendingIntakeDurableWorkForRef(db, threadId);

	const merged: IntakeEntry[] = [];
	for (const row of durableRows) {
		merged.push({
			// received_at is nullable on durable_work; fall back to created_at so
			// ordering stays total, matching the repository reader's COALESCE.
			received_at: row.received_at ?? row.created_at,
			kind: row.kind,
			source_site_id: row.source_site ?? "",
			payload: row.payload,
			durableId: row.id,
		});
	}

	if (merged.length === 0) {
		return { content: fallback, durableClaims: [], images: [], connectorSenders: [] };
	}

	// Oldest-first by received time.
	merged.sort((a, b) =>
		a.received_at < b.received_at ? -1 : a.received_at > b.received_at ? 1 : 0,
	);

	// #748: take rows oldest-first until the token budget runs out. The first
	// row is always taken (truncated below when it alone exceeds the budget), so
	// one oversized event can never wedge the queue. Rows past the cut are never
	// claimed: they stay pending and the scheduler re-arms for them.
	const selected: IntakeEntry[] = [];
	let used = 0;
	for (const entry of merged) {
		const size = eventNodeTokens(entry, selected.length + 1);
		if (selected.length > 0 && used + size > budget) break;
		selected.push(entry);
		used += size;
	}
	const remaining = merged.length - selected.length;

	// Claim the durable rows we're about to fold (pending -> processing) under a
	// fresh per-row token. Ordering is preserved: we already have the rows; the
	// claim only stamps ownership. A row that lost its pending state between the
	// list and the claim is dropped from the fold so we never present an event
	// we can't acknowledge.
	const claimedRows = claimDurableWorkByIds(
		db,
		selected.map((entry) => entry.durableId),
		targetSiteId,
	);
	const claimTokenById = new Map(claimedRows.map((row) => [row.id, row.claim_token as string]));
	const folded = selected.filter((entry) => claimTokenById.has(entry.durableId));

	if (folded.length === 0) {
		return { content: fallback, durableClaims: [], images: [], connectorSenders: [] };
	}

	const triggerSpec = task.trigger_spec || "(unspecified)";

	// Wrap the folded envelopes in a dedicated connector-specific XML envelope:
	// a `<connector-events>` parent carrying the shared trigger + event count,
	// with each intake entry as its own `<event>` node. Per-event attributes are
	// drawn straight from the immutable intake row (received time, kind,
	// originating site), so the agent can reason over provenance without
	// re-deriving it. This mirrors the structural shape of the per-user-message
	// `<user-message>` envelope and the volatile-context `<volatile-context>`
	// envelope (kebab-case tags, attribute-escaped via escapeXmlAttr).
	//
	// Attribute values route through escapeXmlAttr because the trigger spec is
	// task-defined and may contain quotes/`<`/`&`. The event BODY is left raw —
	// it's the #177-inlined webhook payload (typically JSON), meant to read
	// directly, and escaping it would resurrect the double-escape noise #177
	// removed. The body is a function of the row, so the wakeup stays stable.
	const images: ContentBlock[] = [];
	const createdBy = findThreadOwnerId(db, threadId);
	const eventNodes = folded
		.map((entry, i) => {
			const attrs = eventAttrs(entry, i + 1);
			let body =
				entry.kind === "advisory_event"
					? renderAdvisoryEventBody(entry.payload)
					: entry.kind === "connector_intake"
						? extractConnectorImages(db, targetSiteId, entry.payload, images, createdBy)
						: inlineWebhookEnvelopeBody(entry.payload);
			const bodyTokens = countTokens(body);
			if (bodyTokens > budget) {
				const path = persistWakeupPayload(
					db,
					targetSiteId,
					entry.durableId,
					entry.payload,
					createdBy,
				);
				const preview = previewWithinTokens(body, Math.floor(budget / 2));
				body = `[Event body truncated: ${bodyTokens} tokens exceeded the ${budget}-token wakeup budget. Full payload: query "SELECT length(content) AS chars, json_quote(substr(content, 1, 4000)) AS body_json FROM files WHERE path = '${path}' AND deleted = 0" (page with substr offsets)]\n${preview}`;
			}
			return `<event ${attrs}>\n${body}\n</event>`;
		})
		.join("\n");

	const remainingAttr = remaining > 0 ? ` remaining="${remaining}"` : "";
	const envelope = `<connector-events trigger="${escapeXmlAttr(triggerSpec)}" count="${folded.length}"${remainingAttr}>\n${eventNodes}\n</connector-events>`;

	const standing = task.payload ? `\n\nStanding task payload:\n${task.payload}` : "";

	const durableClaims: DurableWakeupClaim[] = folded.map((entry) => ({
		id: entry.durableId,
		token: claimTokenById.get(entry.durableId) as string,
	}));

	// #1110: record who sent the folded connector events, so this thread's
	// satellite access follows the batch's sender rather than its owner.
	const connectorEntries = folded.filter((entry) => entry.kind === "connector_intake");
	const platform =
		connectorEntries.length > 0
			? (findActiveConnectorServerNameByThreadId(db, threadId) ?? "")
			: "";
	const connectorSenders = connectorEntries.flatMap((entry) =>
		connectorBatchSenders(platform, entry.payload),
	);

	return {
		content: `${envelope}${standing}`,
		durableClaims,
		images,
		connectorSenders,
	};
}

export interface FoldEventWakeupParams {
	/** Message id for the wakeup row (deterministic per firing when keyed). */
	messageId: string;
	threadId: string;
	attrs: TaskWakeupAttributes;
	createdAt: string;
	/** Tokens left for the whole `<task-wakeup>` row in the turn being assembled. */
	budgetTokens: number;
}

/**
 * #748: fold an event task's pending intake into its `<task-wakeup>` row,
 * persist the row, and acknowledge the folded claims. The agent loop calls
 * this once it has assembled the rest of the turn, passing the room that
 * remains (`truncationTarget - totalEstimated`), so the fold takes exactly
 * what fits next to the system prompt, tools, history, and volatile tail.
 * The wakeup's own envelope is charged against that room before rows are
 * picked. Rows that do not fit are never claimed: they stay `pending` and the
 * scheduler re-arms for them.
 *
 * A persistence failure throws before the acknowledgement, leaving the claims
 * `processing` for boot recovery to reset; nothing is lost.
 */
export function foldEventWakeup(
	db: Database,
	task: Task,
	siteId: string,
	params: FoldEventWakeupParams,
): EventWakeupContent {
	const envelopeTokens = countTokens(buildTaskWakeupContent(params.attrs, "", []));
	const folded = buildEventWakeupContent(db, task, siteId, {
		budgetTokens: params.budgetTokens - envelopeTokens,
	});
	insertMessageRow(
		db,
		{
			id: params.messageId,
			thread_id: params.threadId,
			role: "developer",
			content: buildTaskWakeupContent(params.attrs, folded.content, folded.images),
			model_id: null,
			tool_name: null,
			created_at: params.createdAt,
			modified_at: params.createdAt,
			host_origin: siteId,
			deleted: 0,
			exit_code: null,
			metadata: JSON.stringify({
				...buildTaskWakeupMetadata(params.attrs),
				...(folded.connectorSenders.length > 0 && {
					connector_senders: folded.connectorSenders,
				}),
			}),
		},
		siteId,
	);
	for (const claim of folded.durableClaims) {
		acknowledgeDurableWork(db, claim.id, claim.token);
	}
	return folded;
}
