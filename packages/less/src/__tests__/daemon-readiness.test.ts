import { describe, expect, it, mock } from "bun:test";
import {
	classifyProbeError,
	classifyProbeResponse,
	DaemonWaitError,
	type DaemonWaitStatus,
	PROBE_BACKOFF_INITIAL_MS,
	PROBE_BACKOFF_MAX_MS,
	probeDaemonStatus,
	validateDaemonUrl,
	waitForDaemon,
} from "../session/daemon-readiness";

const URL_OK = "http://localhost:3001";

function errWithCode(code: string, name = "TypeError"): Error {
	const e = new Error(`${code}: boom`);
	e.name = name;
	(e as Error & { code: string }).code = code;
	return e;
}

type Step = number | Error;

/** Deterministic harness: virtual monotonic clock advanced by sleeps. */
function harness(steps: Step[], connectResults: boolean[] = [true]) {
	let t = 0;
	const sleeps: number[] = [];
	const statuses: DaemonWaitStatus[] = [];
	const urls: string[] = [];
	const fetchImpl = mock(async (url: string) => {
		urls.push(url);
		const step = steps.length > 1 ? steps.shift() : steps[0];
		if (step instanceof Error) throw step;
		return new Response("{}", { status: step as number });
	});
	const client = {
		connect: mock(async () => {
			const ok = connectResults.length > 1 ? connectResults.shift() : connectResults[0];
			if (!ok) throw new Error("WebSocket connection failed");
		}),
		disconnect: mock(() => {}),
	};
	return {
		client,
		fetchImpl,
		sleeps,
		statuses,
		urls,
		opts: {
			url: URL_OK,
			client,
			fetch: fetchImpl,
			now: () => t,
			sleep: async (ms: number) => {
				sleeps.push(ms);
				t += ms;
			},
			onStatus: (s: DaemonWaitStatus) => statuses.push(s),
		},
	};
}

describe("daemon readiness classification", () => {
	it("holds on refused/reset/EAI_AGAIN/timeouts", () => {
		expect(classifyProbeError(errWithCode("ECONNREFUSED"))).toEqual({
			kind: "transient",
			status: "connection refused",
		});
		expect(classifyProbeError(errWithCode("ECONNRESET")).kind).toBe("transient");
		expect(classifyProbeError(errWithCode("EAI_AGAIN")).kind).toBe("transient");
		const timeout = new Error("The operation timed out.");
		timeout.name = "TimeoutError";
		expect(classifyProbeError(timeout)).toEqual({ kind: "transient", status: "timed out" });
	});

	it("fails fast on TLS and unknown network errors", () => {
		const tls = classifyProbeError(errWithCode("DEPTH_ZERO_SELF_SIGNED_CERT"));
		expect(tls.kind).toBe("fatal");
		expect(classifyProbeError(errWithCode("ENOTFOUND")).kind).toBe("fatal");
	});

	it("maps HTTP statuses", () => {
		expect(classifyProbeResponse(200)).toEqual({ kind: "ready" });
		for (const s of [502, 503, 504]) {
			expect(classifyProbeResponse(s)).toEqual({ kind: "transient", status: `HTTP ${s}` });
		}
		for (const s of [401, 403, 404, 500]) expect(classifyProbeResponse(s).kind).toBe("fatal");
	});

	it("rejects malformed and non-http URLs", () => {
		expect(() => validateDaemonUrl("not a url")).toThrow(DaemonWaitError);
		expect(() => validateDaemonUrl("ftp://x")).toThrow(/expected http/);
		expect(validateDaemonUrl(URL_OK).host).toBe("localhost:3001");
	});

	it("probeDaemonStatus hits /api/status and classifies a hung request as a timeout", async () => {
		const seen: string[] = [];
		const hanging = (url: string, init?: RequestInit) => {
			seen.push(url);
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			});
		};
		const outcome = await probeDaemonStatus(`${URL_OK}/`, { timeoutMs: 20, fetch: hanging });
		expect(seen).toEqual([`${URL_OK}/api/status`]);
		expect(outcome).toEqual({ kind: "transient", status: "timed out" });
	});
});

describe("waitForDaemon", () => {
	it("connects immediately when the first probe answers 200", async () => {
		const h = harness([200]);
		await waitForDaemon(h.opts);
		expect(h.fetchImpl).toHaveBeenCalledTimes(1);
		expect(h.client.connect).toHaveBeenCalledTimes(1);
		expect(h.sleeps).toEqual([]);
		expect(h.statuses.map((s) => s.phase)).toEqual(["connecting"]);
	});

	it("holds through refused connections and 503s with capped exponential backoff", async () => {
		const steps: Step[] = [
			errWithCode("ECONNREFUSED"),
			errWithCode("ECONNREFUSED"),
			503,
			503,
			503,
			503,
			200,
		];
		const h = harness(steps);
		await waitForDaemon(h.opts);
		expect(h.sleeps).toEqual([250, 500, 1000, 2000, 2000, 2000]);
		expect(h.sleeps[0]).toBe(PROBE_BACKOFF_INITIAL_MS);
		expect(Math.max(...h.sleeps)).toBe(PROBE_BACKOFF_MAX_MS);
		const waiting = h.statuses.filter((s) => s.phase === "waiting");
		expect(waiting[0]).toMatchObject({ lastStatus: "connection refused" });
		expect(waiting.at(-1)).toMatchObject({ lastStatus: "HTTP 503" });
		expect(h.client.connect).toHaveBeenCalledTimes(1);
	});

	it("fails fast on 401/403/404 without retrying", async () => {
		for (const status of [401, 403, 404]) {
			const h = harness([status]);
			const err = await waitForDaemon(h.opts).catch((e) => e);
			expect(err).toBeInstanceOf(DaemonWaitError);
			expect((err as DaemonWaitError).failure).toBe("fatal");
			expect((err as Error).message).toContain(`HTTP ${status}`);
			expect(h.fetchImpl).toHaveBeenCalledTimes(1);
			expect(h.client.connect).not.toHaveBeenCalled();
		}
	});

	it("fails fast on TLS errors and malformed URLs", async () => {
		const h = harness([errWithCode("CERT_HAS_EXPIRED")]);
		const err = (await waitForDaemon(h.opts).catch((e) => e)) as DaemonWaitError;
		expect(err.failure).toBe("fatal");
		expect(err.message).toContain("CERT_HAS_EXPIRED");

		const bad = harness([200]);
		const err2 = (await waitForDaemon({ ...bad.opts, url: "::nope" }).catch(
			(e) => e,
		)) as DaemonWaitError;
		expect(err2.failure).toBe("fatal");
		expect(bad.fetchImpl).not.toHaveBeenCalled();
	});

	it("times out after the window with the last transient status", async () => {
		const h = harness([errWithCode("ECONNREFUSED")]);
		const err = (await waitForDaemon({ ...h.opts, windowMs: 10_000 }).catch(
			(e) => e,
		)) as DaemonWaitError;
		expect(err.failure).toBe("timeout");
		expect(err.lastStatus).toBe("connection refused");
		expect(err.message).toContain("10s");
		expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(10_000);
	});

	it("defaults to a 2 minute window", async () => {
		const h = harness([503]);
		const err = (await waitForDaemon(h.opts).catch((e) => e)) as DaemonWaitError;
		expect(err.failure).toBe("timeout");
		expect(err.message).toContain("2m");
		expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(120_000);
	});

	it("re-probes after the WebSocket closes before opening, disconnecting the half-open client", async () => {
		const h = harness([200], [false, true]);
		await waitForDaemon(h.opts);
		expect(h.client.connect).toHaveBeenCalledTimes(2);
		expect(h.client.disconnect).toHaveBeenCalledTimes(1);
		expect(h.statuses.find((s) => s.phase === "waiting")).toMatchObject({
			lastStatus: "WebSocket closed before open",
		});
	});

	it("assumeReady skips the first probe; startedAt charges prior time to the window", async () => {
		const h = harness([200]);
		await waitForDaemon({ ...h.opts, assumeReady: true });
		expect(h.fetchImpl).not.toHaveBeenCalled();
		expect(h.client.connect).toHaveBeenCalledTimes(1);

		const late = harness([503]);
		const err = (await waitForDaemon({ ...late.opts, startedAt: -119_000 }).catch(
			(e) => e,
		)) as DaemonWaitError;
		expect(err.failure).toBe("timeout");
		expect(late.sleeps.reduce((a, b) => a + b, 0)).toBe(1_000);
	});

	it("cancels via AbortSignal while holding", async () => {
		const controller = new AbortController();
		const h = harness([errWithCode("ECONNREFUSED")]);
		const err = (await waitForDaemon({
			...h.opts,
			signal: controller.signal,
			sleep: async () => {
				controller.abort();
			},
		}).catch((e) => e)) as DaemonWaitError;
		expect(err.failure).toBe("cancelled");
		expect(h.client.connect).not.toHaveBeenCalled();
	});

	it("cancels a pending WebSocket connect", async () => {
		const controller = new AbortController();
		const client = {
			connect: mock(() => new Promise<void>(() => {})),
			disconnect: mock(() => {}),
		};
		const pending = waitForDaemon({
			url: URL_OK,
			client,
			fetch: async () => new Response("{}", { status: 200 }),
			signal: controller.signal,
		});
		await Bun.sleep(5);
		controller.abort();
		const err = (await pending.catch((e) => e)) as DaemonWaitError;
		expect(err.failure).toBe("cancelled");
	});
});
