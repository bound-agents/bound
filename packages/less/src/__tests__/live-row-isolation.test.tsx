import { describe, expect, it, vi } from "bun:test";
import React from "react";
import { observeViewportRowRenders } from "../tui/components/ViewportRow";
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
	it("caps Ink's repaint rate and runs spinners at 4 Hz", () => {
		expect(BOUNDLESS_INK_RENDER_OPTIONS.maxFps).toBeLessThanOrEqual(15);
		expect(sharedSpinnerClock.intervalMs).toBe(250);
	});

	it("a spinner tick re-renders the live header row, not settled transcript rows", async () => {
		const renders = new Map<string, number>();
		const stop = observeViewportRowRenders((key) => {
			renders.set(key, (renders.get(key) ?? 0) + 1);
		});
		const t = mountTerminal(React.createElement(ChatView, props()), {
			rows: 40,
			columns: 120,
			debug: false,
			inkOptions: { interactive: true, incrementalRendering: true },
		});
		try {
			await tick(600);
			renders.clear();
			const windowStart = performance.now();
			await tick(1_100);
			const live = renders.get("live:tool:c1") ?? 0;
			const elapsedMs = performance.now() - windowStart;
			const settled = [...renders.entries()].filter(([key]) => !key.startsWith("live:"));
			// ~4 ticks in 1.1 s at 4 Hz; the header row repaints on each. A loaded
			// runner overshoots the sleep, so the ceiling follows the measured window
			// (#785): one repaint per elapsed tick plus slack, never a repaint storm.
			const maxLive = Math.ceil(elapsedMs / sharedSpinnerClock.intervalMs) + 2;
			expect(live).toBeGreaterThanOrEqual(2);
			expect(live).toBeLessThanOrEqual(maxLive);
			expect(settled).toEqual([]);
		} finally {
			t.unmount();
			stop();
		}
	}, 15_000);
});
