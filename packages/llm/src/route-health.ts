/**
 * Per-host route health with half-open recovery (#285, spec §6.1, R-RT11–R-RT13).
 *
 * Route health is tracked per {@link RouteId} **locally per host** and is NOT
 * synced through `change_log` — it is short-lived failure state that would
 * otherwise flood replication (Invariant #3).
 *
 * The router indexes its backends by the local `backendId`, which maps 1:1 to a
 * `RouteId` via `routeIdentities`. This machine is therefore keyed by
 * `backendId` — the local addressing key — while modelling exactly the
 * per-`RouteId` health the spec describes.
 *
 * A route moves between three states (R-RT11):
 *
 * - `healthy`   — normal routing.
 * - `backoff`   — entered on any route failure. The wait is
 *                 `min(30s · 2^(n−1), 4h)`, or exactly the `Retry-After` value
 *                 when a `429` supplies one, up to `RESET_WAIT_CAP_MS`.
 * - `half_open` — entered automatically when the backoff window expires. Each
 *                 host lets at most one concurrent trial turn through, and that
 *                 trial must come from a new or cold-cache thread (never a warm
 *                 sticky thread). No synthetic probes are sent.
 *
 * The trial decides what happens next (R-RT12):
 *
 * - Success returns the route to `healthy`, which drops `consecutive_failures`.
 * - Failure doubles the backoff (capped at 4h) and the trial turn fails over to
 *   the next ranked route.
 */

/** Backoff floor: the first failure waits 30 seconds. */
export const BACKOFF_BASE_MS = 30_000;
/** Backoff ceiling: exponential growth is clamped here (4 hours). */
export const BACKOFF_CAP_MS = 4 * 60 * 60 * 1000;
/**
 * Longest provider-reported wait that is honored. The longest real reset window
 * is a calendar month (31 days); one more day covers time zones and clock skew.
 * A later reset is not believable, and would hold the route out for good (#980).
 */
const RESET_WAIT_CAP_MS = 32 * 24 * 60 * 60 * 1000;

/**
 * The classification of the failure that tripped (or kept) a route in backoff.
 * Carried on `backoff`/`half_open` so the router/loop can apply error-specific
 * handling (R-RT13) without re-inspecting the original error.
 */
export type RouteErrorKind =
	| "rate_limit" // 429 / 529 — backoff, or exact Retry-After when supplied
	| "auth" // 401 / 403 — token refresh attempted before backoff
	| "payload_too_large" // 413 — request-scoped; callers never record it against health
	| "driver_bug" // sustained non-refusal 4xx — single advisory, keep recovering
	| "model_unavailable" // this route's account cannot serve the model (#651) — cooldown at the cap
	| "server" // 5xx / 402
	| "transport" // network / TLS / DNS / relay timeout
	| "capacity" // the host had no room for the call (R-ET56) — never recorded, no backoff
	| "unknown";

/**
 * Local, per-host route health state (spec §6.1). Mirrors the spec's
 * `RouteHealthState` union exactly.
 */
export type RouteHealthState =
	| { status: "healthy" }
	| {
			status: "backoff";
			consecutive_failures: number;
			next_trial_at: number;
			last_error_kind: RouteErrorKind;
			/**
			 * The wait is a provider-reported reset (a `rate_limit` carrying
			 * `retryAfterMs`), not the exponential schedule. The provider already
			 * said every request before `next_trial_at` is rejected, so a loop host
			 * never re-admits such a remote route through cooldown demotion.
			 */
			reset_backed?: true;
	  }
	| { status: "half_open"; trial_in_flight: boolean; consecutive_failures: number };

/**
 * Compute the backoff duration for the n-th consecutive failure:
 * `min(30s · 2^(n−1), 4h)`. `consecutiveFailures` is 1-based (the first failure
 * is `n = 1` → 30s).
 */
export function computeBackoffMs(consecutiveFailures: number): number {
	const n = Math.max(1, consecutiveFailures);
	// 2^(n-1) grows past Number.MAX_SAFE_INTEGER around n≈53; clamp the exponent
	// so the multiplication never overflows to Infinity before the cap applies.
	const exponent = Math.min(n - 1, 40);
	const raw = BACKOFF_BASE_MS * 2 ** exponent;
	return Math.min(raw, BACKOFF_CAP_MS);
}

/**
 * Per-host route-health registry. One instance lives on each `ModelRouter`.
 * Keyed by `RouteId`: a local `backendId` for local routes, and the relay route
 * key for remote routes the loop host dispatched to and cooled down (route
 * health is local to the observing host, R-RT11). All time reads go through the
 * injected `clock` so tests can drive transitions deterministically.
 */
export class RouteHealth {
	/** Explicit state only for routes that are not `healthy`. Absence = healthy. */
	private states = new Map<string, RouteHealthState>();
	/** The pause each half-open state came from, kept through trial claims and releases. */
	private pauses = new WeakMap<RouteHealthState, RouteHealthState>();
	/** How often all health was discarded. A result from before the last time is out of date. */
	resets = 0;

	constructor(private clock: () => number = Date.now) {}

	/**
	 * Returns the live state for a route, folding the automatic
	 * `backoff → half_open` transition at `now >= next_trial_at` (R-RT12). A
	 * route with no recorded state is `healthy`.
	 */
	getState(id: string): RouteHealthState {
		const state = this.states.get(id);
		if (!state) return { status: "healthy" };
		if (state.status === "backoff" && this.clock() >= state.next_trial_at) {
			const promoted: RouteHealthState = {
				status: "half_open",
				trial_in_flight: false,
				consecutive_failures: state.consecutive_failures,
			};
			this.replace(id, state, promoted);
			return promoted;
		}
		return state;
	}

	/** Move a route within the same pause. */
	private replace(id: string, from: RouteHealthState, to: RouteHealthState): void {
		this.pauses.set(to, this.pauses.get(from) ?? from);
		this.states.set(id, to);
	}

	/**
	 * Identity of the route's current pause, which outlasts its expiry and any trial that
	 * records nothing. Null when healthy. Each recorded failure or added reset is a new pause.
	 */
	getPause(id: string): RouteHealthState | null {
		const state = this.getState(id);
		return state.status === "healthy" ? null : (this.pauses.get(state) ?? state);
	}

	/**
	 * Hold an already paused route until a provider's stated reset (#1003). It belongs to a
	 * failure already counted, so `consecutive_failures` stays. It never shortens a pause.
	 */
	addReset(id: string, retryAfterMs: number): void {
		const state = this.getState(id);
		if (state.status === "healthy") return;
		const next_trial_at = this.clock() + Math.min(retryAfterMs, RESET_WAIT_CAP_MS);
		if (state.status === "backoff" && next_trial_at <= state.next_trial_at) return;
		this.states.set(id, {
			status: "backoff",
			consecutive_failures: state.consecutive_failures,
			next_trial_at,
			last_error_kind: "rate_limit",
			reset_backed: true,
		});
	}

	/**
	 * Record a classified route failure (§7.1). Moves the route to `backoff`,
	 * incrementing `consecutive_failures` and applying `min(30s · 2^(n−1), 4h)` —
	 * or the exact `retryAfterMs` when the provider supplied one on a `429`, up to
	 * {@link RESET_WAIT_CAP_MS}.
	 *
	 * A failure arriving during a `half_open` trial also lands here: it doubles
	 * the backoff (via the incremented count) up to the cap, per R-RT12.
	 */
	recordFailure(id: string, opts: { errorKind: RouteErrorKind; retryAfterMs?: number }): void {
		// A capacity failure says nothing about the route's health (R-ET56).
		if (opts.errorKind === "capacity") return;
		const prior = this.getState(id);
		const priorFailures =
			prior.status === "backoff" || prior.status === "half_open" ? prior.consecutive_failures : 0;
		const consecutive_failures = priorFailures + 1;
		const now = this.clock();
		// Exact Retry-After wins only when the provider actually supplied one on a
		// rate-limit response; otherwise fall back to the exponential schedule. A
		// route that cannot serve the model (#651) fails identically on every
		// request, so it cools down for the full ceiling at once: later requests
		// skip it instead of re-paying the rejection every 30s.
		const resetBacked = opts.errorKind === "rate_limit" && Number.isFinite(opts.retryAfterMs);
		const waitMs = resetBacked
			? Math.min(opts.retryAfterMs as number, RESET_WAIT_CAP_MS)
			: opts.errorKind === "model_unavailable"
				? BACKOFF_CAP_MS
				: computeBackoffMs(consecutive_failures);
		this.states.set(id, {
			status: "backoff",
			consecutive_failures,
			next_trial_at: now + waitMs,
			last_error_kind: opts.errorKind,
			...(resetBacked ? { reset_backed: true as const } : {}),
		});
	}

	/**
	 * Record a successful turn. A success on any non-healthy route (the
	 * half-open trial, or an in-flight turn that beats the window) restores
	 * `healthy`, which clears `consecutive_failures`.
	 */
	recordSuccess(id: string): void {
		this.states.delete(id);
	}

	/**
	 * Whether this host may send a half-open trial for `id` right now (R-RT12):
	 * the route must be `half_open`, no trial may already be in flight on this
	 * host, and the candidate thread must be new or cold-cache — never a warm
	 * sticky thread. Returns false for `healthy` (no trial needed) and `backoff`
	 * (window not yet expired).
	 */
	canTrial(id: string, opts: { coldOrNewThread: boolean }): boolean {
		const state = this.getState(id);
		if (state.status !== "half_open") return false;
		if (state.trial_in_flight) return false;
		return opts.coldOrNewThread;
	}

	/**
	 * Claim the single per-host trial slot for a half-open route. Returns true if
	 * the slot was free and is now held; false if a trial is already in flight or
	 * the route is not half-open. The caller must pair a successful claim with
	 * exactly one {@link recordSuccess} or {@link recordFailure}.
	 */
	beginTrial(id: string): boolean {
		const state = this.getState(id);
		if (state.status !== "half_open" || state.trial_in_flight) return false;
		this.replace(id, state, { ...state, trial_in_flight: true });
		return true;
	}

	/**
	 * Release a half-open trial slot WITHOUT settling the route (no success, no
	 * failure). Used when a claiming caller exits before it could record an
	 * outcome — an abort/cancel, or a model refusal that deliberately skips
	 * {@link recordFailure}. Clears `trial_in_flight` while preserving
	 * `consecutive_failures` so the next cold/new thread can trial the route
	 * again. A no-op unless the route is `half_open` with a trial in flight, so
	 * it is safe to call on any exit path even after the slot already settled to
	 * `healthy`/`backoff`.
	 */
	releaseTrial(id: string): void {
		const state = this.states.get(id);
		if (state?.status !== "half_open" || !state.trial_in_flight) return;
		this.replace(id, state, { ...state, trial_in_flight: false });
	}

	/**
	 * Whether a route is currently selectable for normal (non-trial) routing.
	 * `healthy` and `half_open` are selectable (half-open accepts a real trial
	 * turn); `backoff` is not.
	 */
	isAvailable(id: string): boolean {
		return this.getState(id).status !== "backoff";
	}

	/**
	 * Earliest `next_trial_at` (ms) among routes still in `backoff`, used to
	 * populate `earliestRecovery` on transient-unavailable errors. Returns null
	 * when no route is backing off. The optional filter lets the router restrict
	 * to capability-matching routes.
	 */
	earliestRecovery(filter?: (id: string) => boolean): number | null {
		let earliest: number | null = null;
		const now = this.clock();
		for (const [id, state] of this.states) {
			if (state.status !== "backoff" || state.next_trial_at <= now) continue;
			if (filter && !filter(id)) continue;
			if (earliest === null || state.next_trial_at < earliest) {
				earliest = state.next_trial_at;
			}
		}
		return earliest;
	}

	/**
	 * Ids of every route still inside its `backoff` window. Keys are whatever the
	 * caller recorded under: local backend ids, or remote RouteIds a loop host
	 * relayed to.
	 */
	listBackedOff(): string[] {
		const now = this.clock();
		const ids: string[] = [];
		for (const [id, state] of this.states) {
			if (state.status === "backoff" && state.next_trial_at > now) ids.push(id);
		}
		return ids;
	}

	/**
	 * Routes still inside a provider-reported reset window (`reset_backed`), with
	 * the reset deadline. Keys are whatever the caller recorded under, as for
	 * {@link listBackedOff}.
	 */
	listResetBackedOff(): Array<{ id: string; until: number }> {
		const now = this.clock();
		const out: Array<{ id: string; until: number }> = [];
		for (const [id, state] of this.states) {
			if (state.status === "backoff" && state.reset_backed && state.next_trial_at > now) {
				out.push({ id, until: state.next_trial_at });
			}
		}
		return out;
	}

	/**
	 * Every route currently `half_open` (its backoff window expired), with
	 * whether its single per-host trial slot is held. Folds the automatic
	 * `backoff → half_open` promotion like {@link getState}. Keys are whatever the
	 * caller recorded under, as for {@link listBackedOff}.
	 */
	listHalfOpen(): Array<{ id: string; trialInFlight: boolean }> {
		const out: Array<{ id: string; trialInFlight: boolean }> = [];
		for (const id of [...this.states.keys()]) {
			const state = this.getState(id);
			if (state.status === "half_open") out.push({ id, trialInFlight: state.trial_in_flight });
		}
		return out;
	}

	/** Discard all health for a route (R-RT22: router rebuild / backend removal). */
	clear(id: string): void {
		this.states.delete(id);
	}

	/** Discard all health (router `reload`). */
	reset(): void {
		this.states.clear();
		this.resets++;
	}
}
