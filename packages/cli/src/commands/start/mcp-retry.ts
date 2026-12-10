/**
 * Backoff retry for MCP servers whose connect failed during a reload.
 *
 * A reload drops failed servers from the applied config so the next reload
 * retries them, but nothing else triggers that reload: a transient connect
 * timeout (e.g. HTTP servers starved by a blocked event loop at boot) would
 * leave the server disconnected until restart. This scheduler re-requests the
 * reload with exponential backoff until a reload finishes with no failures.
 */

const DEFAULT_INITIAL_DELAY_MS = 15_000;
const DEFAULT_MAX_DELAY_MS = 300_000;

type TimerHandle = ReturnType<typeof setTimeout>;

interface McpConnectRetryOptions {
	/** Re-run the effective MCP config reload. */
	request: () => void;
	initialDelayMs?: number;
	maxDelayMs?: number;
	logger?: { info(message: string, context?: Record<string, unknown>): void };
	setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
	clearTimer?: (handle: TimerHandle) => void;
}

export function createMcpConnectRetry(options: McpConnectRetryOptions): {
	/**
	 * Record the servers that failed to connect in the reload that just
	 * finished. Failures schedule one retry (when none is pending) and double the
	 * next delay up to the cap; an empty list cancels any pending retry and
	 * resets the backoff.
	 */
	recordOutcome(failed: readonly string[]): void;
	/** Cancel any pending retry and ignore later outcomes (shutdown). */
	stop(): void;
	/** Delay of the pending retry, or null when none is scheduled. */
	pendingDelayMs(): number | null;
} {
	const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
	const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
	const setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
	const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

	let nextDelayMs = initialDelayMs;
	let pending: { handle: TimerHandle; delayMs: number } | null = null;
	let stopped = false;

	const cancel = (): void => {
		if (pending) {
			clearTimer(pending.handle);
			pending = null;
		}
	};

	return {
		recordOutcome(failed) {
			if (stopped) return;
			if (failed.length === 0) {
				cancel();
				nextDelayMs = initialDelayMs;
				return;
			}
			if (pending) return;
			const delayMs = nextDelayMs;
			nextDelayMs = Math.min(delayMs * 2, maxDelayMs);
			const handle = setTimer(() => {
				pending = null;
				if (stopped) return;
				options.request();
			}, delayMs);
			(handle as { unref?: () => void }).unref?.();
			pending = { handle, delayMs };
			options.logger?.info("[mcp-reload] retrying failed MCP server connects", {
				servers: [...failed],
				delayMs,
			});
		},
		stop() {
			stopped = true;
			cancel();
		},
		pendingDelayMs() {
			return pending?.delayMs ?? null;
		},
	};
}
