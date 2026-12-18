import { describe, expect, it, vi } from "bun:test";
import { prewarmHighlighter } from "@bound/shared/syntax";
import React from "react";
import {
	observeViewportRowRenders,
	type ViewportRowRenderCause,
} from "../tui/components/ViewportRow";
import { sharedSpinnerClock } from "../tui/util/frame-clock";
import { BOUNDLESS_INK_RENDER_OPTIONS } from "../tui/util/ink-render-options";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { mountTerminal, tick } from "./ink-terminal-harness";
import { messageFixture as msg } from "./tui-message-fixtures";

/**
 * #761: a spinner tick must not re-render settled transcript rows. Only the
 * live card's header row owns the spinner clock, so a tick reaches that leaf.
 */

const history = Array.from({ length: 40 }, (_, i) =>
	msg({
		id: `m${i}`,
		role: i % 2 === 0 ? "user" : "assistant",
		content: `message number ${i} ${"lorem ipsum dolor sit amet ".repeat(3)}`,
		created_at: `2026-12-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
	}),
);

function props(): ChatViewProps {
	return {
		client: null,
		threadId: "thread-761",
		model: "gpt-4",
		connectionState: "connected",
		cwd: "/tmp/work",
		commitHash: "test-sha",
		messages: history,
		inFlightTools: new Map([
			[
				"c1",
				{
					toolName: "boundless_bash",
					startTime: Date.now(),
					args: { command: "bun test" },
					stdout: "line 1\nline 2",
				},
			],
		]),
		mcpServerCount: 0,
		bannerMessage: null,
		bannerType: null,
		ctrlCHint: null,
		isProcessing: true,
		onModelChange: vi.fn(),
		onModelPicker: vi.fn(),
		onAttachThread: vi.fn(),
		onMcpView: vi.fn(),
		onInspect: vi.fn(),
		onClear: vi.fn(),
		onBannerDismiss: vi.fn(),
		onSendMessage: vi.fn(),
	};
}

describe("live row isolation (#761)", () => {
	it("caps Ink's repaint rate and keeps the spinner tick outside its throttle window", () => {
		expect(BOUNDLESS_INK_RENDER_OPTIONS.maxFps).toBeLessThanOrEqual(15);
		// A tick shorter than Ink's frame interval gets coalesced with the next.
		expect(sharedSpinnerClock.intervalMs).toBeGreaterThanOrEqual(
			1000 / BOUNDLESS_INK_RENDER_OPTIONS.maxFps,
		);
		expect(sharedSpinnerClock.intervalMs).toBe(80);
	});

	it("a spinner tick re-renders the live header row, not settled transcript rows", async () => {
		// The lazy highlighter can invalidate the transcript cache. Start with
		// the same syntax state the view will have throughout the measurement.
		await prewarmHighlighter();
		const renders = new Map<string, number>();
		const liveCauses = new Map<ViewportRowRenderCause, number>();
		const stop = observeViewportRowRenders((key, cause) => {
			renders.set(key, (renders.get(key) ?? 0) + 1);
			if (key === "live:tool:c1") liveCauses.set(cause, (liveCauses.get(cause) ?? 0) + 1);
		});
		const base = props();
		const t = mountTerminal(React.createElement(ChatView, base), {
			// Fit the whole transcript: introducing a scrollbar at startup
			// changes the row width and legitimately re-renders the live header.
			rows: 200,
			columns: 120,
			debug: false,
			inkOptions: { interactive: true, incrementalRendering: true },
		});
		try {
			// Observe a mounted history row and a working spinner before
			// resetting the counters. Startup does not have a time budget.
			const ready = () => renders.has("m39") && (liveCauses.get("frame") ?? 0) > 0;
			const deadline = performance.now() + 10_000;
			while (!ready() && performance.now() < deadline) await tick(20);
			expect(ready()).toBe(true);
			renders.clear();
			liveCauses.clear();
			const windowStart = performance.now();
			await tick(300);
			// A parent re-render rebuilds the live tail with fresh line objects
			// but unchanged content (#793). The rows must not repaint for it.
			t.rerender(
				React.createElement(ChatView, { ...base, inFlightTools: new Map(base.inFlightTools) }),
			);
			await tick(800);
			const spinner = liveCauses.get("frame") ?? 0;
			const elapsedMs = performance.now() - windowStart;
			const settled = [...renders.entries()].filter(([key]) => !key.startsWith("live:"));
			// ~14 ticks in 1.1 s at 12.5 Hz; the header row repaints on each. A
			// loaded runner overshoots the sleep, so the ceiling follows the measured
			// window (#785): one repaint per elapsed tick plus slack. Repainting the
			// row more than once per tick exceeds it.
			const maxLive = Math.ceil(elapsedMs / sharedSpinnerClock.intervalMs) + 2;
			expect(spinner).toBeGreaterThanOrEqual(2);
			expect(spinner).toBeLessThanOrEqual(maxLive);
			expect(liveCauses.get("props") ?? 0).toBe(0);
			expect(settled).toEqual([]);
		} finally {
			t.unmount();
			stop();
		}
	}, 15_000);
});
