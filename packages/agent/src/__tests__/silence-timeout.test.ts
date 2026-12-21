import { describe, expect, it } from "bun:test";
import { SILENCE_HEARTBEAT_INTERVAL_MS, withSilenceTimeout } from "@bound/loop";

/**
 * Creates an async iterable that delays `delayMs` before each yield.
 */
async function* delayedIterable(delayMs: number, items: string[]): AsyncGenerator<string> {
	for (const item of items) {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		yield item;
	}
}

/**
 * Creates an async iterable that delays `firstDelayMs` before the first yield,
 * then `subsequentDelayMs` before subsequent yields.
 */
async function* splitDelayIterable(
	firstDelayMs: number,
	subsequentDelayMs: number,
	items: string[],
): AsyncGenerator<string> {
	for (let i = 0; i < items.length; i++) {
		const delay = i === 0 ? firstDelayMs : subsequentDelayMs;
		await new Promise((resolve) => setTimeout(resolve, delay));
		yield items[i];
	}
}

/**
 * Source whose i-th item is released only after `gates[i]` heartbeats have
 * fired. The test then observes heartbeats by construction instead of by
 * sampling wall-clock time: on a starved runner `setInterval` does not catch
 * up on missed ticks, so a fixed-delay source can resolve after a single tick.
 */
function heartbeatGatedSource(
	items: string[],
	gates: number[],
	opts: { throwFromHeartbeat?: boolean } = {},
) {
	let count = 0;
	let wake: (() => void) | null = null;
	const onHeartbeat = () => {
		count++;
		wake?.();
		if (opts.throwFromHeartbeat) throw new Error("heartbeat callback exploded");
	};
	async function* source(): AsyncGenerator<string> {
		for (let i = 0; i < items.length; i++) {
			while (count < gates[i]) {
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
				wake = null;
			}
			yield items[i];
		}
	}
	return { source: source(), onHeartbeat, heartbeats: () => count };
}

describe("withSilenceTimeout", () => {
	it("should pass through items from source iterable", async () => {
		const source = delayedIterable(10, ["a", "b", "c"]);
		const result: string[] = [];
		for await (const item of withSilenceTimeout(source, 1000)) {
			result.push(item);
		}
		expect(result).toEqual(["a", "b", "c"]);
	});

	it("should throw silence timeout when no chunk arrives within timeoutMs", async () => {
		const source = delayedIterable(200, ["a"]);
		const result: string[] = [];
		try {
			for await (const item of withSilenceTimeout(source, 50)) {
				result.push(item);
			}
			expect(true).toBe(false);
		} catch (err) {
			expect((err as Error).message).toContain("silence timeout");
		}
		expect(result).toEqual([]);
	});

	it("should timeout on mid-stream silence", async () => {
		// First chunk at 10ms (within 100ms timeout). Second chunk at 200ms (exceeds 100ms).
		const source = splitDelayIterable(10, 200, ["first", "second"]);
		const result: string[] = [];
		try {
			for await (const item of withSilenceTimeout(source, 100)) {
				result.push(item);
			}
			expect(true).toBe(false);
		} catch (err) {
			expect((err as Error).message).toContain("silence timeout");
		}
		expect(result).toEqual(["first"]);
	});

	it("heartbeat resets the timer so subsequent data arrives", async () => {
		async function* heartbeatThenData(): AsyncGenerator<string> {
			await new Promise((resolve) => setTimeout(resolve, 50));
			yield "heartbeat";
			await new Promise((resolve) => setTimeout(resolve, 50));
			yield "real-data";
		}

		const result: string[] = [];
		for await (const item of withSilenceTimeout(heartbeatThenData(), 100)) {
			result.push(item);
		}
		expect(result).toEqual(["heartbeat", "real-data"]);
	});

	describe("onHeartbeat callback", () => {
		it("fires onHeartbeat at the configured interval while waiting for next chunk", async () => {
			// The only chunk is released by the third heartbeat, so completing at
			// all proves the interval keeps firing while the iterator is parked.
			// The silence timeout is the failure ceiling, not a timing window.
			const { source, onHeartbeat, heartbeats } = heartbeatGatedSource(["only-chunk"], [3]);
			const result: string[] = [];

			for await (const item of withSilenceTimeout(source, 10_000, onHeartbeat, 30)) {
				result.push(item);
			}

			expect(result).toEqual(["only-chunk"]);
			expect(heartbeats()).toBe(3);
		});

		it("does not fire onHeartbeat when chunks arrive faster than the interval", async () => {
			// Chunks every 5ms, heartbeat interval 100ms — no heartbeat should fire
			// because each chunk resets the interval before it elapses.
			const source = delayedIterable(5, ["a", "b", "c", "d", "e"]);
			let heartbeatCount = 0;
			const result: string[] = [];

			for await (const item of withSilenceTimeout(
				source,
				500,
				() => {
					heartbeatCount++;
				},
				100,
			)) {
				result.push(item);
			}

			expect(result).toEqual(["a", "b", "c", "d", "e"]);
			expect(heartbeatCount).toBe(0);
		});

		it("still throws silence timeout even when onHeartbeat is provided", async () => {
			// onHeartbeat firing MUST NOT reset the timeout itself — it's a passive
			// observer. The timeout is the actual timeout.
			const source = delayedIterable(500, ["never-arrives-in-time"]);
			let heartbeatCount = 0;

			try {
				for await (const _ of withSilenceTimeout(
					source,
					100,
					() => {
						heartbeatCount++;
					},
					20,
				)) {
					// unreachable
				}
				expect(true).toBe(false);
			} catch (err) {
				expect((err as Error).message).toContain("silence timeout");
			}
			// Some heartbeats should have fired before the timeout tripped.
			expect(heartbeatCount).toBeGreaterThanOrEqual(1);
		});

		it("swallows exceptions thrown from onHeartbeat without breaking the stream", async () => {
			// Each chunk waits on a heartbeat that throws, so the stream only
			// completes if the thrown callbacks were swallowed and the interval
			// kept running across both waits.
			const { source, onHeartbeat, heartbeats } = heartbeatGatedSource(["a", "b"], [1, 2], {
				throwFromHeartbeat: true,
			});
			const result: string[] = [];

			for await (const item of withSilenceTimeout(source, 10_000, onHeartbeat, 20)) {
				result.push(item);
			}

			expect(result).toEqual(["a", "b"]);
			expect(heartbeats()).toBe(2);
		});

		it("clears the heartbeat interval after the stream completes", async () => {
			// After the stream finishes, no further heartbeats should fire.
			const source = delayedIterable(20, ["a"]);
			let heartbeatCount = 0;

			for await (const _ of withSilenceTimeout(
				source,
				200,
				() => {
					heartbeatCount++;
				},
				10,
			)) {
				// drain
			}

			const countAtEnd = heartbeatCount;
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(heartbeatCount).toBe(countAtEnd);
		});

		it("clears the heartbeat interval after a timeout rejection", async () => {
			// After the timeout trips, no further heartbeats should fire.
			const source = delayedIterable(500, ["never"]);
			let heartbeatCount = 0;

			try {
				for await (const _ of withSilenceTimeout(
					source,
					50,
					() => {
						heartbeatCount++;
					},
					10,
				)) {
					// unreachable
				}
			} catch {
				// expected
			}

			const countAtRejection = heartbeatCount;
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(heartbeatCount).toBe(countAtRejection);
		});

		it("exports SILENCE_HEARTBEAT_INTERVAL_MS as a sensible default", () => {
			// Lock in the default as part of the public contract — tests and
			// upstream code may rely on this constant being reasonable for
			// production inactivity timers (outer timer is 35 min, inner silence
			// timeout is 10 min; heartbeat must be well below both).
			expect(SILENCE_HEARTBEAT_INTERVAL_MS).toBeGreaterThan(1000);
			expect(SILENCE_HEARTBEAT_INTERVAL_MS).toBeLessThan(60_000);
		});
	});

	// AC.12 — finalization forwarding. Consumer early-break must cancel the
	// wrapped inner stream so the driver's own finally (e.g. semaphore release)
	// fires. Also covers the idempotency / no-hang properties.
	describe("finalization forwarding to inner iterator", () => {
		function sentinelSource(opts?: { returnThrowsOnSecondCall?: boolean }) {
			const state = { returnCalls: 0, itemsYielded: 0 };
			let returnCalls = 0;
			const source: AsyncIterable<string> = {
				[Symbol.asyncIterator]() {
					let i = 0;
					const items = ["a", "b", "c"];
					return {
						async next(): Promise<IteratorResult<string>> {
							if (i >= items.length) return { done: true, value: undefined };
							const value = items[i++];
							state.itemsYielded++;
							return { done: false, value };
						},
						async return(value?: unknown): Promise<IteratorResult<string>> {
							returnCalls++;
							state.returnCalls = returnCalls;
							if (opts?.returnThrowsOnSecondCall && returnCalls >= 2) {
								throw new Error("return called twice");
							}
							return { done: true, value: value as string };
						},
					};
				},
			};
			return { source, state };
		}

		it("forwards return() to the inner iterator on consumer early-break", async () => {
			const { source, state } = sentinelSource();
			for await (const _ of withSilenceTimeout(source, 1000)) {
				break; // consumer early-break after the first chunk
			}
			expect(state.returnCalls).toBe(1);
		});

		it("calls return() at most once on normal completion and yields all items without hanging", async () => {
			const { source, state } = sentinelSource();
			const collected: string[] = [];
			for await (const item of withSilenceTimeout(source, 1000)) {
				collected.push(item);
			}
			expect(collected).toEqual(["a", "b", "c"]);
			// Normal completion finalizes via result.done — the finally must NOT
			// double-invoke return().
			expect(state.returnCalls).toBeLessThanOrEqual(1);
		});

		it("does not surface an error when the inner return() throws on a second invocation (idempotent-safe)", async () => {
			const { source } = sentinelSource({ returnThrowsOnSecondCall: true });
			// Break to trigger the forward; the forward catches any throw. A
			// second return() (were it to happen) throws, but must not surface.
			await expect(
				(async () => {
					for await (const _ of withSilenceTimeout(source, 1000)) {
						break;
					}
				})(),
			).resolves.toBeUndefined();
		});
	});
});
