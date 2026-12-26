import { expect, test } from "bun:test";
import { SLOW_PHASE_MS, timed } from "./stall-trace.js";

function fakeHost() {
	const lines: string[] = [];
	const ticks = new Set<() => void>();
	let now = 0;
	let cpu = 0;
	return {
		lines,
		ticks,
		/** Time passes without the event loop turning. */
		block(ms: number, cpuMs = 0) {
			now += ms;
			cpu += cpuMs;
		},
		/** Time passes with the event loop turning every 100 ms. */
		idle(ms: number) {
			for (let elapsed = 0; elapsed < ms; elapsed += 100) {
				now += 100;
				for (const tick of [...ticks]) tick();
			}
		},
		now: () => now,
		cpuMs: () => cpu,
		repeat(tick: () => void) {
			ticks.add(tick);
			return () => ticks.delete(tick);
		},
		log: (line: string) => lines.push(line),
	};
}

test("a synchronous stall names its phase and the CPU time it used", () => {
	const host = fakeHost();
	expect(
		timed(
			"open hub",
			() => {
				host.block(7_000, 40);
				return "db";
			},
			host,
		),
	).toBe("db");
	expect(host.lines).toEqual(["[stall] open hub took 7000 ms (loop blocked 7000 ms, cpu 40 ms)"]);
});

test("a slow wait with a live event loop is distinguishable from a blocked one", async () => {
	const host = fakeHost();
	const waiting = Promise.withResolvers<void>();
	const slow = timed("reply", () => waiting.promise, host);
	host.idle(4_000);
	waiting.resolve();
	await slow;
	const blocked = Promise.withResolvers<void>();
	const stalled = timed("verify", () => blocked.promise, host);
	host.idle(500);
	host.block(6_000);
	blocked.resolve();
	await stalled;
	expect(host.lines).toEqual([
		"[stall] reply still running after 3000 ms (loop blocked 100 ms, cpu 0 ms)",
		"[stall] reply took 4000 ms (loop blocked 100 ms, cpu 0 ms)",
		"[stall] verify took 6500 ms (loop blocked 6000 ms, cpu 0 ms)",
	]);
	expect(host.ticks.size).toBe(0);
});

test("failures keep their error and still report", async () => {
	const host = fakeHost();
	expect(() =>
		timed(
			"sync",
			() => {
				host.block(SLOW_PHASE_MS);
				throw new Error("sync failure");
			},
			host,
		),
	).toThrow("sync failure");
	const pending = Promise.withResolvers<void>();
	const failed = timed("async", () => pending.promise, host).catch((error: Error) => error.message);
	host.block(SLOW_PHASE_MS);
	pending.reject(new Error("async failure"));
	expect(await failed).toBe("async failure");
	expect(host.lines).toHaveLength(2);
	expect(host.ticks.size).toBe(0);
});

test("healthy phases print nothing", async () => {
	const host = fakeHost();
	timed("open", () => host.block(SLOW_PHASE_MS - 1), host);
	await timed("verify", async () => host.idle(1_000), host);
	expect(host.lines).toEqual([]);
	expect(host.ticks.size).toBe(0);
});
