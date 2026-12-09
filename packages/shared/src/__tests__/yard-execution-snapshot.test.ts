import { describe, expect, it } from "bun:test";
import type { YardExecutionEvent } from "../types";
import {
	boundYardExecutionSnapshot,
	readYardExecutionSnapshot,
	YARD_EXECUTION_METADATA_KEY,
	YARD_EXECUTION_SNAPSHOT_VERSION,
	type YardExecutionSnapshot,
	YardSnapshotCollector,
} from "../yard-execution-snapshot";

type Ev = Omit<YardExecutionEvent, "thread_id" | "trace_id">;

function ev(partial: Partial<Ev> & Pick<Ev, "node_id" | "seq" | "phase" | "node">): Ev {
	return { run_id: "run-1", parent_id: null, ...partial };
}

function snapshotOf(nodes: YardExecutionSnapshot["nodes"]): YardExecutionSnapshot {
	return {
		version: YARD_EXECUTION_SNAPSHOT_VERSION,
		trace_id: "trace-1",
		run_id: "run-1",
		phase: "completed",
		nodes,
	};
}

describe("YardSnapshotCollector", () => {
	it("folds started/terminal events without erasing earlier facts", () => {
		const c = new YardSnapshotCollector();
		c.record(
			ev({
				node_id: "run-1",
				seq: 1,
				phase: "started",
				node: { kind: "run", depth: 0 },
				started_at: "2026-01-01T00:00:00.000Z",
				input_preview: "{}",
			}),
		);
		c.record(
			ev({
				node_id: "aux-1",
				parent_id: "run-1",
				seq: 2,
				phase: "started",
				node: { kind: "tool", name: "aux:reviewer" },
				started_at: "2026-01-01T00:00:01.000Z",
			}),
		);
		c.record(
			ev({
				node_id: "aux-1",
				parent_id: "run-1",
				seq: 3,
				phase: "started",
				node: { kind: "tool", name: "aux:reviewer" },
				started_at: "2026-01-01T00:00:01.000Z",
				aux_thread_id: "thread-9",
			}),
		);
		c.record(
			ev({
				node_id: "aux-1",
				parent_id: "run-1",
				seq: 4,
				phase: "failed",
				node: { kind: "tool", name: "aux:reviewer" },
				finished_at: "2026-01-01T00:00:02.000Z",
				summary: "boom",
			}),
		);
		// Stale replay is ignored.
		c.record(ev({ node_id: "aux-1", seq: 2, phase: "started", node: { kind: "tool", name: "x" } }));
		const [root, aux] = c.list();
		expect(root).toMatchObject({ id: "run-1", start_seq: 1, input_preview: "{}" });
		expect(aux).toEqual({
			id: "aux-1",
			parent_id: "run-1",
			run_id: "run-1",
			node: { kind: "tool", name: "aux:reviewer" },
			phase: "failed",
			start_seq: 2,
			seq: 4,
			started_at: "2026-01-01T00:00:01.000Z",
			finished_at: "2026-01-01T00:00:02.000Z",
			summary: "boom",
			aux_thread_id: "thread-9",
		});
	});
});

describe("boundYardExecutionSnapshot", () => {
	const root = {
		id: "run-1",
		parent_id: null,
		run_id: "run-1",
		node: { kind: "run" as const, depth: 0 },
		phase: "completed" as const,
		start_seq: 1,
		seq: 99,
	};

	it("returns the snapshot untouched when it fits", () => {
		const snap = snapshotOf([root]);
		expect(boundYardExecutionSnapshot(snap)).toEqual(snap);
	});

	it("clamps previews to the preview budget and records it", () => {
		const snap = snapshotOf([{ ...root, result_preview: "x".repeat(5000) }]);
		const out = boundYardExecutionSnapshot(snap, { previewChars: 100 });
		expect(out.nodes[0]?.result_preview?.length).toBe(100);
		expect(out.nodes[0]?.result_preview).toContain("truncated");
		expect(out.truncated).toEqual({ preview_chars: 100 });
	});

	it("drops previews, then tail nodes, to stay under the byte budget; root survives", () => {
		const leaves = Array.from({ length: 400 }, (_, i) => ({
			id: `leaf-${i}`,
			parent_id: "run-1",
			run_id: "run-1",
			node: { kind: "tool" as const, name: "query" },
			phase: "completed" as const,
			start_seq: i + 2,
			seq: i + 2,
			result_preview: "r".repeat(500),
		}));
		const out = boundYardExecutionSnapshot(snapshotOf([root, ...leaves]), {
			previewChars: 200,
			maxBytes: 8 * 1024,
		});
		const bytes = new TextEncoder().encode(JSON.stringify(out)).length;
		expect(bytes).toBeLessThanOrEqual(8 * 1024);
		expect(out.nodes[0]?.id).toBe("run-1");
		expect(out.nodes.every((n) => n.result_preview === undefined)).toBe(true);
		expect(out.truncated?.previews_dropped).toBe(true);
		expect(out.truncated?.dropped_nodes).toBe(401 - out.nodes.length);
		expect(out.truncated?.dropped_nodes).toBeGreaterThan(0);
		// Kept nodes are the earliest-started prefix.
		expect(out.nodes.at(-1)?.id).toBe(`leaf-${out.nodes.length - 2}`);
	});
});

describe("readYardExecutionSnapshot", () => {
	it("round-trips through JSON-string metadata", () => {
		const snap = boundYardExecutionSnapshot(
			snapshotOf([
				{
					id: "run-1",
					parent_id: null,
					run_id: "run-1",
					node: { kind: "run", depth: 0 },
					phase: "completed",
					start_seq: 1,
					seq: 5,
				},
				{
					id: "all-1",
					parent_id: "run-1",
					run_id: "run-1",
					node: { kind: "all" },
					phase: "completed",
					start_seq: 2,
					seq: 4,
				},
			]),
		);
		const metadata = JSON.stringify({ [YARD_EXECUTION_METADATA_KEY]: snap, aux_threads: [] });
		expect(readYardExecutionSnapshot(metadata)).toEqual(snap);
		expect(readYardExecutionSnapshot(JSON.parse(metadata))).toEqual(snap);
	});

	it("returns null for legacy rows, unknown versions, and garbage", () => {
		expect(readYardExecutionSnapshot(null)).toBeNull();
		expect(readYardExecutionSnapshot("not json")).toBeNull();
		expect(readYardExecutionSnapshot({ aux_threads: [] })).toBeNull();
		expect(
			readYardExecutionSnapshot({
				[YARD_EXECUTION_METADATA_KEY]: { ...snapshotOf([]), version: 99 },
			}),
		).toBeNull();
	});

	it("skips malformed nodes", () => {
		const out = readYardExecutionSnapshot({
			[YARD_EXECUTION_METADATA_KEY]: {
				...snapshotOf([]),
				nodes: [
					{ id: 1 },
					{
						id: "ok",
						parent_id: null,
						run_id: "r",
						node: { kind: "all" },
						phase: "completed",
						start_seq: 1,
					},
				],
			},
		});
		expect(out?.nodes.map((n) => n.id)).toEqual(["ok"]);
	});
});
