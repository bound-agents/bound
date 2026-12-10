import { describe, expect, it } from "bun:test";
import { createMcpConnectRetry } from "../mcp-retry";

/** Manual timer harness: records scheduled callbacks so tests fire them by hand. */
function fakeTimers() {
	let nextId = 1;
	const timers = new Map<number, { callback: () => void; delayMs: number }>();
	return {
		timers,
		setTimer: (callback: () => void, delayMs: number) => {
			const id = nextId++;
			timers.set(id, { callback, delayMs });
			return id as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer: (handle: ReturnType<typeof setTimeout>) => {
			timers.delete(handle as unknown as number);
		},
		/** Fire the single pending timer and return its delay. */
		fire(): number {
			expect(timers.size).toBe(1);
			const [[id, timer]] = [...timers];
			timers.delete(id);
			timer.callback();
			return timer.delayMs;
		},
	};
}

function setup() {
	const clock = fakeTimers();
	let requests = 0;
	const retry = createMcpConnectRetry({
		request: () => {
			requests++;
		},
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	return { clock, retry, requests: () => requests };
}

describe("createMcpConnectRetry", () => {
	it("retries failed connects with exponential backoff capped at 300s", () => {
		const { clock, retry, requests } = setup();
		const delays: number[] = [];
		for (let attempt = 0; attempt < 7; attempt++) {
			retry.recordOutcome(["github-bound"]);
			delays.push(clock.fire());
		}
		expect(delays).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
		expect(requests()).toBe(7);
	});

	it("keeps one pending retry when failures are reported before it fires", () => {
		const { clock, retry, requests } = setup();
		retry.recordOutcome(["a"]);
		retry.recordOutcome(["a", "b"]);
		expect(clock.timers.size).toBe(1);
		expect(retry.pendingDelayMs()).toBe(15_000);
		expect(clock.fire()).toBe(15_000);
		expect(requests()).toBe(1);
	});

	it("a clean reload cancels the pending retry and resets the backoff", () => {
		const { clock, retry, requests } = setup();
		retry.recordOutcome(["a"]);
		clock.fire();
		retry.recordOutcome(["a"]);
		expect(retry.pendingDelayMs()).toBe(30_000);

		retry.recordOutcome([]);
		expect(clock.timers.size).toBe(0);
		expect(retry.pendingDelayMs()).toBeNull();
		expect(requests()).toBe(1);

		retry.recordOutcome(["a"]);
		expect(retry.pendingDelayMs()).toBe(15_000);
	});

	it("stop cancels the pending retry and ignores later outcomes", () => {
		const { clock, retry, requests } = setup();
		retry.recordOutcome(["a"]);
		retry.stop();
		expect(clock.timers.size).toBe(0);
		retry.recordOutcome(["a"]);
		expect(clock.timers.size).toBe(0);
		expect(requests()).toBe(0);
	});

	it("a retry whose timer already fired after stop does not request a reload", () => {
		const clock = fakeTimers();
		let requests = 0;
		const retry = createMcpConnectRetry({
			request: () => {
				requests++;
			},
			setTimer: clock.setTimer,
			// A clearTimer that cannot cancel models a callback already queued.
			clearTimer: () => {},
		});
		retry.recordOutcome(["a"]);
		retry.stop();
		clock.fire();
		expect(requests).toBe(0);
	});

	it("unrefs real timers so a pending retry never pins process exit", () => {
		let unrefCalled = false;
		const retry = createMcpConnectRetry({
			request: () => {},
			setTimer: () =>
				({
					unref: () => {
						unrefCalled = true;
					},
				}) as unknown as ReturnType<typeof setTimeout>,
			clearTimer: () => {},
		});
		retry.recordOutcome(["a"]);
		expect(unrefCalled).toBe(true);
		retry.stop();
	});

	it("uses real timers by default and stop clears them", async () => {
		let requests = 0;
		const retry = createMcpConnectRetry({
			request: () => {
				requests++;
			},
			initialDelayMs: 5,
		});
		retry.recordOutcome(["a"]);
		retry.stop();
		await Bun.sleep(20);
		expect(requests).toBe(0);

		const live = createMcpConnectRetry({
			request: () => {
				requests++;
			},
			initialDelayMs: 5,
		});
		live.recordOutcome(["a"]);
		await Bun.sleep(30);
		expect(requests).toBe(1);
		live.stop();
	});
});
