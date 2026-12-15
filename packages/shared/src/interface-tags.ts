/**
 * Thread interface tags — taxonomy and gates.
 *
 * The `threads.interface` column carries a short tag (`web`, `boundless`,
 * `discord`, `discord-interaction`, `scheduler`, `webhook`, etc.)
 * identifying the surface that opened the thread. Some surfaces are
 * user-facing (their threads appear in the web UI directory and the
 * agent's volatile context shows a `platform: <name>` line); some are
 * system-driven (cron wakeups, webhook intake) and should be invisible
 * to the operator.
 *
 * This module is the single source of truth for that distinction.
 */

/**
 * Interface tags that represent system-driven, non-user-facing surfaces.
 * Threads with these tags are hidden from the directory. The thread-color
 * cycle uses the positive allowlist `COLOR_CYCLED_INTERFACES` instead.
 */
export const NON_USER_FACING_INTERFACES = ["scheduler", "webhook"] as const;

/**
 * Interface tags whose threads receive a cycled palette color from
 * `POST /api/threads` (spec R-U18): the web UI's New Line button (`web`) and
 * boundless/ACP sessions (`boundless`). The cycle anchors on the newest thread
 * among exactly these tags. Every other creator (aux, rss, connectors such as
 * discord, checks, scheduler, webhook) hardcodes color 0, so letting any of
 * them anchor the cycle pins the next user thread to color 1.
 */
export const COLOR_CYCLED_INTERFACES = ["web", "boundless"] as const;

/**
 * Returns true when a thread interface tag represents a user-facing surface.
 * Returns false for `scheduler`, `webhook`, and for null/undefined/empty.
 */
export function isUserFacingInterface(threadInterface: string | null | undefined): boolean {
	if (!threadInterface) return false;
	return !(NON_USER_FACING_INTERFACES as readonly string[]).includes(threadInterface);
}

/**
 * Interface tags whose threads rely on a live client (WS) session to execute
 * their `client`-kind tools (e.g. the `boundless_*` file tools). A
 * notify/introspect wakeup to such a thread still enqueues correctly and is
 * delivered when the client reconnects, but the woken loop cannot run those
 * tools while the session is detached — see invariant #21 and issue #91.
 *
 * Used by the notify/introspect non-fatal warning (issue #96). Add a tag here
 * when a new surface registers client-deferred tools.
 */
export const CLIENT_TOOL_INTERFACES = ["boundless"] as const;

/**
 * Returns true when a thread interface tag represents a surface that relies on
 * a live client WS session for its tools. Returns false for null/undefined/empty
 * and for every non-client surface.
 */
export function isClientToolInterface(threadInterface: string | null | undefined): boolean {
	if (!threadInterface) return false;
	return (CLIENT_TOOL_INTERFACES as readonly string[]).includes(threadInterface);
}
