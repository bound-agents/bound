/**
 * One shared animation/flush clock for the TUI's live region (#535).
 *
 * Every live surface — the bottom activity spinner, the in-viewport tool and
 * streaming-input cards, coalesced shell stdout, and coalesced `stream:chunk`
 * deltas — advances on the same frame boundary instead of each running its own
 * timer. Two properties follow:
 *
 * - Spinners stay in phase (one glyph index for the whole screen).
 * - Bursty producers (a pipe read per few hundred bytes, a token per delta)
 *   collapse into at most one React state update per frame, so the UI repaints
 *   at the frame rate rather than at the producer's rate. Streamed prose also
 *   reveals through `@bound/shared/stream-smoother` on this clock (#587), so
 *   each frame shows a rate-adapted slice rather than the whole burst.
 *
 * The clock only runs while something needs it: it starts on the first
 * subscriber or frame request and stops once both sets drain, so an idle TUI
 * keeps no interval alive.
 */

import { useEffect, useState } from "react";

/** Frame period: ~15.6 Hz, inside the 50–66ms window the live region targets. */
const LIVE_FRAME_INTERVAL_MS = 64;

export interface FrameClockTimers {
	setInterval: (fn: () => void, ms: number) => unknown;
	clearInterval: (handle: unknown) => void;
}

export interface FrameClock {
	readonly intervalMs: number;
	/** Frames elapsed since the clock was created. */
	current(): number;
	/** Whether the underlying interval is currently armed. */
	isRunning(): boolean;
	/** Call `listener` on every frame until the returned function is called. */
	subscribe(listener: (frame: number) => void): () => void;
	/**
	 * Run `task` once on the next frame. Requests are deduplicated by identity,
	 * so a producer can request its flush on every chunk and still flush once.
	 * Tasks run before subscribers, so state flushed in a frame is visible to
	 * that frame's repaint.
	 */
	request(task: () => void): void;
	/** Drop a pending `request` (e.g. on unmount). */
	cancel(task: () => void): void;
}

const DEFAULT_TIMERS: FrameClockTimers = {
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export function createFrameClock(
	options: { intervalMs?: number; timers?: FrameClockTimers } = {},
): FrameClock {
	const intervalMs = options.intervalMs ?? LIVE_FRAME_INTERVAL_MS;
	const timers = options.timers ?? DEFAULT_TIMERS;
	const listeners = new Set<(frame: number) => void>();
	let pending = new Set<() => void>();
	let handle: unknown = null;
	let frame = 0;

	const stopIfIdle = () => {
		if (handle !== null && listeners.size === 0 && pending.size === 0) {
			timers.clearInterval(handle);
			handle = null;
		}
	};

	const tick = () => {
		frame += 1;
		// Swap first: a task that re-requests itself lands on the NEXT frame.
		const tasks = pending;
		pending = new Set();
		for (const task of tasks) task();
		for (const listener of [...listeners]) listener(frame);
		stopIfIdle();
	};

	const ensureRunning = () => {
		if (handle === null) handle = timers.setInterval(tick, intervalMs);
	};

	return {
		intervalMs,
		current: () => frame,
		isRunning: () => handle !== null,
		subscribe(listener) {
			listeners.add(listener);
			ensureRunning();
			return () => {
				listeners.delete(listener);
				stopIfIdle();
			};
		},
		request(task) {
			pending.add(task);
			ensureRunning();
		},
		cancel(task) {
			pending.delete(task);
			stopIfIdle();
		},
	};
}

/** The process-wide clock every live TUI surface shares. */
export const sharedFrameClock: FrameClock = createFrameClock();

/**
 * The current frame index while `active`; frozen (no re-renders) otherwise.
 * Components that pass the same clock repaint on the same frame boundary.
 */
export function useFrameClock(active: boolean, clock: FrameClock = sharedFrameClock): number {
	const [frame, setFrame] = useState(() => clock.current());
	useEffect(() => {
		if (!active) return;
		setFrame(clock.current());
		return clock.subscribe(setFrame);
	}, [active, clock]);
	return frame;
}
