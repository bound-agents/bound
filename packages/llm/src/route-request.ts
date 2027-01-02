import type { ModelRouter } from "./model-router";
import type { RouteErrorKind, RouteHealth, RouteHealthState } from "./route-health";
import type { LLMBackend } from "./types";

/** How long a request waits for a credential refresh before it counts as failed (#1003). */
const AUTH_REFRESH_DEADLINE_MS = 30_000;

interface RefreshState {
	/** Refreshes that have ended, and how the last one did. */
	finished: number;
	succeeded: boolean;
	running?: Promise<boolean>;
}

/** Credential refreshes by backend, so requests rejected together share one. */
export class AuthRefreshes {
	private states = new WeakMap<LLMBackend, RefreshState>();

	private of(backend: LLMBackend): RefreshState {
		let state = this.states.get(backend);
		if (!state) {
			state = { finished: 0, succeeded: false };
			this.states.set(backend, state);
		}
		return state;
	}

	/** Refreshes ended so far. A request keeps this to know which credential it used. */
	finished(backend: LLMBackend): number {
		return this.of(backend).finished;
	}

	/**
	 * Refresh, or share the result of one that ended since `seen`. False when the backend cannot
	 * refresh, the refresh fails or passes its deadline, or `signal` aborts first.
	 * An abort ends only this caller's wait.
	 */
	async refresh(backend: LLMBackend, seen: number, signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted) return false;
		const state = this.of(backend);
		if (state.finished > seen) return state.succeeded;
		if (!backend.refreshAuth) return false;
		state.running ??= this.start(backend, state);
		if (!signal) return state.running;
		const aborted = Promise.withResolvers<boolean>();
		const onAbort = () => aborted.resolve(false);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([state.running, aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	private async start(backend: LLMBackend, state: RefreshState): Promise<boolean> {
		const end = (succeeded: boolean) => {
			state.finished++;
			state.succeeded = succeeded;
			return succeeded;
		};
		const deadline = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => deadline.resolve(end(false)), AUTH_REFRESH_DEADLINE_MS);
		// A refresh that ends after the deadline still decides which credential is in use.
		const refresh = (async () => (await backend.refreshAuth?.()) === true)()
			.catch(() => false)
			.then(end);
		try {
			return await Promise.race([refresh, deadline.promise]);
		} finally {
			clearTimeout(timer);
			state.running = undefined;
		}
	}
}

/** The order requests were sent in, and the newest one known to have failed in each pause. */
export class RouteRequestOrder {
	private sent = 0;
	private newestFailure = new WeakMap<RouteHealthState, number>();

	next(): number {
		return ++this.sent;
	}

	newestFailureIn(pause: RouteHealthState | null): number | undefined {
		return pause ? this.newestFailure.get(pause) : undefined;
	}

	noteFailure(pause: RouteHealthState | null, order: number): void {
		if (pause) this.newestFailure.set(pause, Math.max(order, this.newestFailureIn(pause) ?? 0));
	}
}

export interface RouteRequestOptions {
	/** Every route key the request may reach: a local backend id, or remote route keys. */
	keys: readonly string[];
	/** The key whose half-open trial this request claimed. */
	trialKey?: string | null;
	/** The local backend that serves the request. */
	backend?: LLMBackend;
}

/**
 * One request's right to change route health (#1000, #1003). Open it when the
 * route is picked, or before each new model call, and record the outcome through
 * it instead of the router.
 *
 * Health states are replaced, never changed, so the same object means the same
 * trial or pause. Another request's trial is never settled or released.
 *
 * - A failure counts on a healthy route, on the trial this request holds, and on
 *   a half-open route unchanged since the request started. The first failure
 *   replaces the state, so requests that fail together count once. Otherwise it
 *   adds only a provider's stated reset that the pause lacks and that ends later.
 * - A success ends the trial this request holds and the pause it was sent in, even
 *   if that pause has expired since. It also ends a pause that began later if every
 *   failure known in it was sent before this request, unless the provider stated a
 *   reset: the route has then served a newer request than the ones it failed.
 * - Nothing counts once the router has replaced the backend or, for a remote route,
 *   once it has been reloaded since the call was sent. A trial this request holds is
 *   still freed.
 */
export class RouteRequest {
	private readonly startStates: Map<string, RouteHealthState>;
	private readonly startPauses: Map<string, RouteHealthState | null>;
	private startResets: number;
	private trialKey: string | null;
	private order = 0;
	private authRefreshesSeen = 0;

	constructor(
		private readonly router: Pick<
			ModelRouter,
			"recordRouteFailure" | "recordRouteSuccess" | "releaseRouteTrial" | "tryGetBackend"
		>,
		private readonly health: Pick<RouteHealth, "getState" | "getPause" | "addReset" | "resets">,
		private readonly refreshes: AuthRefreshes,
		private readonly requests: RouteRequestOrder,
		private readonly opts: RouteRequestOptions,
	) {
		this.startStates = new Map(opts.keys.map((key) => [key, health.getState(key)]));
		this.startPauses = new Map(opts.keys.map((key) => [key, health.getPause(key)]));
		this.startResets = health.resets;
		this.trialKey = opts.trialKey ?? null;
		this.noteSent();
	}

	private noteSent(): void {
		const { backend } = this.opts;
		this.order = this.requests.next();
		this.authRefreshesSeen = backend ? this.refreshes.finished(backend) : 0;
	}

	/**
	 * Call just before each provider call of a request that may send several. The outcome is
	 * then judged by when that call was sent. A trial stays the one claimed at the start, until
	 * a reload discards it: the call then counts like any other (#1014).
	 */
	markSent(): void {
		this.noteSent();
		if (this.health.resets !== this.startResets) {
			this.startResets = this.health.resets;
			this.trialKey = null;
		}
		for (const key of this.opts.keys) {
			if (key === this.trialKey) continue;
			this.startStates.set(key, this.health.getState(key));
			this.startPauses.set(key, this.health.getPause(key));
		}
	}

	/**
	 * Whether the same request may go out again after its credential was replaced: on a healthy
	 * route, on the trial it holds, or on a half-open route nobody has touched since.
	 */
	mayResend(id: string): boolean {
		if (!this.isCurrent(id)) return false;
		const state = this.health.getState(id);
		if (state.status !== "half_open") return state.status === "healthy";
		return state === this.startStates.get(id) && !this.isOthersTrial(id, state);
	}

	/** Whether the route is still the one the call used: same backend, or no reload since. */
	private isCurrent(id: string): boolean {
		const { backend } = this.opts;
		if (backend === undefined) return this.health.resets === this.startResets;
		return this.router.tryGetBackend(id) === backend;
	}

	/**
	 * Whether this request still holds its trial. This rests on the health state alone:
	 * a backend can be registered again without its health being reset.
	 */
	holdsTrial(): boolean {
		const key = this.trialKey;
		return key != null && this.health.getState(key) === this.startStates.get(key);
	}

	private isOthersTrial(id: string, state: RouteHealthState): boolean {
		if (state.status !== "half_open" || !state.trial_in_flight) return false;
		return id !== this.trialKey || !this.holdsTrial();
	}

	recordRouteFailure(id: string, info: { errorKind: RouteErrorKind; retryAfterMs?: number }): void {
		// No backoff for a capacity failure (R-ET56); a trial it held is released.
		if (info.errorKind === "capacity" || !this.isCurrent(id)) {
			this.releaseRouteTrial(id);
			return;
		}
		const state = this.health.getState(id);
		const counts =
			state.status === "healthy" ||
			(state.status === "half_open" &&
				state === this.startStates.get(id) &&
				!this.isOthersTrial(id, state));
		if (counts) {
			this.router.recordRouteFailure(id, info);
			this.requests.noteFailure(this.health.getPause(id), this.order);
			return;
		}
		// A pause recorded without a request has no order, so later failures do not give it one.
		const newest = this.requests.newestFailureIn(this.health.getPause(id));
		if (
			info.errorKind === "rate_limit" &&
			info.retryAfterMs !== undefined &&
			Number.isFinite(info.retryAfterMs) &&
			!this.isOthersTrial(id, state) &&
			!(state.status === "backoff" && state.reset_backed)
		) {
			this.health.addReset(id, info.retryAfterMs);
		}
		if (newest !== undefined) {
			this.requests.noteFailure(this.health.getPause(id), Math.max(newest, this.order));
		}
	}

	recordRouteSuccess(id: string): void {
		if (!this.isCurrent(id)) {
			this.releaseRouteTrial(id);
			return;
		}
		const state = this.health.getState(id);
		if (state.status === "healthy" || this.isOthersTrial(id, state)) return;
		const pause = this.health.getPause(id);
		const newestFailure = this.requests.newestFailureIn(pause);
		const isNewer =
			newestFailure !== undefined &&
			newestFailure < this.order &&
			!(state.status === "backoff" && state.reset_backed);
		if (pause === this.startPauses.get(id) || isNewer) this.router.recordRouteSuccess(id);
	}

	/** Free the trial if this request still holds it. Safe to call on every exit. */
	releaseRouteTrial(id: string | null = this.trialKey): void {
		if (id !== null && id === this.trialKey && this.holdsTrial()) {
			this.router.releaseRouteTrial(id);
		}
	}

	/** Replace the credential this request was rejected with. See {@link AuthRefreshes.refresh}. */
	async refreshAuth(signal?: AbortSignal): Promise<boolean> {
		const backend = this.opts.backend;
		if (!backend) return false;
		return this.refreshes.refresh(backend, this.authRefreshesSeen, signal);
	}
}
