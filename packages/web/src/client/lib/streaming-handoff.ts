import type { YardExecutionEvent } from "@bound/shared";
import {
	removeStreamingToolInputs,
	type StreamingToolInput,
} from "@bound/shared/streaming-tool-input";

/**
 * A live execution card now owns a tool call: `yard:execution` mounts the
 * `YardExecutionPanel` (correlated by `tool_call_id`) and `aux:started` mounts
 * the `AuxInvokeCard` (correlated by `call_id`). The streaming argument preview
 * for that call hands off to the card instead of lingering as `yard ready` /
 * `aux ready` until the tool_call row persists at completion (#478).
 */
export type LiveCardHandoff =
	| { type: "yard:execution"; event: Pick<YardExecutionEvent, "thread_id" | "tool_call_id"> }
	| { type: "aux:started"; parentThreadId?: string; callId?: string };

export function handOffStreamingToolInput(
	inputs: readonly StreamingToolInput[],
	threadId: string,
	handoff: LiveCardHandoff,
): readonly StreamingToolInput[] {
	if (inputs.length === 0) return inputs;
	const [owner, callId] =
		handoff.type === "yard:execution"
			? [handoff.event.thread_id, handoff.event.tool_call_id]
			: [handoff.parentThreadId, handoff.callId];
	if (owner !== threadId || !callId) return inputs;
	if (!inputs.some((input) => input.id === callId)) return inputs;
	return removeStreamingToolInputs(inputs, [callId]);
}
