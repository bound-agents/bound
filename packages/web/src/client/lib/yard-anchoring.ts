import type { YardTreeSnapshot } from "./yard-execution";

// A Yard card renders at the transcript position where its run started (#365):
// directly after the latest message created at or before the run's
// `startedAt`, or ahead of the first message when the run predates them all.
// The anchor is captured once per `traceId` and never moves afterwards, so
// mid-run user/assistant rows and the run's own persisted tool_call /
// tool_result rows (which only enrich the tree) cannot relocate the card.
//
// Only rows the transcript actually renders can anchor a card (#381).
// `groupMessages` folds every `tool_result` into its tool_call's card, so a
// tool_result id never maps to a display item; anchoring to one would drop the
// card to the transcript head instead of beneath the turn's tool group.

interface AnchorMessage {
	id?: string;
	role?: string;
	created_at?: string;
}

/** The message id a run-start anchor follows; `null` places the card ahead of every message. */
export type YardRunAnchor = string | null;

export interface YardAnchorItem {
	key: string;
	/** Ids of the messages this display item renders. */
	messageIds: string[];
}

export interface YardPlacement {
	/** Trees anchored ahead of the first display item. */
	head: YardTreeSnapshot[];
	/** Trees keyed by the display item they render after. */
	perItem: Map<string, YardTreeSnapshot[]>;
}

/**
 * Derives a run's anchor from its start timestamp: the latest renderable
 * message with `created_at <= startedAt`. A tree without `startedAt` anchors
 * after the newest renderable message present, which is the transcript end at
 * the moment it is first seen. `renderable` narrows candidates to ids that
 * map to a display item; `tool_result` rows are never candidates.
 */
function runStartAnchor(
	tree: YardTreeSnapshot,
	messages: AnchorMessage[],
	renderable?: ReadonlyMap<string, string>,
): YardRunAnchor {
	let anchor: YardRunAnchor = null;
	let anchorAt: string | undefined;
	for (const message of messages) {
		if (!message.id || message.role === "tool_result") continue;
		if (renderable && !renderable.has(message.id)) continue;
		if (tree.startedAt === undefined) {
			anchor = message.id;
			continue;
		}
		const at = message.created_at;
		if (at === undefined || at > tree.startedAt) continue;
		if (anchorAt === undefined || at >= anchorAt) {
			anchor = message.id;
			anchorAt = at;
		}
	}
	return anchor;
}

/**
 * Records the run-start anchor of every tree not yet in `cache`. Capture waits
 * for a loaded transcript: against zero messages every run would anchor at the
 * head, including runs whose start rows simply have not been fetched yet.
 * Existing entries are never rewritten.
 */
export function captureYardAnchors(
	cache: Map<string, YardRunAnchor>,
	trees: YardTreeSnapshot[],
	messages: AnchorMessage[],
): Map<string, YardRunAnchor> {
	if (messages.length === 0) return cache;
	for (const tree of trees) {
		if (!cache.has(tree.traceId)) cache.set(tree.traceId, runStartAnchor(tree, messages));
	}
	return cache;
}

function byStart(a: YardTreeSnapshot, b: YardTreeSnapshot): number {
	const at = a.startedAt ?? "";
	const bt = b.startedAt ?? "";
	if (at !== bt) return at < bt ? -1 : 1;
	return a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0;
}

/**
 * Places each tree exactly once, at its captured anchor (or a provisional
 * timestamp anchor when none is captured yet). An anchor whose message is no
 * longer rendered falls back to the timestamp rule. Trees sharing a slot keep
 * run-start order. Nothing is ever placed after the transcript tail.
 */
export function placeYardTrees(
	trees: YardTreeSnapshot[],
	items: YardAnchorItem[],
	anchors: ReadonlyMap<string, YardRunAnchor>,
	messages: AnchorMessage[],
): YardPlacement {
	const itemByMessageId = new Map<string, string>();
	for (const item of items) for (const id of item.messageIds) itemByMessageId.set(id, item.key);
	const head: YardTreeSnapshot[] = [];
	const perItem = new Map<string, YardTreeSnapshot[]>();
	const seen = new Set<string>();
	for (const tree of [...trees].sort(byStart)) {
		if (seen.has(tree.traceId)) continue;
		seen.add(tree.traceId);
		const captured = anchors.get(tree.traceId);
		let anchor =
			captured === undefined ? runStartAnchor(tree, messages, itemByMessageId) : captured;
		let key = anchor === null ? undefined : itemByMessageId.get(anchor);
		if (anchor !== null && key === undefined) {
			anchor = runStartAnchor(tree, messages, itemByMessageId);
			key = anchor === null ? undefined : itemByMessageId.get(anchor);
		}
		if (key === undefined) {
			head.push(tree);
			continue;
		}
		const group = perItem.get(key) ?? [];
		group.push(tree);
		perItem.set(key, group);
	}
	return { head, perItem };
}
