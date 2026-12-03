import type { BoundClient } from "@bound/client";
import type { Message } from "@bound/shared";
import { useEffect, useState } from "react";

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
 * Live streaming assistant text and reasoning for `threadId`, as the web UI
 * shows them. The preview clears when the turn moves past it: any non-user
 * `message:created` for the thread (the persisted row supersedes it), the
 * thread going idle, or a thread switch.
 */
export function useStreamingOutput(client: BoundClient | null, threadId: string): StreamingOutput {
	const [output, setOutput] = useState<StreamingOutput>(EMPTY_STREAMING_OUTPUT);

	useEffect(() => {
		setOutput(EMPTY_STREAMING_OUTPUT);
		if (!client || typeof client.on !== "function" || typeof client.off !== "function") return;
		const onChunk = (data: { thread_id: string; chunk: StreamingOutputChunk }) => {
			if (data.thread_id !== threadId) return;
			setOutput((prev) => reduceStreamingOutput(prev, data.chunk));
		};
		const onMessage = (msg: Message) => {
			if (msg.thread_id !== threadId || msg.role === "user") return;
			setOutput(EMPTY_STREAMING_OUTPUT);
		};
		const onStatus = (data: { thread_id: string; active: boolean }) => {
			if (data.thread_id === threadId && !data.active) setOutput(EMPTY_STREAMING_OUTPUT);
		};
		client.on("stream:chunk", onChunk);
		client.on("message:created", onMessage);
		client.on("thread:status", onStatus);
		return () => {
			client.off("stream:chunk", onChunk);
			client.off("message:created", onMessage);
			client.off("thread:status", onStatus);
		};
	}, [client, threadId]);

	return output;
}
