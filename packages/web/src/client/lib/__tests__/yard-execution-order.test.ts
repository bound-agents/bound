import { describe, expect, it } from "bun:test";
import type { YardExecutionEvent } from "@bound/shared";
import type { YardTreeSnapshot } from "../yard-execution";
import {
	EMPTY_YARD_STATE,
	extractYardProgramTopology,
	reconcileYardExecutions,
	reduceYardExecution,
} from "../yard-execution";
import { buildYardTimeline, formatDuration, type YardTimelineNode } from "../yard-timeline";

const tonight = `function* main(input) {
  const listing = yield tool("boundless_bash", { command: "git log" });
  const reviews = yield all([aux("code", "review code"), aux("tests", "review tests"), aux("docs", "review docs")]);
  return yield infer(input.planner_model, { prompt: "Synthesize", schema: {} });
}`;

function tree(program: string, phase: YardTreeSnapshot["phase"] = "started"): YardTreeSnapshot {
	return {
		traceId: "trace",
		runId: "trace",
		phase,
		nodes: extractYardProgramTopology(program, "trace"),
	};
}

function ev(over: Partial<YardExecutionEvent>): YardExecutionEvent {
	return {
		thread_id: "thread",
		trace_id: "trace-live",
		run_id: "run-live",
		node_id: "run-live",
		parent_id: null,
		seq: 1,
		phase: "started",
		node: { kind: "run", depth: 0 },
		...over,
	};
}

const find = (nodes: YardTimelineNode[], pred: (n: YardTimelineNode) => boolean) => {
	for (const node of nodes) {
		if (pred(node)) return node;
		const hit = find(node.children, pred);
		if (hit) return hit;
	}
	return undefined;
};

describe("Yard timeline from program topology", () => {
	it("lists top-level steps in program order with all children nested as parallel lanes", () => {
		const { root } = buildYardTimeline(tree(tonight));
		expect(root.children.map((step) => step.kind)).toEqual(["tool", "all", "infer"]);
		const all = root.children[1];
		expect(all?.children.map((child) => [child.kind, child.detailLabel])).toEqual([
			["aux", "code"],
			["aux", "tests"],
			["aux", "docs"],
		]);
		// A live run whose effects have not started shows them as pending, not complete.
		expect(all?.children.every((child) => child.status === "pending")).toBe(true);
	});

	it("numbers sequence children and nests all inside sequence", () => {
		const { root } = buildYardTimeline(
			tree(`function* main() {
      yield sequence([tool("first", {}), all([aux("a", "a"), aux("b", "b")]), tool("last", {})]);
    }`),
		);
		const sequence = root.children[0];
		expect(sequence?.kind).toBe("sequence");
		expect(sequence?.children.map((child) => [child.ordinal, child.kind])).toEqual([
			[1, "tool"],
			[2, "all"],
			[3, "tool"],
		]);
	});

	it("aggregates container status from its children", () => {
		const snapshot = tree(tonight);
		const all = snapshot.nodes.find((node) => node.construct === "all");
		if (!all) throw new Error("missing all");
		let first = true;
		snapshot.nodes = snapshot.nodes.map((node) => {
			if (node.parentId !== all.id) return node;
			const phase = first ? "failed" : "completed";
			first = false;
			return { ...node, phase, runtimeId: `rt-${node.id}` };
		});
		const timeline = buildYardTimeline(snapshot);
		expect(find(timeline.root.children, (n) => n.id === all.id)?.status).toBe("error");
	});

	it("is deterministic", () => {
		expect(buildYardTimeline(tree(tonight), 0)).toEqual(buildYardTimeline(tree(tonight), 0));
	});

	it("carries full static instructions and prompts into expandable sections", () => {
		const { root } = buildYardTimeline(tree(tonight));
		const code = find(root.children, (n) => n.detailLabel === "code");
		expect(code?.sections.find((s) => s.key === "instructions")?.value).toContain("review code");
		const infer = find(root.children, (n) => n.kind === "infer");
		expect(infer?.sections.map((s) => s.key)).toContain("prompt");
	});

	it("marks a persisted-only completion as reconstructed and settled", () => {
		const settled = tree(tonight, "completed");
		settled.nodes = settled.nodes.map((node) => ({ ...node, phase: "settled" }));
		const timeline = buildYardTimeline(settled);
		expect(timeline.reconstructed).toBe(true);
		expect(timeline.root.status).toBe("settled");
		expect(timeline.root.children.every((step) => step.status === "settled")).toBe(true);
	});
});

describe("Yard timeline from runtime lifecycle", () => {
	const liveProgram = `function* main(input) {
		yield tool("read", {});
		yield all([aux("code", "review"), aux("tests", "test")]);
		return yield infer(input.model, { prompt: "summarize" });
	}`;

	it("updates statuses, previews, durations and aux thread links as events stream in", () => {
		let state = reduceYardExecution(
			EMPTY_YARD_STATE,
			ev({ program_preview: liveProgram, started_at: "2026-12-03T10:00:00.000Z" }),
		);
		const timeline0 = buildYardTimeline(state.live.get("trace-live") as YardTreeSnapshot);
		expect(timeline0.root.children.map((step) => step.status)).toEqual([
			"pending",
			"pending",
			"pending",
		]);

		state = reduceYardExecution(
			state,
			ev({
				seq: 2,
				node_id: "rt-read",
				parent_id: "run-live",
				node: { kind: "tool", name: "read" },
				started_at: "2026-12-03T10:00:01.000Z",
				input_preview: '{"path":"README.md"}',
			}),
		);
		state = reduceYardExecution(
			state,
			ev({
				seq: 3,
				phase: "completed",
				node_id: "rt-read",
				parent_id: "run-live",
				node: { kind: "tool", name: "read" },
				finished_at: "2026-12-03T10:00:01.250Z",
				result_preview: "# bound",
			}),
		);
		state = reduceYardExecution(
			state,
			ev({
				seq: 4,
				node_id: "rt-all",
				parent_id: "run-live",
				node: { kind: "tool", name: "all" },
				started_at: "2026-12-03T10:00:02.000Z",
			}),
		);
		state = reduceYardExecution(
			state,
			ev({
				seq: 5,
				node_id: "rt-code",
				parent_id: "rt-all",
				node: { kind: "tool", name: "aux:code" },
				started_at: "2026-12-03T10:00:02.000Z",
			}),
		);
		state = reduceYardExecution(
			state,
			ev({
				seq: 6,
				phase: "completed",
				node_id: "rt-code",
				parent_id: "rt-all",
				node: { kind: "tool", name: "aux:code" },
				finished_at: "2026-12-03T10:00:12.000Z",
				result_preview: "LGTM",
				aux_thread_id: "aux-thread-code",
			}),
		);
		const live = state.live.get("trace-live") as YardTreeSnapshot;
		const timeline = buildYardTimeline(live, Date.parse("2026-12-03T10:00:20.000Z"));
		const [read, all] = timeline.root.children;
		expect(read).toMatchObject({ kind: "tool", status: "ok", durationMs: 250, observed: true });
		expect(read?.sections.map((s) => [s.key, s.value])).toEqual([
			["args", '{"path":"README.md"}'],
			["result", "# bound"],
		]);
		expect(all?.status).toBe("running");
		const [code, tests] = all?.children ?? [];
		expect(code).toMatchObject({
			status: "ok",
			threadId: "aux-thread-code",
			durationMs: 10000,
		});
		expect(tests?.status).toBe("pending");
		expect(formatDuration(timeline.durationMs)).toBe("20s");
	});

	it("keeps observed runtime steps when the durable result arrives", () => {
		let state = reduceYardExecution(EMPTY_YARD_STATE, ev({ tool_call_id: "call-live" }));
		state = reduceYardExecution(
			state,
			ev({
				seq: 2,
				node_id: "rt-aux",
				parent_id: "run-live",
				node: { kind: "tool", name: "aux:reviewer" },
			}),
		);
		state = reduceYardExecution(
			state,
			ev({
				seq: 3,
				phase: "failed",
				node_id: "rt-aux",
				parent_id: "run-live",
				node: { kind: "tool", name: "aux:reviewer" },
				summary: "reviewer crashed",
				aux_thread_id: "aux-thread-reviewer",
			}),
		);
		state = reduceYardExecution(state, ev({ seq: 4, phase: "completed" }));
		const reconciled = reconcileYardExecutions(state, [
			{
				role: "tool_call",
				content: JSON.stringify([
					{
						type: "tool_use",
						id: "call-live",
						name: "yard",
						input: {
							program: `function* main() { yield aux("reviewer", "go"); yield tool("x", {}); }`,
						},
					},
				]),
			},
			{
				role: "tool_result",
				tool_name: "call-live",
				content: JSON.stringify({ trace_id: "trace-live", result: "done" }),
			},
		]);
		const completed = reconciled.completed.find((t) => t.traceId === "trace-live");
		if (!completed) throw new Error("missing completed tree");
		expect(completed.resultPreview).toBe('"done"');
		const timeline = buildYardTimeline(completed);
		expect(timeline.reconstructed).toBe(false);
		// Only what actually ran is shown; the unexecuted static tool("x") guess is gone.
		expect(timeline.root.children).toHaveLength(1);
		expect(timeline.root.children[0]).toMatchObject({
			kind: "aux",
			detailLabel: "reviewer",
			status: "error",
			threadId: "aux-thread-reviewer",
		});
		expect(timeline.root.children[0]?.sections.find((s) => s.key === "error")?.value).toBe(
			"reviewer crashed",
		);
	});

	it("attaches runtime-only effects without a program under the root", () => {
		let state = reduceYardExecution(EMPTY_YARD_STATE, ev({}));
		state = reduceYardExecution(
			state,
			ev({
				seq: 2,
				node_id: "rt-infer",
				parent_id: "run-live",
				node: { kind: "inference", model: "opus" },
			}),
		);
		const timeline = buildYardTimeline(state.live.get("trace-live") as YardTreeSnapshot);
		expect(timeline.root.children.map((s) => [s.kind, s.detailLabel, s.status])).toEqual([
			["infer", "opus", "running"],
		]);
	});

	it("reports a lost terminal event on a finished run as settled, not running", () => {
		let state = reduceYardExecution(EMPTY_YARD_STATE, ev({}));
		state = reduceYardExecution(
			state,
			ev({ seq: 2, node_id: "rt-t", parent_id: "run-live", node: { kind: "tool", name: "t" } }),
		);
		state = reduceYardExecution(state, ev({ seq: 3, phase: "completed" }));
		const timeline = buildYardTimeline(state.completed[0] as YardTreeSnapshot);
		expect(timeline.root.children[0]?.status).toBe("settled");
	});
});

describe("formatDuration", () => {
	it("formats ms, seconds and minutes", () => {
		expect(formatDuration(undefined)).toBe("");
		expect(formatDuration(340)).toBe("340ms");
		expect(formatDuration(2500)).toBe("2.5s");
		expect(formatDuration(42000)).toBe("42s");
		expect(formatDuration(125000)).toBe("2m 5s");
	});
});
