import { describe, expect, it } from "bun:test";
import { formatNotification, WARM_POKE_MARKER } from "@bound/agent";

describe("formatNotification", () => {
	it("formats proactive notifications from background tasks", () => {
		const result = formatNotification({
			type: "proactive",
			source_thread: "thread-123",
			content: "goose deep read completed",
		});
		// Per F2c (notification provenance): proactive payloads carry
		// agent-authored free-text from a sibling thread. The render
		// prefix must include a "background task" framing AND a
		// provenance marker that flags the content as unverified, so
		// the receiving agent doesn't read its sibling's narrative as
		// authoritative system state.
		expect(result).toContain("[notification from background task");
		expect(result).toContain("goose deep read completed");
	});

	it("handles proactive notification with empty content", () => {
		const result = formatNotification({
			type: "proactive",
			source_thread: "thread-123",
		});
		// Even with empty content, the provenance-marked prefix renders.
		// Just trim trailing whitespace from the empty content tail.
		expect(result).toContain("[notification from background task");
		expect(result).toContain("unverified");
	});

	it("formats task_complete notifications", () => {
		const result = formatNotification({
			type: "task_complete",
			task_name: "daily-summary",
			result: "3 items processed",
		});
		expect(result).toContain("daily-summary");
		expect(result).toContain("3 items processed");
	});

	it("formats introspect notifications with source thread", () => {
		const result = formatNotification({
			type: "introspect",
			source_thread: "thread-abc",
			content: "What do you think?",
		});
		// Same provenance contract as proactive — introspect content
		// is also agent-authored from a sibling thread.
		expect(result).toContain("[introspect request from thread thread-abc");
		expect(result).toContain("What do you think?");
	});

	it("tells a parent whose turn died about background work that finished (#955)", () => {
		const aux = formatNotification({
			type: "background_result",
			aux_thread: "aux-1",
			content: "the report",
		});
		expect(aux).toContain("aux-1");
		expect(aux).toContain("the report");
		const tool = formatNotification({
			type: "background_result",
			execution_id: "bg-1",
			content: "raw tool output",
		});
		expect(tool).toBe(
			"[notification] Background execution bg-1 finished, but the turn that started it was cut off before its call was saved, so its output is not available. Run it again if the output is still needed.",
		);
	});

	it("formats unknown notification types as JSON", () => {
		const result = formatNotification({
			type: "custom_thing",
			data: "hello",
		});
		expect(result).toContain("[notification]");
		expect(result).toContain("custom_thing");
	});

	it("formats cache_warm_poke notifications with the warm-poke marker (issue #10)", () => {
		const result = formatNotification({ type: "cache_warm_poke" });
		// The marker prefix is load-bearing: selectWarmPokeTargets counts prior
		// pokes via a `content LIKE '<marker>%'` query, so the rendered message
		// MUST begin with WARM_POKE_MARKER.
		expect(result.startsWith(WARM_POKE_MARKER)).toBe(true);
		// And it must tell the agent to do nothing.
		expect(result.toLowerCase()).toContain("no action is required");
		expect(result.toLowerCase()).toContain("stop immediately");
	});
});
