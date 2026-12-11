import { afterEach, describe, expect, it } from "bun:test";
import fc from "fast-check";
import {
	advanceStreamBoundary,
	createStreamSmoother,
	type StreamSmootherOptions,
	setStreamSmootherSegmenterForTest,
	snapToCodePointBoundary,
} from "../stream-smoother";

function manualClock(start = 1000) {
	let t = start;
	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

function smoother(options: Omit<StreamSmootherOptions, "now"> = {}) {
	const clock = manualClock();
	const s = createStreamSmoother({ ...options, now: clock.now });
	return { s, clock };
}

/** Whether `index` splits a surrogate pair in `text`. */
function splitsPair(text: string, index: number): boolean {
	if (index <= 0 || index >= text.length) return false;
	const hi = text.charCodeAt(index - 1);
	const lo = text.charCodeAt(index);
	return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

afterEach(() => setStreamSmootherSegmenterForTest(undefined));

describe("createStreamSmoother (#587)", () => {
	it("reveals nothing on push and a partial slice per frame", () => {
		const { s, clock } = smoother();
		s.push("x".repeat(200));
		expect(s.displayed).toBe("");
		expect(s.pending).toBe(200);
		clock.advance(16);
		expect(s.tick()).toBe(true);
		const first = s.displayed.length;
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(200);
		clock.advance(16);
		s.tick();
		expect(s.displayed.length).toBeGreaterThan(first);
		expect(s.target).toBe("x".repeat(200));
	});

	it("drains a burst completely in bounded time without new arrivals", () => {
		const { s, clock } = smoother({ maxLagMs: 400 });
		s.push("y".repeat(5000));
		let frames = 0;
		while (s.pending > 0 && frames < 100) {
			clock.advance(16);
			s.tick();
			frames += 1;
		}
		expect(s.pending).toBe(0);
		// 400ms lag bound at 16ms frames: ~25 frames, never seconds.
		expect(frames * 16).toBeLessThanOrEqual(420);
	});

	it("keeps lag bounded under sustained arrivals at any rate", () => {
		for (const charsPerFrame of [1, 10, 200, 2000]) {
			const { s, clock } = smoother({ maxLagMs: 300 });
			const pushedAt: number[] = [];
			let maxLag = 0;
			for (let f = 0; f < 200; f++) {
				s.push("z".repeat(charsPerFrame));
				pushedAt.push(clock.now());
				clock.advance(16);
				s.tick();
				// Oldest unrevealed character's arrival time.
				const oldest = pushedAt[Math.floor(s.displayed.length / charsPerFrame)];
				if (s.pending > 0 && oldest !== undefined) maxLag = Math.max(maxLag, clock.now() - oldest);
			}
			expect(maxLag).toBeLessThanOrEqual(300 + 16);
		}
	});

	it("adapts the reveal rate to the observed arrival rate", () => {
		const reveal = (charsPerFrame: number) => {
			const { s, clock } = smoother();
			let before = 0;
			for (let f = 0; f < 60; f++) {
				s.push("a".repeat(charsPerFrame));
				clock.advance(16);
				before = s.displayed.length;
				s.tick();
			}
			return s.displayed.length - before;
		};
		const slow = reveal(2);
		const fast = reveal(40);
		expect(fast).toBeGreaterThan(slow * 5);
	});

	it("never lets the backlog grow without bound when arrivals outpace frames", () => {
		const { s, clock } = smoother();
		const backlogs: number[] = [];
		for (let f = 0; f < 120; f++) {
			s.push("b".repeat(500));
			clock.advance(16);
			s.tick();
			backlogs.push(s.pending);
		}
		// Steady state: the backlog settles rather than climbing linearly.
		const late = backlogs.slice(-20);
		expect(Math.max(...late)).toBeLessThan(500 * 25);
		expect(Math.max(...late) - Math.min(...late)).toBeLessThan(500 * 5);
	});

	it("does not account for the idle gap before a new burst", () => {
		const { s, clock } = smoother();
		s.push("first");
		clock.advance(1000);
		s.tick();
		expect(s.pending).toBe(0);
		clock.advance(10_000);
		s.push("c".repeat(1000));
		clock.advance(16);
		s.tick();
		expect(s.pending).toBeGreaterThan(0);
	});

	it("flush reveals everything immediately and reports change once", () => {
		const { s, clock } = smoother();
		s.push("hello ");
		s.push("world");
		expect(s.flush()).toBe(true);
		expect(s.displayed).toBe("hello world");
		expect(s.pending).toBe(0);
		expect(s.flush()).toBe(false);
		clock.advance(16);
		expect(s.tick()).toBe(false);
	});

	it("reset drops received and revealed text (thread switch)", () => {
		const { s, clock } = smoother();
		s.push("thread one text");
		clock.advance(16);
		s.tick();
		s.reset();
		expect(s.target).toBe("");
		expect(s.displayed).toBe("");
		expect(s.pending).toBe(0);
		s.push("two");
		s.flush();
		expect(s.displayed).toBe("two");
	});

	it("reveals every push immediately when disabled", () => {
		const { s } = smoother({ enabled: false });
		expect(s.enabled).toBe(false);
		expect(s.push("abc")).toBe(true);
		expect(s.displayed).toBe("abc");
		expect(s.push("")).toBe(false);
		s.push("def");
		expect(s.displayed).toBe("abcdef");
	});

	it("never splits a surrogate pair, even when a delta splits one", () => {
		const { s, clock } = smoother();
		const emoji = "😀";
		s.push(`a${emoji[0]}`);
		for (let f = 0; f < 50; f++) {
			clock.advance(16);
			s.tick();
		}
		// The high surrogate waits for its partner.
		expect(s.displayed).toBe("a");
		s.push(`${emoji[1]}b`);
		clock.advance(16);
		s.tick();
		for (let f = 0; f < 50 && s.pending > 0; f++) {
			clock.advance(16);
			s.tick();
		}
		expect(s.displayed).toBe(`a${emoji}b`);
	});

	it("keeps ZWJ emoji sequences and combining marks whole", () => {
		const family = "👨‍👩‍👧‍👦";
		const accent = "e\u0301";
		const text = `${family}${accent}${family}`;
		for (let n = 0; n <= 3; n++) {
			const end = advanceStreamBoundary(text, 0, n, 0, true);
			expect([0, family.length, family.length + 2, text.length]).toContain(end);
		}
	});

	it("reveals terminal escape sequences whole and holds an unterminated one", () => {
		const red = "\u001b[31m";
		const text = `${red}R\u001b[0m`;
		expect(advanceStreamBoundary(text, 0, 1)).toBe(red.length + 1);
		expect(advanceStreamBoundary("a\u001b[3", 0, 5)).toBe(1);
		expect(advanceStreamBoundary("a\u001b[3", 0, 5, 0, true)).toBe(4);
		const osc = "\u001b]8;;https://example.test\u0007";
		expect(advanceStreamBoundary(`${osc}x`, 0, 1)).toBe(osc.length + 1);
	});

	it("falls back to code-point stepping without Intl.Segmenter", () => {
		setStreamSmootherSegmenterForTest(null);
		const text = "😀😀x";
		expect(advanceStreamBoundary(text, 0, 1)).toBe(2);
		expect(advanceStreamBoundary(text, 1, 1)).toBe(4);
		expect(advanceStreamBoundary(text, 0, 3)).toBe(5);
	});

	it("snapToCodePointBoundary moves off the middle of a pair", () => {
		expect(snapToCodePointBoundary("a😀", 2)).toBe(3);
		expect(snapToCodePointBoundary("a😀", 1)).toBe(1);
		expect(snapToCodePointBoundary("ab", 99)).toBe(2);
		expect(snapToCodePointBoundary("ab", -1)).toBe(0);
	});

	it("property: displayed is always a code-point-safe prefix and flush recovers the full text", () => {
		const piece = fc.oneof(
			fc.string({ unit: "grapheme", maxLength: 8 }),
			fc.constantFrom("😀", "👨‍👩‍👧", "e\u0301", "\u001b[1m", "\n", "**"),
		);
		fc.assert(
			fc.property(
				fc.array(fc.tuple(piece, fc.integer({ min: 0, max: 80 })), { maxLength: 40 }),
				fc.integer({ min: 0, max: 3 }),
				(steps, splitEvery) => {
					const { s, clock } = smoother();
					let all = "";
					for (const [p, wait] of steps) {
						// Optionally split deltas at arbitrary code units, as providers may.
						const cut = splitEvery > 0 && p.length > 1 ? 1 : p.length;
						s.push(p.slice(0, cut));
						s.push(p.slice(cut));
						all += p;
						clock.advance(wait);
						s.tick();
						expect(all.startsWith(s.displayed)).toBe(true);
						expect(splitsPair(all, s.displayed.length)).toBe(false);
					}
					s.flush();
					expect(s.displayed).toBe(all);
				},
			),
			{ numRuns: 200 },
		);
	});
});
