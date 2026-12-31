import type { Database } from "bun:sqlite";
import type { ThreadHistoryMark } from "@bound/core";
import { findMessageById, listMessageEditIdsSince, REDACTED_CONTENT } from "@bound/core";
import type { Message } from "@bound/shared";

/**
 * #1099: a background result delivered onto a placeholder the model may already
 * have seen. The row keeps the real result; the context shows the placeholder in
 * the call's own tool_result and the result as a later developer message, so the
 * bytes already sent never change.
 */
export interface BackgroundDelivery {
	placeholder: string;
	deliveredAt: string;
}

/** Delivered rows a context already shows as developer messages, and the latest instant. */
export interface ProjectedDeliveries {
	ids: string[];
	through: string;
}

/** The one predicate cold assembly, warm projection and warm acceptance share. */
export function backgroundDeliveryOf(
	row: Pick<Message, "role" | "content" | "metadata"> & { deleted?: number | null },
): BackgroundDelivery | null {
	if (row.role !== "tool_result" || row.deleted === 1) return null;
	if (row.content === REDACTED_CONTENT || !row.metadata) return null;
	let meta: unknown;
	try {
		meta = JSON.parse(row.metadata);
	} catch {
		return null;
	}
	if (meta === null || typeof meta !== "object") return null;
	const { background_placeholder: placeholder, background_delivered_at: deliveredAt } = meta as {
		background_placeholder?: unknown;
		background_delivered_at?: unknown;
	};
	if (typeof placeholder !== "string" || typeof deliveredAt !== "string") return null;
	return { placeholder, deliveredAt };
}

/** The stored content as content blocks, by the rule annotation uses for a tool_result. */
function contentBlocksOf(content: string): unknown[] | null {
	if (!content.startsWith("[")) return null;
	try {
		const parsed: unknown = JSON.parse(content);
		return Array.isArray(parsed) && parsed[0]?.type ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * `row` has already had the normal Stage 1.5 truncation and offload projection.
 * Block content keeps its shape behind a leading text block, the form annotation
 * parses for developer rows, so images still pass through content substitution
 * (vision, image budget, file ownership) and reach the provider as media.
 */
function deliveryMessage(row: Message, at: string): Message {
	const error = row.exit_code === 1 ? " It ended with an error." : "";
	const header = `[Background result for call ${row.tool_name ?? "unknown"}: this is the call's actual result; its earlier tool_result was a placeholder.${error}]`;
	const blocks = contentBlocksOf(row.content);
	return {
		...row,
		role: "developer",
		tool_name: null,
		exit_code: null,
		metadata: null,
		host_origin: "",
		created_at: at,
		content: blocks
			? JSON.stringify([{ type: "text", text: header }, ...blocks])
			: `${header}\n${row.content}`,
	};
}

function byInstantThenId(a: Message, b: Message): number {
	if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Render every delivered row in `rows` with its placeholder, and place each
 * result (from `rows`, and from `extra`: rows outside this window) by its
 * delivery instant, then past any tool_result rows that directly follow, so it
 * never splits a call from its results. Real rows at the same instant go first.
 * The virtual message keeps the row's id as its source. Placement depends only
 * on the rows that follow, so a full history and a delta place it the same way.
 */
export function projectBackgroundDeliveries(
	rows: ReadonlyArray<Message>,
	extra: ReadonlyArray<Message> = [],
): { messages: Message[]; projected: ProjectedDeliveries | null } {
	const virtuals: Message[] = [];
	const out: Message[] = rows.map((row) => {
		const delivery = backgroundDeliveryOf(row);
		if (!delivery) return row;
		virtuals.push(deliveryMessage(row, delivery.deliveredAt));
		return { ...row, content: delivery.placeholder, exit_code: 0 };
	});
	for (const row of extra) {
		const delivery = backgroundDeliveryOf(row);
		if (delivery) virtuals.push(deliveryMessage(row, delivery.deliveredAt));
	}
	if (virtuals.length === 0) return { messages: out, projected: null };
	virtuals.sort(byInstantThenId);
	const merged: Message[] = [];
	let v = 0;
	for (const next of out) {
		if (next.role !== "tool_result") {
			while (v < virtuals.length && virtuals[v].created_at < next.created_at) {
				merged.push(virtuals[v++]);
			}
		}
		merged.push(next);
	}
	while (v < virtuals.length) merged.push(virtuals[v++]);
	return {
		messages: merged,
		projected: {
			ids: virtuals.map((m) => m.id),
			through: virtuals[virtuals.length - 1].created_at,
		},
	};
}

/** Merge two projection records; `null` when neither projected anything. */
export function mergeProjectedDeliveries(
	a: ProjectedDeliveries | null | undefined,
	b: ProjectedDeliveries | null | undefined,
): ProjectedDeliveries | undefined {
	if (!a) return b ?? undefined;
	if (!b) return a;
	return {
		ids: [...new Set([...a.ids, ...b.ids])],
		through: a.through > b.through ? a.through : b.through,
	};
}

/**
 * #1099: the rows a warm turn may append as projected deliveries, or `null` when
 * an edit to cached history needs a cold rebuild. Every row edited since the mark
 * must be a delivery not yet projected, not redacted, delivered after the cached
 * history's last message. A second edit of a projected row (redaction, removal)
 * is never accepted, so no carried copy outlives it.
 */
export function acceptableDeliveryEdits(
	db: Database,
	threadId: string,
	history: ThreadHistoryMark,
	projected: ProjectedDeliveries | undefined,
): Message[] | null {
	const ids = listMessageEditIdsSince(db, threadId, history.editSeq, history.lastMessageCreatedAt);
	const already = new Set(projected?.ids ?? []);
	const rows: Message[] = [];
	for (const id of new Set(ids)) {
		if (already.has(id)) return null;
		const row = findMessageById(db, id);
		if (!row) return null;
		const delivery = backgroundDeliveryOf(row);
		if (!delivery || delivery.deliveredAt <= history.lastMessageCreatedAt) return null;
		rows.push(row);
	}
	return rows;
}
