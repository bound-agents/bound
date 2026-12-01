import type { BoundClient } from "@bound/client";
import type { Message } from "@bound/shared";
import {
	reduceStreamingToolInputs,
	type StreamingToolChunk,
	type StreamingToolInput,
} from "@bound/shared/streaming-tool-input";
import { useEffect, useState } from "react";

const EMPTY: readonly StreamingToolInput[] = [];

/**
 * Tool calls whose arguments are still streaming from the model on the viewed
 * thread (#246), accumulated from `tool_use_start` / `tool_use_args` /
 * `tool_use_end` `stream:chunk` events — the same channel that carries
 * reasoning and text deltas.
 *
 * The list empties when the turn moves past the streaming phase: any non-user
 * `message:created` for the thread (the persisted `tool_call` row), the thread
 * going idle, or a thread switch. ChatView additionally hides an entry as soon
 * as its id shows up as an in-flight client tool (`tool:call` dispatched it).
 */
export function useStreamingToolInputs(
	client: BoundClient | null,
	threadId: string,
): readonly StreamingToolInput[] {
	const [inputs, setInputs] = useState<readonly StreamingToolInput[]>(EMPTY);

	useEffect(() => {
		setInputs(EMPTY);
		if (!client) return;
		const onChunk = (data: { thread_id: string; chunk: StreamingToolChunk }) => {
			if (data.thread_id !== threadId) return;
			setInputs((prev) => reduceStreamingToolInputs(prev, data.chunk));
		};
		const onMessage = (msg: Message) => {
			if (msg.thread_id !== threadId || msg.role === "user") return;
			setInputs(EMPTY);
		};
		const onStatus = (data: { thread_id: string; active: boolean }) => {
			if (data.thread_id === threadId && !data.active) setInputs(EMPTY);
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

	return inputs;
}
