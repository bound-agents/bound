import { beforeEach, describe, expect, it } from "bun:test";
import { ModelRouter } from "../model-router";
import type { LLMBackend, StreamChunk } from "../types";

/** #1003: which results a request may count against its route. */

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};
const ROUTE = "route-a";
const DAY_MS = 86_400_000;
const FREE = { status: "half_open", trial_in_flight: false };
const BUSY = { status: "half_open", trial_in_flight: true };
const server = { errorKind: "server" } as const;
const dayLimit = { errorKind: "rate_limit", retryAfterMs: DAY_MS } as const;

class IdleBackend implements LLMBackend {
	async *chat(): AsyncGenerator<StreamChunk> {}
	capabilities() {
		return CAPS;
	}
}

let nowMs: number;
let router: ModelRouter;
beforeEach(() => {
	nowMs = 1_000_000_000;
	router = new ModelRouter(
		new Map([[ROUTE, new IdleBackend()]]),
		ROUTE,
		undefined,
		undefined,
		undefined,
		() => nowMs,
	);
});

const state = () => router.getRouteHealthState(ROUTE);
const open = (trialKey: string | null = null) =>
	router.openRouteRequest({
		keys: [ROUTE],
		trialKey,
		backend: router.getBackend(ROUTE),
	});
const claim = () => {
	expect(router.canTrialRoute(ROUTE, { coldOrNewThread: true, claim: true })).toBe(true);
	return open(ROUTE);
};
const expirePause = () => {
	nowMs += 30_000;
	expect(state()).toMatchObject(FREE);
};
const pauseThenExpire = () => {
	router.recordRouteFailure(ROUTE, server);
	expirePause();
};
/** Replace the backend as a refreshed lineup does, which keeps the route's health. */
const reregister = () => router.addDynamicBackend(ROUTE, new IdleBackend(), CAPS);

describe("a backend re-registered during a trial", () => {
	it.each([
		["success", (r: ReturnType<typeof open>) => r.recordRouteSuccess(ROUTE)],
		["failure", (r: ReturnType<typeof open>) => r.recordRouteFailure(ROUTE, server)],
		["abort", (r: ReturnType<typeof open>) => r.releaseRouteTrial()],
	])("frees the trial and counts nothing after a %s", (_name, settle) => {
		pauseThenExpire();
		const trial = claim();
		reregister();
		expect(trial.holdsTrial()).toBe(true);
		settle(trial);
		expect(state()).toMatchObject({ ...FREE, consecutive_failures: 1 });
	});

	it("does not free a trial claimed after the old one was freed", () => {
		pauseThenExpire();
		const old = claim();
		reregister();
		old.releaseRouteTrial();
		claim();
		old.recordRouteSuccess(ROUTE);
		old.recordRouteFailure(ROUTE, server);
		old.releaseRouteTrial();
		expect(state()).toMatchObject(BUSY);
	});
});

describe("a stated reset that arrives during a pause", () => {
	it("is added when the request was sent before the pause, and counts once", () => {
		const first = open();
		const second = open();
		first.recordRouteFailure(ROUTE, server);
		second.recordRouteFailure(ROUTE, dayLimit);
		expect(state()).toEqual({
			status: "backoff",
			consecutive_failures: 1,
			next_trial_at: nowMs + DAY_MS,
			last_error_kind: "rate_limit",
			reset_backed: true,
		});
	});

	it("is added when the request was sent during the pause", () => {
		router.recordRouteFailure(ROUTE, server);
		open().recordRouteFailure(ROUTE, dayLimit);
		expect(state()).toMatchObject({ reset_backed: true, next_trial_at: nowMs + DAY_MS });
	});

	it("never shortens the pause", () => {
		const late = open();
		router.recordRouteFailure(ROUTE, { errorKind: "model_unavailable" });
		const pause = state();
		late.recordRouteFailure(ROUTE, { errorKind: "rate_limit", retryAfterMs: 1_000 });
		expect(state()).toBe(pause);
	});

	it("does not replace a reset the pause already has", () => {
		const first = open();
		const second = open();
		first.recordRouteFailure(ROUTE, { errorKind: "rate_limit", retryAfterMs: 60_000 });
		const pause = state();
		second.recordRouteFailure(ROUTE, dayLimit);
		expect(state()).toBe(pause);
	});

	it("leaves another request's trial alone", () => {
		const late = open();
		pauseThenExpire();
		claim();
		late.recordRouteFailure(ROUTE, dayLimit);
		expect(state()).toMatchObject(BUSY);
	});
});

describe("a request that is sent again", () => {
	it("ends a pause whose failures were sent before the second call", () => {
		const request = open();
		open().recordRouteFailure(ROUTE, server);
		request.markSent();
		request.recordRouteSuccess(ROUTE);
		expect(state().status).toBe("healthy");
	});

	it("fails after a request sent between its two calls", () => {
		const request = open();
		const between = open();
		request.markSent();
		request.recordRouteFailure(ROUTE, server);
		between.recordRouteSuccess(ROUTE);
		expect(state().status).toBe("backoff");
	});

	it("keeps its own trial and never takes over another one", () => {
		pauseThenExpire();
		const trial = claim();
		trial.markSent();
		expect(trial.mayResend(ROUTE)).toBe(true);
		trial.releaseRouteTrial();
		claim();
		trial.markSent();
		expect(trial.mayResend(ROUTE)).toBe(false);
		trial.recordRouteSuccess(ROUTE);
		trial.releaseRouteTrial();
		expect(state()).toMatchObject(BUSY);
	});

	it("may not be sent after a newer pause or to a replaced backend", () => {
		const paused = open();
		router.recordRouteFailure(ROUTE, server);
		expect(paused.mayResend(ROUTE)).toBe(false);
		expirePause();
		const replaced = open();
		expect(replaced.mayResend(ROUTE)).toBe(true);
		reregister();
		expect(replaced.mayResend(ROUTE)).toBe(false);
	});

	describe("after a router reload (#1014)", () => {
		const REMOTE = "peer-a:p:m1";
		const remote = () => router.getRouteHealthState(REMOTE);
		const openRemote = (trialKey: string | null = null) =>
			router.openRouteRequest({ keys: [REMOTE], trialKey });
		const reload = () =>
			router.reload({
				default: "other",
				backends: [
					{
						id: "other",
						provider: "openai-compatible",
						model: "m2",
						baseUrl: "http://127.0.0.1:1/v1",
						apiKey: "test",
						contextWindow: 8000,
					},
				],
			});

		it("counts a failure only when its call was sent after the reload", () => {
			const before = openRemote();
			const again = openRemote();
			reload();
			before.recordRouteFailure(REMOTE, server);
			expect(remote().status).toBe("healthy");
			again.markSent();
			again.recordRouteFailure(REMOTE, server);
			expect(remote()).toMatchObject({ status: "backoff", consecutive_failures: 1 });
		});

		it("counts a success only when its call was sent after the reload", () => {
			const before = openRemote();
			const again = openRemote();
			reload();
			router.recordRouteFailure(REMOTE, server);
			before.recordRouteSuccess(REMOTE);
			expect(remote().status).toBe("backoff");
			again.markSent();
			again.recordRouteSuccess(REMOTE);
			expect(remote().status).toBe("healthy");
		});

		it("no longer holds the trial the reload discarded, and never takes another", () => {
			const makeFree = () => {
				router.recordRouteFailure(REMOTE, server);
				nowMs += 30_000;
				expect(remote()).toMatchObject(FREE);
			};
			const claimRemote = () =>
				expect(router.canTrialRoute(REMOTE, { coldOrNewThread: true, claim: true })).toBe(true);
			makeFree();
			claimRemote();
			const trial = openRemote(REMOTE);
			reload();
			makeFree();
			claimRemote();
			trial.markSent();
			expect(trial.holdsTrial()).toBe(false);
			trial.recordRouteFailure(REMOTE, server);
			trial.recordRouteSuccess(REMOTE);
			trial.releaseRouteTrial();
			expect(remote()).toMatchObject(BUSY);

			// With no other trial in the way it counts like any other call.
			router.releaseRouteTrial(REMOTE);
			trial.markSent();
			trial.recordRouteFailure(REMOTE, server);
			expect(remote()).toMatchObject({ status: "backoff", consecutive_failures: 2 });
		});
	});
});

describe("a success during or after a pause", () => {
	it("counts when the pause it was sent in expired meanwhile", () => {
		router.recordRouteFailure(ROUTE, server);
		const request = open();
		expirePause();
		request.recordRouteSuccess(ROUTE);
		expect(state().status).toBe("healthy");
	});

	it("does not end another request's trial after that pause expired", () => {
		router.recordRouteFailure(ROUTE, server);
		const request = open();
		expirePause();
		claim();
		request.recordRouteSuccess(ROUTE);
		expect(state()).toMatchObject(BUSY);
	});

	it("does not end the pause that followed the one it was sent in", () => {
		router.recordRouteFailure(ROUTE, server);
		const request = open();
		expirePause();
		claim().recordRouteFailure(ROUTE, server);
		request.recordRouteSuccess(ROUTE);
		expect(state()).toMatchObject({ status: "backoff", consecutive_failures: 2 });
	});

	it("ends the pause when it was sent after the request that failed", () => {
		const failing = open();
		const sibling = open();
		failing.recordRouteFailure(ROUTE, server);
		sibling.recordRouteSuccess(ROUTE);
		expect(state().status).toBe("healthy");
	});

	it("does not end the pause when it was sent before the request that failed", () => {
		const early = open();
		open().recordRouteFailure(ROUTE, server);
		early.recordRouteSuccess(ROUTE);
		expect(state().status).toBe("backoff");
	});

	it("does not end the pause when a request sent after it also failed", () => {
		const first = open();
		const middle = open();
		const last = open();
		first.recordRouteFailure(ROUTE, server);
		last.recordRouteFailure(ROUTE, server);
		middle.recordRouteSuccess(ROUTE);
		expect(state()).toMatchObject({ status: "backoff", consecutive_failures: 1 });
	});

	it("does not end a stated reset", () => {
		const limited = open();
		const sibling = open();
		limited.recordRouteFailure(ROUTE, dayLimit);
		sibling.recordRouteSuccess(ROUTE);
		expect(state()).toMatchObject({ reset_backed: true });
	});

	it("does not end a stated reset added to the pause it was sent in", () => {
		router.recordRouteFailure(ROUTE, server);
		const request = open();
		open().recordRouteFailure(ROUTE, dayLimit);
		request.recordRouteSuccess(ROUTE);
		expect(state()).toMatchObject({ reset_backed: true });
	});
});
