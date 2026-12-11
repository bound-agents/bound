import type { BoundClient } from "@bound/client";
import type { Message } from "@bound/shared";
import {
	createStreamSmoother,
	type StreamSmoother,
	type StreamSmootherOptions,
} from "@bound/shared/stream-smoother";
import { useEffect, useRef, useState } from "react";
import { type FrameClock, sharedFrameClock } from "../util/frame-clock";

/**
 * The assistant turn still streaming from the model on the viewed thread
 * (#409): accumulated `text` and `thinking` deltas from `stream:chunk`.
 */
export interface StreamingOutput {
	text: string;
	reasoning: string;
}

export const EMPTY_STREAMING_OUTPUT: StreamingOutput = { text: "", reasoning: "" };

/** The subset of a stream chunk this accumulator reads. */
export interface StreamingOutputChunk {
	type?: string;
	content?: string;
}

/**
 * Fold one stream chunk into the live output. Returns the same object when the
 * chunk adds nothing (tool-input chunks, empty deltas), so callers skip a
 * re-render by identity.
 */
export function reduceStreamingOutput(
	state: StreamingOutput,
	chunk: StreamingOutputChunk | null | undefined,
): StreamingOutput {
	if (!chunk || typeof chunk.content !== "string" || chunk.content.length === 0) return state;
	if (chunk.type === "text") return { ...state, text: state.text + chunk.content };
	if (chunk.type === "thinking" || chunk.type === "reasoning") {
		return { ...state, reasoning: state.reasoning + chunk.content };
	}
	return state;
}

/**
 * Whether the TUI smooths streamed deltas by default (#587): only on an
 * interactive terminal outside tests. Piped output and test runs reveal each
 * delta on the next frame, as before.
 */
export function shouldSmoothTuiStream(
	env: Record<string, string | undefined> = process.env,
	isTTY: boolean | undefined = process.stdout.isTTY,
): boolean {
	return isTTY === true && env.NODE_ENV !== "test";
}

/** Chunk types that end the prose phase of a turn: buffered text flushes at once. */
const FLUSHING_CHUNK_TYPES = new Set(["tool_use_start", "tool_use_args", "tool_use_end", "done"]);

/**
 * Live streaming assistant text and reasoning for `threadId`, as the web UI
 * shows them. The preview clears when the turn moves past it: any non-user
 * `message:created` for the thread (the persisted row supersedes it), the
 * thread going idle, or a thread switch.
 *
 * Deltas fold into a ref as they arrive and reach React state at most once per
 * frame of the shared clock (#535), so a fast token stream repaints at the
 * frame rate instead of once per delta. With `smoothing` on (#587) each frame
 * reveals a rate-adapted slice of the received text instead of all of it, and
 * a tool call starting or the stream ending reveals the rest immediately.
 */
export function useStreamingOutput(
	client: BoundClient | null,
	threadId: string,
	clock: FrameClock = sharedFrameClock,
	smoothing: boolean | StreamSmootherOptions = shouldSmoothTuiStream(),
): StreamingOutput {
	const [output, setOutput] = useState<StreamingOutput>(EMPTY_STREAMING_OUTPUT);
	const smoothEnabled = smoothing !== false;
	// Tuning is read when a subscription starts; a fresh options object per
	// render must not resubscribe and drop the buffered stream.
	const tuningRef = useRef<StreamSmootherOptions>({});
	tuningRef.current = typeof smoothing === "object" ? smoothing : {};

	useEffect(() => {
		setOutput(EMPTY_STREAMING_OUTPUT);
		if (!client || typeof client.on !== "function" || typeof client.off !== "function") return;
		const options = { ...tuningRef.current, enabled: smoothEnabled };
		const text: StreamSmoother = createStreamSmoother(options);
		const reasoning: StreamSmoother = createStreamSmoother(options);
		let latest: StreamingOutput = EMPTY_STREAMING_OUTPUT;
		const publish = () => {
			const nextText = text.displayed;
			const nextReasoning = reasoning.displayed;
			if (nextText === latest.text && nextReasoning === latest.reasoning) return;
			latest = { text: nextText, reasoning: nextReasoning };
			setOutput(latest);
		};
		const frame = () => {
			text.tick();
			reasoning.tick();
			publish();
			if (text.pending > 0 || reasoning.pending > 0) clock.request(frame);
		};
		const flushNow = () => {
			clock.cancel(frame);
			text.flush();
			reasoning.flush();
			publish();
		};
		const reset = () => {
			clock.cancel(frame);
			text.reset();
			reasoning.reset();
			latest = EMPTY_STREAMING_OUTPUT;
			setOutput(EMPTY_STREAMING_OUTPUT);
		};
		const onChunk = (data: { thread_id: string; chunk: StreamingOutputChunk }) => {
			if (data.thread_id !== threadId) return;
			const c = data.chunk;
			if (!c) return;
			if (typeof c.type === "string" && FLUSHING_CHUNK_TYPES.has(c.type)) {
				if (text.pending > 0 || reasoning.pending > 0) flushNow();
				return;
			}
			const next = reduceStreamingOutput(EMPTY_STREAMING_OUTPUT, c);
			if (next === EMPTY_STREAMING_OUTPUT) return;
			text.push(next.text);
			reasoning.push(next.reasoning);
			clock.request(frame);
		};
		const onMessage = (msg: Message) => {
			if (msg.thread_id !== threadId || msg.role === "user") return;
			reset();
		};
		const onStatus = (data: { thread_id: string; active: boolean }) => {
			if (data.thread_id === threadId && !data.active) reset();
		};
		client.on("stream:chunk", onChunk);
		client.on("message:created", onMessage);
		client.on("thread:status", onStatus);
		return () => {
			clock.cancel(frame);
			client.off("stream:chunk", onChunk);
			client.off("message:created", onMessage);
			client.off("thread:status", onStatus);
		};
	}, [client, threadId, clock, smoothEnabled]);

	return output;
}
