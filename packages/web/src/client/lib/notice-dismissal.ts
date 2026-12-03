// Per-thread dismissal for thread-level routing notices (#391). A dismissal is
// keyed by thread + notice id (the turn id that raised it), so dismissing one
// substitution or failover never hides the next one. Persisted in
// localStorage so a reload keeps it dismissed; storage failures (private mode,
// quota, no DOM) degrade to an in-memory set for the session.

const PREFIX = "bound:notice-dismissed";
const memory = new Set<string>();

function noticeDismissalKey(threadId: string, noticeId: string): string {
	return `${PREFIX}:${threadId}:${noticeId}`;
}

function storage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

export function isNoticeDismissed(threadId: string, noticeId: string): boolean {
	const key = noticeDismissalKey(threadId, noticeId);
	if (memory.has(key)) return true;
	try {
		return storage()?.getItem(key) === "1";
	} catch {
		return false;
	}
}

export function dismissNotice(threadId: string, noticeId: string): void {
	const key = noticeDismissalKey(threadId, noticeId);
	memory.add(key);
	try {
		storage()?.setItem(key, "1");
	} catch {
		// In-memory fallback already recorded the dismissal.
	}
}
