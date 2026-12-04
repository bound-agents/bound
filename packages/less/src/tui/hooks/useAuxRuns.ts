import type { BoundClient } from "@bound/client";
import { useEffect, useMemo, useState } from "react";

/**
 * One aux invocation dispatched from the viewed thread — standalone or from
 * inside a Yard run. Built from the `aux:started` / `aux:completed` events the
 * server broadcasts to the parent thread's subscribers (#406). The child
 * thread id is the handle the inspector uses to fetch what the aux agent did.
 */
export interface AuxRun {
	/** The aux agent's own thread. */
	threadId: string;
	agentName: string;
	/** Invoking tool_use id, when the dispatch carried one. */
	callId?: string;
	background: boolean;
	/** Client-side receipt instants (ms) — the events carry no timestamps. */
	startedAt: number;
	finishedAt?: number;
	/**
	 * Rebuilt from persisted tool_call/tool_result rows (#415). Those rows are
	 * written together after the call returns, so their timestamps carry no
	 * duration; the real span comes from the aux thread's own messages (#416).
	 */
	persisted?: boolean;
}

export interface AuxRunStartedEvent {
	thread_id: string;
	parent_thread_id: string;
	agent_name: string;
	call_id?: string;
	background?: boolean;
}

export interface AuxRunCompletedEvent {
	thread_id: string;
	parent_thread_id: string;
	call_id?: string;
}

/** Pure reducer for one `aux:started` event; a duplicate keeps the first receipt. */
export function reduceAuxStarted(
	runs: readonly AuxRun[],
	event: AuxRunStartedEvent,
	parentThreadId: string,
	now: number,
): readonly AuxRun[] {
	if (event.parent_thread_id !== parentThreadId) return runs;
	if (runs.some((run) => run.threadId === event.thread_id)) return runs;
	return [
		...runs,
		{
			threadId: event.thread_id,
			agentName: event.agent_name,
			...(event.call_id ? { callId: event.call_id } : {}),
			background: event.background === true,
			startedAt: now,
		},
	];
}

/** Pure reducer for one `aux:completed` event; unknown or settled runs are left alone. */
export function reduceAuxCompleted(
	runs: readonly AuxRun[],
	event: AuxRunCompletedEvent,
	parentThreadId: string,
	now: number,
): readonly AuxRun[] {
	if (event.parent_thread_id !== parentThreadId) return runs;
	const index = runs.findIndex((run) => run.threadId === event.thread_id);
	if (index < 0 || runs[index].finishedAt !== undefined) return runs;
	const next = [...runs];
	next[index] = { ...runs[index], finishedAt: now };
	return next;
}

const NO_RUNS: readonly AuxRun[] = [];

/**
 * Aux invocations dispatched from `threadId` during this session, oldest
 * first. Resets on a thread switch.
 */
export function useAuxRuns(client: BoundClient | null, threadId: string): readonly AuxRun[] {
	const [runs, setRuns] = useState<readonly AuxRun[]>(NO_RUNS);
	useEffect(() => {
		setRuns(NO_RUNS);
		if (!client || typeof client.on !== "function" || typeof client.off !== "function") return;
		const onStarted = (event: AuxRunStartedEvent): void =>
			setRuns((current) => reduceAuxStarted(current, event, threadId, Date.now()));
		const onCompleted = (event: AuxRunCompletedEvent): void =>
			setRuns((current) => reduceAuxCompleted(current, event, threadId, Date.now()));
		client.on("aux:started", onStarted);
		client.on("aux:completed", onCompleted);
		return () => {
			client.off("aux:started", onStarted);
			client.off("aux:completed", onCompleted);
		};
	}, [client, threadId]);
	return useMemo(() => runs, [runs]);
}
