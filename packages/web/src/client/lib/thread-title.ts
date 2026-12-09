/** Longest title `PATCH /api/threads/:id` accepts. */
export const MAX_THREAD_TITLE_LENGTH = 256;

/**
 * Resolve an inline-edit draft into the title to save, or `null` when the edit
 * should close without a request: blank, over the server's limit, or equal to
 * the current title once trimmed.
 */
export function resolveTitleEdit(draft: string, current: string | null | undefined): string | null {
	const title = draft.trim();
	if (!title || title.length > MAX_THREAD_TITLE_LENGTH) return null;
	if (title === current?.trim()) return null;
	return title;
}

/** Payload of a `thread:updated` WebSocket frame (#540). */
export interface ThreadTitleUpdate {
	thread_id: string;
	title: string | null;
}

/**
 * Apply a live `thread:updated` frame (#540) to a loaded thread. Returns a
 * patched copy for a title change on this thread, otherwise the input
 * unchanged, so callers can skip state writes by identity. Never touches an
 * inline-edit draft: that state lives in the view, not on the thread.
 */
export function applyThreadTitleUpdate<T extends { id: string; title: string | null }>(
	thread: T | null | undefined,
	update: ThreadTitleUpdate | null | undefined,
): T | null | undefined {
	if (!thread || !update || update.thread_id !== thread.id) return thread;
	if (typeof update.title !== "string" && update.title !== null) return thread;
	if (thread.title === update.title) return thread;
	return { ...thread, title: update.title };
}

/** Whether a loaded thread still lacks a title, so the poll should re-fetch it. */
export function needsTitleRefresh(thread: { title: string | null } | null | undefined): boolean {
	return !!thread && !(thread.title && thread.title.trim().length > 0);
}
