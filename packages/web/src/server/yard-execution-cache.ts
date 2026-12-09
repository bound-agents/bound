import type { YardExecutionEvent } from "@bound/shared";

function isRoot(event: YardExecutionEvent): boolean {
	return event.node.kind === "run" && event.node_id === event.run_id && event.parent_id === null;
}

/**
 * Ephemeral replay buffer for executions still running on this server.
 * Terminal runs are deliberately absent: their persisted tool-call/result
 * messages are the reload contract once delivery completes.
 */
export class YardExecutionCache {
	private readonly traces = new Map<string, Map<number, YardExecutionEvent>>();

	add(event: YardExecutionEvent): void {
		if (isRoot(event) && event.phase !== "started") {
			this.traces.delete(event.trace_id);
			return;
		}
		let trace = this.traces.get(event.trace_id);
		if (!trace) {
			// The local producer starts each trace with its root. A descendant
			// still unwinding after termination must not recreate the trace.
			if (!isRoot(event)) return;
			trace = new Map<number, YardExecutionEvent>();
			this.traces.set(event.trace_id, trace);
		}
		if (!trace.has(event.seq)) trace.set(event.seq, event);
	}

	forThread(threadId: string): YardExecutionEvent[] {
		return [...this.traces.values()]
			.flatMap((trace) => [...trace.values()])
			.filter((event) => event.thread_id === threadId)
			.sort((a, b) => a.seq - b.seq);
	}
}
