/** Wait budget for a client tool call that names no timeout of its own. */
export const CLIENT_TOOL_TIMEOUT_MS = 300_000;
/** Headroom past the call's own timeout for the client's kill grace and the result's trip back. */
export const CLIENT_TOOL_TIMEOUT_GRACE_MS = 30_000;

/** The call's own `timeout` argument in ms, or null when it names none. */
export function requestedClientToolTimeoutMs(input: Record<string, unknown>): number | null {
	const timeout = input.timeout;
	return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : null;
}

/**
 * How long the session host waits on one client tool call (#278, #413, #673): the
 * call's own `timeout` (ms, as boundless tools take it) plus a grace margin, or
 * {@link CLIENT_TOOL_TIMEOUT_MS} when it names none. The client kills the
 * command at its own timeout and returns the result, so a wait past
 * timeout + grace only holds the turn open on a client that stopped answering.
 */
export function clientToolWaitMs(input: Record<string, unknown>): number {
	const requested = requestedClientToolTimeoutMs(input);
	return requested === null ? CLIENT_TOOL_TIMEOUT_MS : requested + CLIENT_TOOL_TIMEOUT_GRACE_MS;
}
