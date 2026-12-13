import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { InMemoryTurnStateStore } from "../turn-state-store";

describe("InMemoryTurnStateStore", () => {
	afterEach(() => {
		// Undo any faked clock from individual tests.
		setSystemTime();
	});

	describe("get / set / delete round-trips", () => {
		let store: InMemoryTurnStateStore<{ n: number }>;

		beforeEach(() => {
			store = new InMemoryTurnStateStore<{ n: number }>();
		});

		it("returns undefined for an unknown key", () => {
			expect(store.get("nope")).toBeUndefined();
		});

		it("returns the stored state after set", () => {
			store.set("t1", { n: 1 });
			expect(store.get("t1")).toEqual({ n: 1 });
		});

		it("overwrites an existing entry on a second set", () => {
			store.set("t1", { n: 1 });
			store.set("t1", { n: 2 });
			expect(store.get("t1")).toEqual({ n: 2 });
		});

		it("delete removes the entry", () => {
			store.set("t1", { n: 1 });
			store.delete("t1");
			expect(store.get("t1")).toBeUndefined();
		});

		it("delete of an absent key is a no-op", () => {
			expect(() => store.delete("ghost")).not.toThrow();
			expect(store.size()).toBe(0);
		});

		it("size reflects the number of live entries", () => {
			expect(store.size()).toBe(0);
			store.set("a", { n: 1 });
			store.set("b", { n: 2 });
			expect(store.size()).toBe(2);
			store.delete("a");
			expect(store.size()).toBe(1);
		});
	});

	describe("TTL-based lazy eviction on read", () => {
		it("returns the entry while inside the TTL window", () => {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			const store = new InMemoryTurnStateStore<string>(1000);
			store.set("t1", "warm");
			// advance 999ms — still inside the 1000ms TTL
			setSystemTime(new Date("2026-01-01T00:00:00.999Z"));
			expect(store.get("t1")).toBe("warm");
		});

		it("evicts (returns undefined) once the TTL has elapsed", () => {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			const store = new InMemoryTurnStateStore<string>(1000);
			store.set("t1", "cold");
			// advance 1001ms — past the 1000ms TTL
			setSystemTime(new Date("2026-01-01T00:00:01.001Z"));
			expect(store.get("t1")).toBeUndefined();
		});

		it("drops the evicted entry from the map so size shrinks after an expired read", () => {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			const store = new InMemoryTurnStateStore<string>(1000);
			store.set("t1", "cold");
			expect(store.size()).toBe(1);
			setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
			expect(store.get("t1")).toBeUndefined();
			// lazy eviction happened on read
			expect(store.size()).toBe(0);
		});

		it("uses the default 4-minute TTL when none is supplied", () => {
			setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			const store = new InMemoryTurnStateStore<string>();
			store.set("t1", "warm");
			// 3m59s — still warm under the 4m default
			setSystemTime(new Date("2026-01-01T00:03:59.000Z"));
			expect(store.get("t1")).toBe("warm");
			// 4m01s — evicted
			setSystemTime(new Date("2026-01-01T00:04:01.000Z"));
			expect(store.get("t1")).toBeUndefined();
		});
	});

	describe("eviction of keys that are never read again (#669)", () => {
		const TTL = 55 * 60 * 1000;

		function harness() {
			let now = 0;
			const pending: Array<{ fn: () => void; at: number; cancelled: boolean }> = [];
			const store = new InMemoryTurnStateStore<{ ctx: string }>(TTL, {
				now: () => now,
				schedule: (fn, delayMs) => {
					const job = { fn, at: now + delayMs, cancelled: false };
					pending.push(job);
					return {
						cancel: () => {
							job.cancelled = true;
						},
					};
				},
			});
			const advance = (ms: number, { runTimers = true } = {}) => {
				now += ms;
				if (!runTimers) return;
				for (;;) {
					const due = pending.find((j) => !j.cancelled && j.at <= now);
					if (!due) break;
					due.cancelled = true;
					due.fn();
				}
			};
			const armed = () => pending.filter((j) => !j.cancelled).length;
			return { store, advance, armed };
		}

		it("set reclaims expired untouched keys without reading them", () => {
			const { store, advance } = harness();
			for (let i = 0; i < 40; i++) store.set(`one-shot-${i}`, { ctx: `c${i}` });
			expect(store.size()).toBe(40);
			// Move the clock without firing the idle sweep so only the write path runs.
			advance(56 * 60 * 1000, { runTimers: false });
			expect(store.size()).toBe(40);
			store.set("fresh", { ctx: "new" });
			expect(store.size()).toBe(1);
			expect(store.get("fresh")).toEqual({ ctx: "new" });
		});

		it("idle sweep reclaims every expired entry with no further reads or writes", () => {
			const { store, advance, armed } = harness();
			for (let i = 0; i < 30; i++) store.set(`one-shot-${i}`, { ctx: `c${i}` });
			expect(armed()).toBe(1);
			advance(TTL);
			expect(store.size()).toBe(30);
			advance(1);
			expect(store.size()).toBe(0);
			expect(armed()).toBe(0);
		});

		it("refreshed keys survive while their stale neighbours are reclaimed", () => {
			const { store, advance } = harness();
			store.set("stale", { ctx: "s" });
			store.set("wakeup", { ctx: "w1" });
			advance(50 * 60 * 1000);
			// Tool wakeup rewrites the turn state for the same thread.
			store.set("wakeup", { ctx: "w2" });
			advance(10 * 60 * 1000);
			expect(store.get("stale")).toBeUndefined();
			expect(store.get("wakeup")).toEqual({ ctx: "w2" });
			expect(store.size()).toBe(1);
			advance(46 * 60 * 1000);
			expect(store.size()).toBe(0);
		});

		it("keeps a single sweep armed regardless of write volume", () => {
			const { store, armed } = harness();
			for (let i = 0; i < 100; i++) store.set(`t${i % 7}`, { ctx: String(i) });
			expect(armed()).toBe(1);
			for (let i = 0; i < 7; i++) store.delete(`t${i}`);
			expect(armed()).toBe(0);
		});
	});
});
