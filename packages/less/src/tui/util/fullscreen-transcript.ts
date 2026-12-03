/**
 * Ordered transcript items for fullscreen mode (#322 + the #314 TUI slice).
 *
 * The default TUI pins live Yard cards at the bottom of the dynamic area and
 * commits completed cards into `<Static>` where their tool_result would land.
 * Fullscreen owns the whole transcript, so BOTH live and completed Yard
 * snapshots render in place, at the position their run started:
 *
 * 1. Replacing the yard call's tool_result row (`tool_name` holds the call id).
 * 2. Otherwise right after the tool_call message that dispatched it.
 * 3. Otherwise before the first message created after the run's `startedAt`.
 * 4. Otherwise at the end of the transcript.
 *
 * A Yard item's key is its trace id, so a live card that completes keeps its
 * key (and therefore its viewport anchor) across the live → completed handoff.
 */

import type { Message } from "@bound/shared";
import type { YardTreeSnapshot } from "../hooks/useYardExecutions";

export type FullscreenTranscriptItem =
	| { kind: "splash"; key: "splash" }
	| { kind: "message"; key: string; msg: Message }
	| { kind: "yard"; key: string; snapshot: YardTreeSnapshot; running: boolean };

export function yardItemKey(snapshot: YardTreeSnapshot): string {
	return `yard:${snapshot.traceId}`;
}

function toolCallContainsId(msg: Message, toolCallId: string): boolean {
	return msg.role === "tool_call" && typeof msg.content === "string"
		? msg.content.includes(`"${toolCallId}"`)
		: false;
}

export function buildFullscreenTranscriptItems(
	committed: readonly Message[],
	live: readonly YardTreeSnapshot[],
	completed: readonly YardTreeSnapshot[],
	options: { includeSplash?: boolean } = {},
): FullscreenTranscriptItem[] {
	// Completed wins when the same trace appears in both (it can't for long —
	// the reducer moves it — but never render one run twice).
	const byTrace = new Map<string, { snapshot: YardTreeSnapshot; running: boolean }>();
	for (const snapshot of live) byTrace.set(snapshot.traceId, { snapshot, running: true });
	for (const snapshot of completed) byTrace.set(snapshot.traceId, { snapshot, running: false });

	const replaceResult = new Map<string, { snapshot: YardTreeSnapshot; running: boolean }>();
	const afterMessage = new Map<string, Array<{ snapshot: YardTreeSnapshot; running: boolean }>>();
	const beforeIndex = new Map<number, Array<{ snapshot: YardTreeSnapshot; running: boolean }>>();
	const trailing: Array<{ snapshot: YardTreeSnapshot; running: boolean }> = [];

	const resultIds = new Set(
		committed.filter((m) => m.role === "tool_result" && m.tool_name).map((m) => m.tool_name),
	);

	const ordered = [...byTrace.values()].sort((a, b) => {
		const at = a.snapshot.startedAt ? Date.parse(a.snapshot.startedAt) : Number.POSITIVE_INFINITY;
		const bt = b.snapshot.startedAt ? Date.parse(b.snapshot.startedAt) : Number.POSITIVE_INFINITY;
		return at - bt;
	});

	for (const entry of ordered) {
		const callId = entry.snapshot.toolCallId;
		if (callId && resultIds.has(callId) && !replaceResult.has(callId)) {
			replaceResult.set(callId, entry);
			continue;
		}
		const caller = callId ? committed.find((m) => toolCallContainsId(m, callId)) : undefined;
		if (caller) {
			const list = afterMessage.get(caller.id) ?? [];
			list.push(entry);
			afterMessage.set(caller.id, list);
			continue;
		}
		const started = entry.snapshot.startedAt ? Date.parse(entry.snapshot.startedAt) : Number.NaN;
		if (!Number.isNaN(started)) {
			const index = committed.findIndex((m) => Date.parse(m.created_at) > started);
			if (index >= 0) {
				const list = beforeIndex.get(index) ?? [];
				list.push(entry);
				beforeIndex.set(index, list);
				continue;
			}
		}
		trailing.push(entry);
	}

	const yardItem = (entry: {
		snapshot: YardTreeSnapshot;
		running: boolean;
	}): FullscreenTranscriptItem => ({
		kind: "yard",
		key: yardItemKey(entry.snapshot),
		snapshot: entry.snapshot,
		running: entry.running,
	});

	const items: FullscreenTranscriptItem[] = [];
	if (options.includeSplash !== false) items.push({ kind: "splash", key: "splash" });
	committed.forEach((msg, index) => {
		for (const entry of beforeIndex.get(index) ?? []) items.push(yardItem(entry));
		const replacement =
			msg.role === "tool_result" && msg.tool_name ? replaceResult.get(msg.tool_name) : undefined;
		if (replacement) {
			items.push(yardItem(replacement));
		} else {
			items.push({ kind: "message", key: msg.id, msg });
		}
		for (const entry of afterMessage.get(msg.id) ?? []) items.push(yardItem(entry));
	});
	for (const entry of trailing) items.push(yardItem(entry));
	return items;
}
