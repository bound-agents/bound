import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Dispatch-time seam between a caller that awaits an `aux` invocation (Yard)
 * and `auxiliary.ts`, which creates the child thread durably before blocking
 * on the nested loop. The caller learns the child thread id the moment it
 * exists instead of only from the resolved tool result (#479).
 *
 * The hook fires at most once per scope, so a nested dispatch inside the
 * child loop can never re-announce a different thread to the same caller.
 */
const auxThreadHookStorage = new AsyncLocalStorage<{
	fired: boolean;
	hook: (id: string) => void;
}>();

/** Run `fn` with `hook` receiving the id of the first aux child thread it creates. */
export function runWithAuxThreadHook<T>(hook: (threadId: string) => void, fn: () => T): T {
	return auxThreadHookStorage.run({ fired: false, hook }, fn);
}

/** Announce a freshly created aux child thread to the enclosing hook, if any. */
export function notifyAuxThreadCreated(threadId: string): void {
	const scope = auxThreadHookStorage.getStore();
	if (!scope || scope.fired) return;
	scope.fired = true;
	try {
		scope.hook(threadId);
	} catch {
		// Observation only: a failing listener must never break the dispatch.
	}
}
