/**
 * Bounded live-stdout tail and frame-coalesced flushing for in-flight shell
 * cards (#535).
 *
 * The shell tool keeps the FULL stdout for its `ToolResult` (and offload
 * path); the TUI only ever shows the last few visual rows of a running
 * command. Feeding the whole growing stream into React state made every
 * chunk clone and re-sanitize/re-wrap all output since byte 0. Here each call
 * gets a bounded tail buffer, and chunks are folded into it off-state and
 * flushed to React at most once per frame of the shared clock.
 */

import type { FrameClock } from "./frame-clock";

/**
 * Characters of stdout the live card retains. The card shows at most 15
 * visual rows, so 16 KiB is ample at any realistic width while keeping the
 * per-repaint sanitize/wrap bounded regardless of command verbosity.
 */
export const LIVE_TAIL_MAX_CHARS = 16 * 1024;

export class LiveTailBuffer {
	private tail = "";
	private appended = 0;
	private chunks = 0;

	constructor(private readonly maxChars: number = LIVE_TAIL_MAX_CHARS) {}

	append(chunk: string): void {
		if (chunk.length === 0) return;
		this.chunks += 1;
		this.appended += chunk.length;
		this.tail += chunk;
		// Amortized trim: let the buffer grow to 2× before cutting back, so a
		// stream of small chunks costs O(1) per character instead of a slice per chunk.
		if (this.tail.length > this.maxChars * 2) this.tail = this.trimmed();
	}

	/** Bumps on every non-empty append; the cards' cache signature. */
	get seq(): number {
		return this.chunks;
	}

	/** Total characters ever appended (the tail itself plateaus at the cap). */
	get totalChars(): number {
		return this.appended;
	}

	/** Whether older output has been dropped from the tail. */
	get truncated(): boolean {
		return this.appended > this.text().length;
	}

	/** The retained tail, at most `maxChars`, cut at a line start when possible. */
	text(): string {
		return this.tail.length > this.maxChars ? this.trimmed() : this.tail;
	}

	private trimmed(): string {
		const slice = this.tail.slice(this.tail.length - this.maxChars);
		// Start on a line boundary so the cut never lands inside an ANSI escape
		// or a wide character's surrogate pair mid-line. A single line longer
		// than the cap keeps its raw tail.
		const nl = slice.indexOf("\n");
		return nl >= 0 && nl < slice.length - 1 ? slice.slice(nl + 1) : slice;
	}
}

export interface LiveStdoutUpdate {
	stdout: string;
	seq: number;
}

/**
 * Per-call tail buffers plus one frame-scheduled flush. `append` is safe to
 * call per pipe read; `flush` receives every call that changed since the last
 * frame, once per frame.
 */
export interface LiveStdoutCoalescer {
	append(callId: string, chunk: string): void;
	/** Forget a call (finished/cancelled); a pending update for it is dropped. */
	drop(callId: string): void;
	/** Cancel the pending flush and drop all buffers. */
	dispose(): void;
}

export function createLiveStdoutCoalescer(
	clock: FrameClock,
	flush: (updates: ReadonlyMap<string, LiveStdoutUpdate>) => void,
	maxChars: number = LIVE_TAIL_MAX_CHARS,
): LiveStdoutCoalescer {
	const buffers = new Map<string, LiveTailBuffer>();
	const dirty = new Set<string>();
	const task = () => {
		if (dirty.size === 0) return;
		const updates = new Map<string, LiveStdoutUpdate>();
		for (const callId of dirty) {
			const buffer = buffers.get(callId);
			if (buffer) updates.set(callId, { stdout: buffer.text(), seq: buffer.seq });
		}
		dirty.clear();
		if (updates.size > 0) flush(updates);
	};
	return {
		append(callId, chunk) {
			if (chunk.length === 0) return;
			let buffer = buffers.get(callId);
			if (!buffer) {
				buffer = new LiveTailBuffer(maxChars);
				buffers.set(callId, buffer);
			}
			buffer.append(chunk);
			dirty.add(callId);
			clock.request(task);
		},
		drop(callId) {
			buffers.delete(callId);
			dirty.delete(callId);
			if (dirty.size === 0) clock.cancel(task);
		},
		dispose() {
			buffers.clear();
			dirty.clear();
			clock.cancel(task);
		},
	};
}
