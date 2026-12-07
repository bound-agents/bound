import { describe, expect, it } from "bun:test";
import type { YardExecutionEvent } from "@bound/shared";
import type { StreamingToolInput } from "@bound/shared/streaming-tool-input";
import { handOffStreamingToolInput } from "../streaming-handoff";
import { EMPTY_YARD_STATE, reduceYardExecution, type YardExecutionState } from "../yard-execution";
import { buildYardTimeline, type YardTimelineNode, yardProgress } from "../yard-timeline";

const PROGRAM = `function* main() {
  yield all(items.map((item) => aux("scout", item)));
  return yield aux("reviewer", "review");
}`;

function event(overrides: Partial<YardExecutionEvent> = {}): YardExecutionEvent {
	return {
		thread_id: "thread-1",
		trace_id: "trace-1",
		run_id: "run-1",
		node_id: "run-1",
		parent_id: null,
		seq: 1,
		phase: "started",
		node: { kind: "run", depth: 0 },
		tool_call_id: "call-1",
		started_at: "2026-12-07T04:00:00.000Z",
		program_preview: PROGRAM,
		...overrides,
	};
}

function fold(events: YardExecutionEvent[]): YardExecutionState {
	return events.reduce(reduceYardExecution, EMPTY_YARD_STATE);
}

function scouts(parent: string, from: number): YardExecutionEvent[] {
	return Array.from({ length: 5 }, (_, i) =>
		event({
			node_id: `scout-${i}`,
			parent_id: parent,
			seq: from + i,
			node: { kind: "tool", name: "aux:scout" },
			program_preview: undefined,
		}),
	);
}

const labelOf = (node: YardTimelineNode) =>
	node.detailLabel ? `${node.label}:${node.detailLabel}` : node.label;

describe("dynamic all() binding (#476)", () => {
	it("binds runtime children under the static All container from its lifecycle span", () => {
		const state = fold([
			event(),
			event({
				node_id: "all-1",
				parent_id: "run-1",
				seq: 2,
				node: { kind: "tool", name: "all" },
				program_preview: undefined,
			}),
			...scouts("all-1", 3),
		]);
		const tree = state.live.get("trace-1");
		if (!tree) throw new Error("missing live tree");
		const timeline = buildYardTimeline(tree);
		const [group, reviewer] = timeline.root.children;
		expect(group?.kind).toBe("all");
		expect(group?.status).toBe("running");
		expect(group?.children).toHaveLength(5);
		expect(group?.children.every((child) => child.status === "running")).toBe(true);
		// The later static step stays after the running stage, unbound and pending.
		expect(reviewer && labelOf(reviewer)).toBe("aux:reviewer");
		expect(reviewer?.status).toBe("pending");
		expect(timeline.root.children).toHaveLength(2);
	});

	it("keeps a later static step after runtime children that bind to the root", () => {
		// An older daemon emits no container span: children arrive under the run.
		const state = fold([event(), ...scouts("run-1", 2)]);
		const tree = state.live.get("trace-1");
		if (!tree) throw new Error("missing live tree");
		const labels = buildYardTimeline(tree).root.children.map(labelOf);
		expect(labels.at(-1)).toBe("aux:reviewer");
		expect(labels.filter((label) => label === "aux:scout")).toHaveLength(5);
	});
});

describe("yardProgress counts rendered steps only (#477)", () => {
	it("excludes the root run, containers, and hidden placeholders", () => {
		const state = fold([
			event(),
			event({
				node_id: "all-1",
				parent_id: "run-1",
				seq: 2,
				node: { kind: "tool", name: "all" },
				program_preview: undefined,
			}),
			...scouts("all-1", 3),
		]);
		const tree = state.live.get("trace-1");
		if (!tree) throw new Error("missing live tree");
		// 5 running scouts + the pending reviewer; not the run, All, or the placeholder.
		expect(yardProgress(buildYardTimeline(tree))).toEqual({
			total: 6,
			settled: 0,
			failed: 0,
			running: 5,
		});
	});
});

describe("aux thread link while running (#479)", () => {
	it("keeps the thread id from a dispatch-time started update", () => {
		const reviewerStart = event({
			node_id: "rev-1",
			parent_id: "run-1",
			seq: 2,
			node: { kind: "tool", name: "aux:reviewer" },
			program_preview: undefined,
		});
		const state = fold([
			event(),
			reviewerStart,
			{ ...reviewerStart, seq: 3, aux_thread_id: "child-9" },
		]);
		const tree = state.live.get("trace-1");
		if (!tree) throw new Error("missing live tree");
		const reviewer = buildYardTimeline(tree).root.children.find(
			(n) => n.kind === "aux" && n.observed,
		);
		expect(reviewer?.status).toBe("running");
		expect(reviewer?.threadId).toBe("child-9");
	});
});

describe("streaming preview hand-off (#478)", () => {
	const inputs: StreamingToolInput[] = [
		{ id: "call-1", name: "yard", partialArgs: "{}", done: true },
		{ id: "call-2", name: "aux", partialArgs: "{}", done: true },
	];

	it("drops the yard preview once its execution panel mounts", () => {
		const next = handOffStreamingToolInput(inputs, "thread-1", {
			type: "yard:execution",
			event: { thread_id: "thread-1", tool_call_id: "call-1" },
		});
		expect(next.map((input) => input.id)).toEqual(["call-2"]);
	});

	it("drops the aux preview once its invoke card mounts", () => {
		const next = handOffStreamingToolInput(inputs, "thread-1", {
			type: "aux:started",
			parentThreadId: "thread-1",
			callId: "call-2",
		});
		expect(next.map((input) => input.id)).toEqual(["call-1"]);
	});

	it("keeps the list identity for other threads, missing ids, and unknown calls", () => {
		expect(
			handOffStreamingToolInput(inputs, "thread-1", {
				type: "yard:execution",
				event: { thread_id: "thread-2", tool_call_id: "call-1" },
			}),
		).toBe(inputs);
		expect(
			handOffStreamingToolInput(inputs, "thread-1", {
				type: "yard:execution",
				event: { thread_id: "thread-1" },
			}),
		).toBe(inputs);
		expect(
			handOffStreamingToolInput(inputs, "thread-1", {
				type: "aux:started",
				parentThreadId: "thread-1",
				callId: "call-9",
			}),
		).toBe(inputs);
	});
});
