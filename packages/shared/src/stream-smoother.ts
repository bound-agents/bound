/**
 * Presentation-layer smoothing for streamed model output (#587).
 *
 * Deltas arrive in bursts: a provider flushes a few tokens, pauses, flushes a
 * paragraph. Painting each burst the moment it lands makes the live preview
 * stutter. A {@link StreamSmoother} holds the received text as a target and
 * reveals it at display cadence, at a rate that tracks how fast text has been
 * arriving plus a catch-up term proportional to the unrevealed backlog.
 *
 * Guarantees:
 *
 * - Reveals stop only on grapheme boundaries (code-point boundaries where
 *   `Intl.Segmenter` is unavailable), so a surrogate pair, a combining mark,
 *   or a ZWJ emoji sequence is never split. A terminal escape sequence is
 *   revealed whole, and an incomplete trailing one waits for its terminator.
 * - Latency is bounded: any character received more than `maxLagMs` ago is
 *   shown on the next tick no matter what the rate model says.
 * - {@link StreamSmoother.flush} reveals everything synchronously, for stream
 *   end, tool-call start, the persisted message landing, a thread switch, or
 *   unmount. {@link StreamSmoother.reset} drops everything.
 * - With `enabled: false` every push is revealed immediately, for
 *   reduced-motion, non-TTY, and test environments.
 *
 * The smoother is pure state over an injectable clock; callers own the frame
 * loop (`requestAnimationFrame` in the web UI, the shared frame clock in the
 * TUI) and call {@link StreamSmoother.tick} while {@link StreamSmoother.pending}
 * is non-zero.
 */

export interface StreamSmootherOptions {
	/** Millisecond clock. Defaults to `performance.now()` (or `Date.now()`). */
	now?: () => number;
	/** Reveal every push immediately when false. Defaults to true. */
	enabled?: boolean;
	/** Upper bound on display latency for any received character. */
	maxLagMs?: number;
	/** Time constant over which the backlog drains on top of the arrival rate. */
	catchUpMs?: number;
	/** Window over which the arrival rate is measured. */
	rateWindowMs?: number;
	/** Reveal-rate floor while a backlog exists, in characters per second. */
	minCharsPerSecond?: number;
	/** Largest elapsed time one tick may account for (a paused tab or timer). */
	maxTickMs?: number;
}

export interface StreamSmoother {
	/** Everything received since the last reset. */
	readonly target: string;
	/** The revealed prefix of {@link target}. */
	readonly displayed: string;
	/** UTF-16 code units received but not yet revealed. */
	readonly pending: number;
	/** Whether smoothing is active (false: pushes reveal immediately). */
	readonly enabled: boolean;
	/** Append a delta. Returns whether {@link displayed} changed. */
	push(delta: string): boolean;
	/** Advance the reveal by the time elapsed since the last tick. Returns whether {@link displayed} changed. */
	tick(): boolean;
	/** Reveal everything received. Returns whether {@link displayed} changed. */
	flush(): boolean;
	/** Drop all received and revealed text. */
	reset(): void;
}

export const STREAM_SMOOTHER_DEFAULTS = {
	maxLagMs: 400,
	catchUpMs: 150,
	rateWindowMs: 600,
	minCharsPerSecond: 40,
	maxTickMs: 250,
} as const;

interface Arrival {
	/** Arrival time. */
	t: number;
	/** `target.length` after this delta was appended. */
	end: number;
	/** Delta length in code units. */
	n: number;
}

function defaultNow(): number {
	return typeof performance !== "undefined" && typeof performance.now === "function"
		? performance.now()
		: Date.now();
}

type GraphemeSegmenter = {
	segment(input: string): Iterable<{ segment: string; index: number }>;
};

let cachedSegmenter: GraphemeSegmenter | null | undefined;

function graphemeSegmenter(): GraphemeSegmenter | null {
	if (cachedSegmenter !== undefined) return cachedSegmenter;
	const Segmenter = (
		Intl as unknown as {
			Segmenter?: new (locale?: string, options?: { granularity: "grapheme" }) => GraphemeSegmenter;
		}
	).Segmenter;
	cachedSegmenter =
		typeof Segmenter === "function" ? new Segmenter(undefined, { granularity: "grapheme" }) : null;
	return cachedSegmenter;
}

/** Test hook: force the code-point fallback (`null`) or restore detection (`undefined`). */
export function setStreamSmootherSegmenterForTest(
	segmenter: GraphemeSegmenter | null | undefined,
): void {
	cachedSegmenter = segmenter;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Snap `index` forward off the middle of a surrogate pair. Returns `index`
 * unchanged when it already sits on a code-point boundary.
 */
export function snapToCodePointBoundary(text: string, index: number): number {
	if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length));
	return isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))
		? index + 1
		: index;
}

/**
 * End index of the ESC-introduced control starting at `start`, or `-1` when
 * the sequence is still incomplete at the end of `text`.
 */
function escapeSequenceEnd(text: string, start: number): number {
	const next = text.charCodeAt(start + 1);
	if (Number.isNaN(next)) return -1;
	if (next === 0x5b) {
		// CSI: parameters/intermediates then a final byte in 0x40–0x7e.
		for (let i = start + 2; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code >= 0x40 && code <= 0x7e) return i + 1;
		}
		return -1;
	}
	if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
		// OSC/DCS/SOS/PM/APC: payload until BEL or ST (ESC \).
		for (let i = start + 2; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code === 0x07) return i + 1;
			if (code === 0x1b) {
				if (i + 1 >= text.length) return -1;
				if (text.charCodeAt(i + 1) === 0x5c) return i + 2;
			}
		}
		return -1;
	}
	if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b) {
		return start + 3 <= text.length ? start + 3 : -1;
	}
	return start + 2;
}

/**
 * Advance from `from` over at least `count` visible units (graphemes, or code
 * points without `Intl.Segmenter`) and past `minIndex`, stopping only on a
 * safe boundary. When `complete` is false the tail of `text` may still grow,
 * so a trailing lone high surrogate or unterminated escape is held back.
 */
export function advanceStreamBoundary(
	text: string,
	from: number,
	count: number,
	minIndex = from,
	complete = false,
): number {
	let pos = snapToCodePointBoundary(text, from);
	let remaining = Math.max(0, Math.floor(count));
	const segmenter = graphemeSegmenter();
	while (pos < text.length && (remaining > 0 || pos < minIndex)) {
		if (text.charCodeAt(pos) === 0x1b) {
			const end = escapeSequenceEnd(text, pos);
			if (end < 0) return complete ? text.length : pos;
			pos = end;
			continue;
		}
		const step = segmenter
			? nextGraphemeEnd(segmenter, text, pos)
			: pos +
				(isHighSurrogate(text.charCodeAt(pos)) && isLowSurrogate(text.charCodeAt(pos + 1)) ? 2 : 1);
		if (!complete && step >= text.length && isHighSurrogate(text.charCodeAt(text.length - 1))) {
			// A lone high surrogate at the tail: its partner is still in flight.
			return pos;
		}
		pos = step;
		remaining -= 1;
	}
	return pos;
}

/**
 * End of the grapheme starting at `pos`. Segments a bounded window and widens
 * it when the first segment fills the window (a long combining run), so a
 * grapheme is never cut by the window edge.
 */
function nextGraphemeEnd(segmenter: GraphemeSegmenter, text: string, pos: number): number {
	let windowLen = 32;
	for (;;) {
		const end = Math.min(text.length, pos + windowLen);
		const iter = segmenter.segment(text.slice(pos, end))[Symbol.iterator]();
		const first = iter.next();
		if (first.done) return end;
		const segEnd = pos + first.value.segment.length;
		if (segEnd < end || end === text.length) {
			// Never stop between the halves of a pair split by the window slice.
			return snapToCodePointBoundary(text, segEnd);
		}
		windowLen *= 2;
	}
}

export function createStreamSmoother(options: StreamSmootherOptions = {}): StreamSmoother {
	const now = options.now ?? defaultNow;
	const enabled = options.enabled ?? true;
	const maxLagMs = options.maxLagMs ?? STREAM_SMOOTHER_DEFAULTS.maxLagMs;
	const catchUpMs = Math.max(1, options.catchUpMs ?? STREAM_SMOOTHER_DEFAULTS.catchUpMs);
	const rateWindowMs = Math.max(1, options.rateWindowMs ?? STREAM_SMOOTHER_DEFAULTS.rateWindowMs);
	const minPerMs = (options.minCharsPerSecond ?? STREAM_SMOOTHER_DEFAULTS.minCharsPerSecond) / 1000;
	const maxTickMs = options.maxTickMs ?? STREAM_SMOOTHER_DEFAULTS.maxTickMs;

	let target = "";
	let shown = 0;
	let lastTick: number | null = null;
	let carry = 0;
	let arrivals: Arrival[] = [];

	const prune = (t: number) => {
		const horizon = t - rateWindowMs;
		let drop = 0;
		while (drop < arrivals.length) {
			const a = arrivals[drop];
			if (a.t >= horizon || a.end > shown) break;
			drop += 1;
		}
		if (drop > 0) arrivals = arrivals.slice(drop);
	};

	/** Characters per millisecond received over the rate window. */
	const arrivalRate = (t: number) => {
		const horizon = t - rateWindowMs;
		let sum = 0;
		for (const a of arrivals) if (a.t >= horizon) sum += a.n;
		return sum / rateWindowMs;
	};

	/** Furthest push boundary whose characters have waited at least `maxLagMs`. */
	const overdueIndex = (t: number) => {
		let index = shown;
		for (const a of arrivals) {
			if (t - a.t < maxLagMs) break;
			if (a.end > index) index = a.end;
		}
		return index;
	};

	const revealAll = () => {
		if (shown === target.length) return false;
		shown = target.length;
		carry = 0;
		arrivals = [];
		return true;
	};

	return {
		get target() {
			return target;
		},
		get displayed() {
			return shown === target.length ? target : target.slice(0, shown);
		},
		get pending() {
			return target.length - shown;
		},
		enabled,
		push(delta) {
			if (delta.length === 0) return false;
			const t = now();
			// Coming off idle, start the clock now so the first tick does not
			// account for the whole idle gap.
			if (shown === target.length) {
				lastTick = t;
				carry = 0;
			}
			target += delta;
			if (!enabled) return revealAll();
			arrivals.push({ t, end: target.length, n: delta.length });
			return false;
		},
		tick() {
			const t = now();
			if (shown >= target.length) {
				lastTick = t;
				return false;
			}
			const dt = Math.max(0, Math.min(maxTickMs, t - (lastTick ?? t)));
			lastTick = t;
			prune(t);
			const backlog = target.length - shown;
			const perMs = Math.max(minPerMs, arrivalRate(t) + backlog / catchUpMs);
			const budget = carry + dt * perMs;
			const whole = Math.floor(budget);
			carry = budget - whole;
			const next = advanceStreamBoundary(target, shown, whole, overdueIndex(t));
			if (next <= shown) return false;
			shown = next;
			if (shown === target.length) carry = 0;
			prune(t);
			return true;
		},
		flush: revealAll,
		reset() {
			target = "";
			shown = 0;
			carry = 0;
			lastTick = null;
			arrivals = [];
		},
	};
}
