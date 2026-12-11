import {
	createStreamSmoother,
	type StreamSmoother,
	type StreamSmootherOptions,
} from "@bound/shared/stream-smoother";

/**
 * The live text/reasoning preview for a streaming assistant turn (#587):
 * two {@link StreamSmoother}s driven by one animation-frame loop. Deltas go
 * in through {@link pushText}/{@link pushReasoning}; `onUpdate` receives the
 * revealed prefixes at most once per frame, and only when they changed.
 */
export interface StreamPreview {
	pushText(delta: string): void;
	pushReasoning(delta: string): void;
	/** Reveal everything buffered now (tool call start, stream end). */
	flush(): void;
	/** Drop everything and report an empty preview (persisted row, idle, thread switch). */
	reset(): void;
	/** Stop the frame loop without reporting (unmount). */
	dispose(): void;
	/** Whether text is buffered but not yet revealed. */
	readonly pending: boolean;
}

export interface FrameScheduler {
	request(callback: () => void): unknown;
	cancel(handle: unknown): void;
}

export interface StreamPreviewOptions extends StreamSmootherOptions {
	onUpdate: (text: string, reasoning: string) => void;
	scheduler?: FrameScheduler;
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** Chunk types that end the prose phase of a turn: buffered text flushes at once. */
const FLUSHING_CHUNK_TYPES = new Set(["tool_use_start", "tool_use_args", "tool_use_end", "done"]);

/** The subset of a `stream:chunk` payload the preview reads. */
export interface StreamPreviewChunk {
	type?: string;
	content?: string;
}

/**
 * Route one `stream:chunk` into the preview: `text` and `thinking` deltas
 * buffer for smoothed reveal, while a tool call starting, its argument
 * stream, its end, or the stream ending (`done`) reveals everything buffered
 * immediately, so the preview never trails the model once prose is over.
 */
export function applyStreamPreviewChunk(
	preview: StreamPreview,
	chunk: StreamPreviewChunk | null | undefined,
): void {
	if (!chunk || typeof chunk.type !== "string") return;
	if (FLUSHING_CHUNK_TYPES.has(chunk.type)) {
		preview.flush();
		return;
	}
	if (typeof chunk.content !== "string" || chunk.content.length === 0) return;
	if (chunk.type === "text") preview.pushText(chunk.content);
	else if (chunk.type === "thinking") preview.pushReasoning(chunk.content);
}

/**
 * Whether the web UI smooths streamed deltas by default: only with
 * `requestAnimationFrame`, without a reduced-motion preference, and outside
 * the test runner (where a preview must land on the next settle).
 */
export function shouldSmoothWebStream(): boolean {
	if (typeof process !== "undefined" && process.env?.NODE_ENV === "test") return false;
	if (typeof requestAnimationFrame !== "function") return false;
	if (typeof matchMedia === "function" && matchMedia(REDUCED_MOTION_QUERY).matches) return false;
	return true;
}

function defaultScheduler(): FrameScheduler {
	if (typeof requestAnimationFrame === "function") {
		return {
			request: (cb) => requestAnimationFrame(() => cb()),
			cancel: (h) => cancelAnimationFrame(h as number),
		};
	}
	return {
		request: (cb) => setTimeout(cb, 16),
		cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
	};
}

export function createStreamPreview(options: StreamPreviewOptions): StreamPreview {
	const { onUpdate, scheduler: given, ...smootherOptions } = options;
	const enabled = smootherOptions.enabled ?? shouldSmoothWebStream();
	const scheduler = given ?? defaultScheduler();
	const text: StreamSmoother = createStreamSmoother({ ...smootherOptions, enabled });
	const reasoning: StreamSmoother = createStreamSmoother({ ...smootherOptions, enabled });
	let handle: unknown = null;
	let lastText = "";
	let lastReasoning = "";

	const report = () => {
		const t = text.displayed;
		const r = reasoning.displayed;
		if (t === lastText && r === lastReasoning) return;
		lastText = t;
		lastReasoning = r;
		onUpdate(t, r);
	};

	const cancel = () => {
		if (handle !== null) scheduler.cancel(handle);
		handle = null;
	};

	const frame = () => {
		handle = null;
		text.tick();
		reasoning.tick();
		report();
		if (text.pending > 0 || reasoning.pending > 0) schedule();
	};

	const schedule = () => {
		if (handle === null) handle = scheduler.request(frame);
	};

	const push = (smoother: StreamSmoother, delta: string) => {
		if (!delta) return;
		smoother.push(delta);
		if (enabled) schedule();
		else report();
	};

	return {
		pushText: (delta) => push(text, delta),
		pushReasoning: (delta) => push(reasoning, delta),
		flush() {
			cancel();
			text.flush();
			reasoning.flush();
			report();
		},
		reset() {
			cancel();
			text.reset();
			reasoning.reset();
			report();
		},
		dispose() {
			cancel();
			text.reset();
			reasoning.reset();
		},
		get pending() {
			return text.pending > 0 || reasoning.pending > 0;
		},
	};
}
