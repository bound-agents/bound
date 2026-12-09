import { describe, expect, it } from "bun:test";
import { createFrameClock, type FrameClockTimers } from "../tui/util/frame-clock";
import {
	createLiveStdoutCoalescer,
	LIVE_TAIL_MAX_CHARS,
	type LiveStdoutUpdate,
	LiveTailBuffer,
} from "../tui/util/live-tail";

/** Manually stepped timers: `fire()` runs the armed interval once. */
function manualTimers() {
	let armed: (() => void) | null = null;
	let starts = 0;
	const timers: FrameClockTimers = {
		setInterval: (fn) => {
			armed = fn;
			starts += 1;
			return starts;
		},
		clearInterval: () => {
			armed = null;
		},
	};
	return {
		timers,
		fire: () => armed?.(),
		get armed() {
			return armed !== null;
		},
		get starts() {
			return starts;
		},
	};
}

describe("createFrameClock (#535)", () => {
	it("runs only while subscribed or requested, and stops when idle", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		expect(t.armed).toBe(false);
		const seen: number[] = [];
		const off = clock.subscribe((f) => seen.push(f));
		expect(t.armed).toBe(true);
		t.fire();
		t.fire();
		expect(seen).toEqual([1, 2]);
		off();
		expect(t.armed).toBe(false);
	});

	it("dedupes requests per frame and runs tasks before subscribers", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		const order: string[] = [];
		const task = () => order.push("task");
		for (let i = 0; i < 100; i++) clock.request(task);
		const off = clock.subscribe(() => order.push("listener"));
		t.fire();
		expect(order).toEqual(["task", "listener"]);
		t.fire();
		expect(order).toEqual(["task", "listener", "listener"]);
		off();
	});

	it("a lone request arms the clock for exactly one frame", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		let runs = 0;
		clock.request(() => runs++);
		expect(t.armed).toBe(true);
		t.fire();
		expect(runs).toBe(1);
		expect(t.armed).toBe(false);
	});

	it("cancel drops a pending request and disarms an otherwise idle clock", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		let runs = 0;
		const task = () => runs++;
		clock.request(task);
		clock.cancel(task);
		expect(t.armed).toBe(false);
		t.fire();
		expect(runs).toBe(0);
	});

	it("shares one frame index across every subscriber", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		const a: number[] = [];
		const b: number[] = [];
		const offA = clock.subscribe((f) => a.push(f));
		t.fire();
		const offB = clock.subscribe((f) => b.push(f));
		t.fire();
		expect(a).toEqual([1, 2]);
		expect(b).toEqual([2]);
		expect(t.starts).toBe(1);
		offA();
		offB();
	});
});

describe("LiveTailBuffer (#535)", () => {
	it("keeps everything under the cap", () => {
		const buf = new LiveTailBuffer(100);
		buf.append("a\n");
		buf.append("b\n");
		expect(buf.text()).toBe("a\nb\n");
		expect(buf.seq).toBe(2);
		expect(buf.truncated).toBe(false);
	});

	it("bounds the tail at the cap, aligned to a line start", () => {
		const buf = new LiveTailBuffer(64);
		for (let i = 0; i < 1000; i++) buf.append(`line ${i}\n`);
		const text = buf.text();
		expect(text.length).toBeLessThanOrEqual(64);
		expect(text.endsWith("line 999\n")).toBe(true);
		expect(text.startsWith("line ")).toBe(true);
		expect(buf.truncated).toBe(true);
		expect(buf.totalChars).toBeGreaterThan(64 * 10);
	});

	it("keeps the raw tail of a single line longer than the cap", () => {
		const buf = new LiveTailBuffer(10);
		buf.append("x".repeat(25));
		buf.append("yz");
		expect(buf.text()).toBe(`${"x".repeat(8)}yz`);
	});

	it("never retains more than 2× the cap internally across megabytes of output", () => {
		const buf = new LiveTailBuffer();
		const chunk = `${"0123456789".repeat(40)}\n`;
		for (let i = 0; i < 5_000; i++) buf.append(chunk);
		expect(buf.totalChars).toBe(chunk.length * 5_000);
		expect(buf.text().length).toBeLessThanOrEqual(LIVE_TAIL_MAX_CHARS);
		expect(buf.seq).toBe(5_000);
	});
});

describe("createLiveStdoutCoalescer (#535)", () => {
	it("collapses a burst of chunks into one flush per frame", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		const flushes: Array<ReadonlyMap<string, LiveStdoutUpdate>> = [];
		const c = createLiveStdoutCoalescer(clock, (u) => flushes.push(u), 1024);
		for (let i = 0; i < 500; i++) c.append("call-1", `chunk ${i}\n`);
		c.append("call-2", "other\n");
		expect(flushes).toHaveLength(0);
		t.fire();
		expect(flushes).toHaveLength(1);
		const first = flushes[0];
		expect([...first.keys()].sort()).toEqual(["call-1", "call-2"]);
		expect(first.get("call-1")?.seq).toBe(500);
		expect(first.get("call-1")?.stdout.endsWith("chunk 499\n")).toBe(true);
		expect((first.get("call-1")?.stdout.length ?? 0) <= 1024).toBe(true);
		// Nothing new → no flush and the clock disarms.
		t.fire();
		expect(flushes).toHaveLength(1);
		expect(t.armed).toBe(false);
		c.append("call-1", "more\n");
		t.fire();
		expect(flushes).toHaveLength(2);
		expect([...flushes[1].keys()]).toEqual(["call-1"]);
	});

	it("drop discards a finished call's pending update", () => {
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		const flushes: Array<ReadonlyMap<string, LiveStdoutUpdate>> = [];
		const c = createLiveStdoutCoalescer(clock, (u) => flushes.push(u));
		c.append("call-1", "x");
		c.drop("call-1");
		expect(t.armed).toBe(false);
		t.fire();
		expect(flushes).toHaveLength(0);
	});
});
