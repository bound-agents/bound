/**
 * Route-level model unavailability (#651).
 *
 * Some providers reject a model on ONE account or route while the same model
 * works elsewhere. Bedrock and Bedrock Mantle return a `ValidationException`
 * ("data retention mode '<mode>' is not available for this model") when the
 * effective account/project data-retention policy does not permit the model.
 * The rejection is deterministic for that (route, model) pair: resending it
 * fails identically, and no request field overrides the account policy. It is
 * neither a malformed request (driver bug) nor a model refusal, so routing
 * treats it as the route being unavailable for that model: the same request
 * fails over to the next route for the logical model and the failed route
 * cools down for the full backoff ceiling.
 */

/** Provider wording for an account/route that cannot serve the model. */
const MODEL_ROUTE_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
	/data retention mode '[^']*' is not available for this model/i,
];

/** Cause links walked when looking for the provider message. */
const MAX_DEPTH = 6;

function collectTexts(error: unknown): string[] {
	const texts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < MAX_DEPTH && current !== undefined && current !== null; depth++) {
		if (typeof current !== "object") {
			texts.push(String(current));
			break;
		}
		const { message, responseBody, cause, originalError, lastError } = current as {
			message?: unknown;
			responseBody?: unknown;
			cause?: unknown;
			originalError?: unknown;
			lastError?: unknown;
		};
		if (typeof message === "string") texts.push(message);
		if (typeof responseBody === "string") texts.push(responseBody);
		const next = cause ?? originalError ?? lastError;
		current = next === current ? undefined : next;
	}
	return texts;
}

/**
 * Whether `error` (or its cause chain) reports that this route cannot serve
 * the requested model, so the request belongs on another route for the same
 * logical model.
 */
export function isModelRouteUnavailableError(error: unknown): boolean {
	return collectTexts(error).some((text) =>
		MODEL_ROUTE_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text)),
	);
}

/**
 * Operator guidance appended to a route-unavailable error message (#681). The
 * failover chain already names the route; this names the cause and where to
 * look. It never implies a per-request override exists, and keeps disabled
 * retention with another route as a valid choice.
 */
export const MODEL_ROUTE_RETENTION_GUIDANCE =
	"this route's account cannot serve the model under its effective data-retention policy; " +
	"review the data-retention setting on that account or project, or keep retention disabled " +
	"and use another route for this model";

/** Guidance for `text` when it carries a route-unavailable rejection, else undefined. */
export function modelRouteUnavailableGuidance(text: string): string | undefined {
	return MODEL_ROUTE_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text))
		? MODEL_ROUTE_RETENTION_GUIDANCE
		: undefined;
}
