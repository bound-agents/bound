import { EventsErrorCode } from "./events-protocol.js";

/**
 * Error codes that mark a subscription as permanently invalid, as opposed to
 * a transient stream failure. A connector's `events/stream` handler answers
 * with one of these when it will never deliver for the requested
 * subscription: an unknown event name (`NotFound`), arguments that fail the
 * event's `inputSchema` (`InvalidParams`), a principal not permitted for the
 * event and arguments — e.g. the Discord bot lacks View Channel on the target
 * channel (`Forbidden`) — or a delivery mode the event type does not offer
 * (`Unsupported`).
 *
 * The MCP SDK serializes handler errors to JSON-RPC `{code, message, data}`
 * and the client rebuilds an error with `.code` preserved, so the numeric code
 * is the only thing that survives the transport — an `instanceof` check would
 * not. `PlatformMcpRegistry` keys off these codes to tell a permanent
 * rejection (roll the handle back / don't retry) from a transient one (leave
 * the handle, retry with backoff).
 */
const SUBSCRIPTION_REJECTED_CODES: ReadonlySet<number> = new Set([
	EventsErrorCode.InvalidParams,
	EventsErrorCode.NotFound,
	EventsErrorCode.Forbidden,
	EventsErrorCode.Unsupported,
]);

/** True when an error (from `client.request`) carries a subscription-rejection code. */
export function isSubscriptionRejected(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const code = (err as { code?: unknown }).code;
	return typeof code === "number" && SUBSCRIPTION_REJECTED_CODES.has(code);
}
