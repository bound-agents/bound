/**
 * Per-thread staging for media the `show` tool presents to the user (#458).
 *
 * `show` runs mid-turn, before the reply text exists, and an assistant row
 * inserted between a tool call and its result would break tool pairing. So the
 * tool stages items here and the loop attaches them to the turn's final
 * assistant row (`metadata.inline_media`). A run starts by clearing the stage,
 * so media from an aborted run never leaks onto a later reply.
 */
import { type InlineMediaItem, MAX_INLINE_MEDIA_ITEMS } from "@bound/shared";

const staged = new Map<string, InlineMediaItem[]>();

/**
 * Append items to a thread's stage. Returns how many were accepted; the stage
 * holds at most {@link MAX_INLINE_MEDIA_ITEMS}, and items past the cap are
 * refused rather than evicting earlier ones.
 */
export function stageInlineMedia(threadId: string, items: readonly InlineMediaItem[]): number {
	const current = staged.get(threadId) ?? [];
	const room = Math.max(0, MAX_INLINE_MEDIA_ITEMS - current.length);
	const accepted = items.slice(0, room);
	if (accepted.length > 0) staged.set(threadId, [...current, ...accepted]);
	return accepted.length;
}

/** Items staged so far for a thread (a copy). */
export function peekStagedInlineMedia(threadId: string): InlineMediaItem[] {
	return [...(staged.get(threadId) ?? [])];
}

/** Remove and return a thread's staged items. */
export function takeStagedInlineMedia(threadId: string): InlineMediaItem[] {
	const items = staged.get(threadId) ?? [];
	staged.delete(threadId);
	return items;
}

/** Drop a thread's staged items. */
export function clearStagedInlineMedia(threadId: string): void {
	staged.delete(threadId);
}
