import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Dispatch-time seam between a caller that awaits an `aux` invocation (Yard)
 * and `auxiliary.ts`, which creates the child thread durably before blocking
 * on the nested loop. The caller learns the child thread id the moment it
 * exists instead of only from the resolved tool result (#479).
 *
 * The hook fires at most once per scope, so a nested dispatch inside the
 * child loop can never re-announce a different thread to the same caller.
 *
 * The scope may also carry the caller's cancellation signal (#558): a Yard
 * tree's AbortController (deadline, parent-turn abort, run teardown) reaches
 * the aux loop it spawns, so a cut-off effect cancels the child instead of
 * leaving it running after the Yard has already failed.
 */
const auxThreadHookStorage = new AsyncLocalStorage<{
	fired: boolean;
	hook: (id: string) => void;
	signal?: AbortSignal;
}>();

/** Run `fn` with `hook` receiving the id of the first aux child thread it creates. */
export function runWithAuxThreadHook<T>(
	hook: (threadId: string) => void,
	fn: () => T,
	signal?: AbortSignal,
): T {
	return auxThreadHookStorage.run({ fired: false, hook, ...(signal ? { signal } : {}) }, fn);
}

/** Cancellation signal of the enclosing hook scope (a Yard tree), if any. */
export function currentAuxDispatchSignal(): AbortSignal | undefined {
	return auxThreadHookStorage.getStore()?.signal;
}

/** Whether an awaiting caller (a Yard program) dispatches this invocation (#1082). */
export function inAuxThreadHookScope(): boolean {
	return auxThreadHookStorage.getStore() !== undefined;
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
