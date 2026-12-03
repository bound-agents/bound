import { describe, expect, it } from "bun:test";
import type { YardTreeSnapshot } from "../tui/hooks/useYardExecutions";
import {
	buildFullscreenTranscriptItems,
	type FullscreenTranscriptItem,
} from "../tui/util/fullscreen-transcript";
import { messageFixture as msg, toolCall, toolResult } from "./tui-message-fixtures";

function snapshot(traceId: string, overrides: Partial<YardTreeSnapshot> = {}): YardTreeSnapshot {
	return {
		traceId,
		runId: `run-${traceId}`,
		phase: "started",
		nodes: [],
		...overrides,
	};
}

const keys = (items: FullscreenTranscriptItem[]) =>
	items.map((item) =>
		item.kind === "yard" ? `${item.key}${item.running ? "(live)" : "(done)"}` : item.key,
	);

describe("buildFullscreenTranscriptItems", () => {
	const user = msg({ id: "u1", role: "user", content: "go", created_at: "2026-12-01T00:00:00Z" });
	const call = {
		...toolCall("c1", [{ id: "tu-yard", name: "yard" }]),
		created_at: "2026-12-01T00:00:01Z",
	};
	const later = msg({
		id: "a1",
		role: "assistant",
		content: "meanwhile",
		created_at: "2026-12-01T00:00:05Z",
	});

	it("leads with the splash header", () => {
		expect(keys(buildFullscreenTranscriptItems([user], [], []))).toEqual(["splash", "u1"]);
		expect(keys(buildFullscreenTranscriptItems([user], [], [], { includeSplash: false }))).toEqual([
			"u1",
		]);
	});

	it("places a LIVE card right after its dispatching tool_call, not at the bottom", () => {
		const items = buildFullscreenTranscriptItems(
			[user, call, later],
			[snapshot("t1", { toolCallId: "tu-yard" })],
			[],
		);
		expect(keys(items)).toEqual(["splash", "u1", "c1", "yard:t1(live)", "a1"]);
	});

	it("replaces the tool_result row with the COMPLETED card", () => {
		const result = { ...toolResult("r1", "tu-yard"), created_at: "2026-12-01T00:00:09Z" };
		const items = buildFullscreenTranscriptItems(
			[user, call, later, result],
			[],
			[snapshot("t1", { toolCallId: "tu-yard", phase: "completed" })],
		);
		expect(keys(items)).toEqual(["splash", "u1", "c1", "a1", "yard:t1(done)"]);
	});

	it("keeps the same key across the live -> completed handoff", () => {
		const live = buildFullscreenTranscriptItems(
			[call],
			[snapshot("t1", { toolCallId: "tu-yard" })],
			[],
		);
		const done = buildFullscreenTranscriptItems(
			[call],
			[],
			[snapshot("t1", { toolCallId: "tu-yard", phase: "completed" })],
		);
		expect(live.find((i) => i.kind === "yard")?.key).toBe("yard:t1");
		expect(done.find((i) => i.kind === "yard")?.key).toBe("yard:t1");
	});

	it("falls back to the run's startedAt position without a matching call", () => {
		const items = buildFullscreenTranscriptItems(
			[user, later],
			[snapshot("t2", { startedAt: "2026-12-01T00:00:02Z" })],
			[],
		);
		expect(keys(items)).toEqual(["splash", "u1", "yard:t2(live)", "a1"]);
	});

	it("appends runs with no position information", () => {
		const items = buildFullscreenTranscriptItems([user], [snapshot("t3")], []);
		expect(keys(items)).toEqual(["splash", "u1", "yard:t3(live)"]);
	});

	it("interleaves live and completed runs in start order", () => {
		const call2 = {
			...toolCall("c2", [{ id: "tu-yard-2", name: "yard" }]),
			created_at: "2026-12-01T00:00:06Z",
		};
		const result1 = { ...toolResult("r1", "tu-yard"), created_at: "2026-12-01T00:00:04Z" };
		const items = buildFullscreenTranscriptItems(
			[user, call, result1, later, call2],
			[snapshot("t2", { toolCallId: "tu-yard-2", startedAt: "2026-12-01T00:00:06Z" })],
			[snapshot("t1", { toolCallId: "tu-yard", phase: "completed" })],
		);
		expect(keys(items)).toEqual([
			"splash",
			"u1",
			"c1",
			"yard:t1(done)",
			"a1",
			"c2",
			"yard:t2(live)",
		]);
	});

	it("never renders one trace twice", () => {
		const items = buildFullscreenTranscriptItems(
			[call],
			[snapshot("t1", { toolCallId: "tu-yard" })],
			[snapshot("t1", { toolCallId: "tu-yard", phase: "completed" })],
		);
		expect(keys(items)).toEqual(["splash", "c1", "yard:t1(done)"]);
	});
});
