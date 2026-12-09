import { describe, expect, it } from "bun:test";
import { DEFAULT_DRAIN_TIMEOUT_MS } from "@bound/shared";
import { type DrainSources, drainNode, resolveDrainTimeoutMs } from "../drain";

function fakeClock() {
	let t = 0;
	return {
		now: () => t,
		sleep: async (ms: number) => {
			t += ms;
		},
	};
}

function sources(counts: { turns: number; tasks: number; relay: number }) {
	const calls: string[] = [];
	const src: DrainSources = {
		pauseIntake: () => calls.push("pause"),
		inFlight: () => ({ ...counts }),
	};
	return { src, calls, counts };
}

describe("drainNode (#530)", () => {
	it("pauses intake first and returns at once when nothing is in flight", async () => {
		const clock = fakeClock();
		const { src, calls } = sources({ turns: 0, tasks: 0, relay: 0 });
		const outcome = await drainNode(src, { timeoutMs: 1_000, ...clock });
		expect(calls).toEqual(["pause"]);
		expect(outcome).toMatchObject({ drained: true, aborted: false, elapsedMs: 0 });
	});

	it("waits until in-flight turns, tasks, and relay work settle", async () => {
		const clock = fakeClock();
		const state = sources({ turns: 1, tasks: 1, relay: 1 });
		const settleAt = new Map([
			[300, () => (state.counts.turns = 0)],
			[500, () => (state.counts.tasks = 0)],
			[700, () => (state.counts.relay = 0)],
		]);
		const sleep = async (ms: number) => {
			await clock.sleep(ms);
			settleAt.get(clock.now())?.();
		};
		const outcome = await drainNode(state.src, {
			timeoutMs: 10_000,
			pollMs: 100,
			now: clock.now,
			sleep,
		});
		expect(outcome.drained).toBe(true);
		expect(outcome.elapsedMs).toBe(700);
		expect(outcome.remaining).toEqual({ turns: 0, tasks: 0, relay: 0 });
	});

	it("gives up at the drain timeout and reports what is still running", async () => {
		const clock = fakeClock();
		const { src } = sources({ turns: 2, tasks: 0, relay: 1 });
		const logs: string[] = [];
		const outcome = await drainNode(src, {
			timeoutMs: 1_000,
			pollMs: 250,
			...clock,
			log: (m) => logs.push(m),
		});
		expect(outcome.drained).toBe(false);
		expect(outcome.elapsedMs).toBe(1_000);
		expect(outcome.remaining).toEqual({ turns: 2, tasks: 0, relay: 1 });
		expect(logs.some((m) => m.includes("timed out"))).toBe(true);
	});

	it("skips the wait when the timeout is 0", async () => {
		const clock = fakeClock();
		const { src, calls } = sources({ turns: 1, tasks: 0, relay: 0 });
		const outcome = await drainNode(src, { timeoutMs: 0, ...clock });
		expect(calls).toEqual(["pause"]);
		expect(outcome.drained).toBe(false);
		expect(outcome.elapsedMs).toBe(0);
	});

	it("stops waiting when the abort signal fires", async () => {
		const clock = fakeClock();
		const { src } = sources({ turns: 1, tasks: 0, relay: 0 });
		const controller = new AbortController();
		const sleep = async (ms: number) => {
			await clock.sleep(ms);
			if (clock.now() >= 200) controller.abort();
		};
		const outcome = await drainNode(src, {
			timeoutMs: 10_000,
			pollMs: 100,
			now: clock.now,
			sleep,
			signal: controller.signal,
		});
		expect(outcome).toMatchObject({ drained: false, aborted: true, elapsedMs: 200 });
	});
});

describe("resolveDrainTimeoutMs", () => {
	it("defaults when the service section is absent or invalid", () => {
		expect(resolveDrainTimeoutMs({})).toBe(DEFAULT_DRAIN_TIMEOUT_MS);
		expect(
			resolveDrainTimeoutMs({
				service: { ok: false, error: { filename: "service.json", message: "bad" } },
			} as never),
		).toBe(DEFAULT_DRAIN_TIMEOUT_MS);
	});

	it("reads service.drain_timeout_ms", () => {
		expect(
			resolveDrainTimeoutMs({ service: { ok: true, value: { drain_timeout_ms: 5_000 } } }),
		).toBe(5_000);
	});
});
