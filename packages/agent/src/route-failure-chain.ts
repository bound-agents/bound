/** One failed route attempt in a turn's same-model failover chain. */
export interface RouteFailureStep {
	routeId: string;
	error: string;
	/**
	 * The route answered but rejected the request itself (oversized body or a
	 * prompt past the context window). Such a cause outranks a later route's
	 * quota or auth error in the headline (#748).
	 */
	requestScoped?: boolean;
	/** When the provider said this route's usage limit resets (epoch ms). */
	resetsAt?: number;
}

/**
 * The reset time to report for a failed chain, or null when no route gave one
 * (#973). The earliest reset still to come wins: it is the first moment any of
 * these routes can serve the model again. If every reported reset has passed,
 * the latest one is given and said to have passed.
 */
export function describeChainReset(
	chain: ReadonlyArray<RouteFailureStep>,
	nowMs: number,
): string | null {
	const resets = chain
		.flatMap(({ routeId, resetsAt }) => (resetsAt === undefined ? [] : [{ routeId, resetsAt }]))
		.sort((a, b) => a.resetsAt - b.resetsAt);
	const coming = resets.find((step) => step.resetsAt > nowMs);
	const step = coming ?? resets.at(-1);
	if (!step) return null;
	const at = new Date(step.resetsAt).toISOString();
	return coming
		? `The first usage limit to reset is on route ${step.routeId}, at ${at}. Retry after that, or switch models.`
		: `The reported usage-limit reset on route ${step.routeId}, ${at}, has already passed. Retry, or switch models if the limit persists.`;
}

/**
 * Compose the terminal error for a failed failover chain (#265): a headline,
 * then every route that failed in order with its own cause, so a usage cap on
 * one provider and an expired key on the next are both visible. The headline is
 * the earliest request-scoped cause when one exists (#748): a prompt that no
 * route can take is the real reason the turn failed, whatever the last route
 * said. Otherwise it is the final error. A single-route chain still names its
 * route (#667). Routes the chain skipped as ineligible follow with their
 * reasons (#684).
 */
export function formatRouteFailureChain(
	finalError: string,
	chain: ReadonlyArray<RouteFailureStep>,
	untried: ReadonlyArray<{ route: string; state: string }> = [],
): string {
	if (chain.length === 0) return finalError;
	const headline = chain.find((step) => step.requestScoped)?.error ?? finalError;
	const skipped =
		untried.length > 0
			? ` [not tried: ${untried.map((entry) => `${entry.route}: ${entry.state}`).join("; ")}]`
			: "";
	if (chain.length === 1) return `${headline} [route ${chain[0].routeId}]${skipped}`;
	const steps = chain.map((step, i) => `${i + 1}. ${step.routeId}: ${step.error}`).join("; ");
	return `${headline} [all ${chain.length} routes failed: ${steps}]${skipped}`;
}
