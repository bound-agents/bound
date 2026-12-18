import { describe, expect, it, vi } from "bun:test";
import { prewarmHighlighter } from "@bound/shared/syntax";
import React from "react";
import { BOUNDLESS_INK_RENDER_OPTIONS } from "../tui/util/ink-render-options";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { mountTerminal, tick } from "./ink-terminal-harness";
import { messageFixture as msg } from "./tui-message-fixtures";

/**
 * #693: while a tool or aux card runs, the spinner clock repaints the live
 * region (4 Hz since #761). Only the card's spinner/elapsed row
 * changes per tick, so a frame must rewrite that row, not the whole region.
 */

const ROWS = 54;
const COLUMNS = 175;

const history = Array.from({ length: 80 }, (_, i) =>
	msg({
		id: `m${i}`,
		role: i % 2 === 0 ? "user" : "assistant",
		content: `message number ${i} ${"lorem ipsum dolor sit amet ".repeat(4)}`,
		created_at: `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
	}),
);

function props(): ChatViewProps {
	return {
		client: null,
		threadId: "thread-693",
		model: "gpt-4",
		connectionState: "connected",
		cwd: "/tmp/work",
		commitHash: "test-sha",
		messages: history,
		inFlightTools: new Map([
			[
				"c1",
				{
					controller: new AbortController(),
					toolName: "boundless_bash",
					startTime: Date.now(),
					args: { command: "bun test" },
					stdout: "line 1\nline 2\nline 3",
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

/** Bytes Ink writes per frame once the view has settled. */
async function bytesPerFrame(incrementalRendering: boolean) {
	const t = mountTerminal(React.createElement(ChatView, props()), {
		rows: ROWS,
		columns: COLUMNS,
		debug: false,
		inkOptions: { interactive: true, incrementalRendering },
	});
	try {
		await tick(600);
		const start = t.stdout.writes.length;
		const cpu0 = process.cpuUsage();
		await tick(1_000);
		const cpu = process.cpuUsage(cpu0);
		const frames = t.stdout.writes.slice(start);
		const bytes = frames.reduce((n, w) => n + Buffer.byteLength(w), 0);
		return {
			frames: frames.length,
			perFrame: bytes / Math.max(1, frames.length),
			cpuMs: (cpu.user + cpu.system) / 1_000,
		};
	} finally {
		t.unmount();
	}
}

describe("live region redraw cost (#693)", () => {
	it("boundless renders incrementally", () => {
		expect(BOUNDLESS_INK_RENDER_OPTIONS.incrementalRendering).toBe(true);
	});

	it("a spinner tick rewrites the changed rows, not the whole live region", async () => {
		// The shiki singleton loads lazily (#668) and its landing recolors the
		// `bun test` args row and stdout block, a one-shot near-full-region write.
		// Cold, the load is kicked off by the first mount and can finish inside a
		// later measurement window on a slow runner (#794). Load it up front so
		// both windows count spinner-tick frames only.
		await prewarmHighlighter();
		const full = await bytesPerFrame(false);
		const incremental = await bytesPerFrame(true);
		console.log(
			`#693 ${ROWS}x${COLUMNS}: full ${full.frames} frames @ ${Math.round(full.perFrame)} B/frame, ${Math.round(full.cpuMs)} ms CPU/s; ` +
				`incremental ${incremental.frames} frames @ ${Math.round(incremental.perFrame)} B/frame, ${Math.round(incremental.cpuMs)} ms CPU/s`,
		);
		// The 4 Hz spinner clock (#761) keeps ticking in both modes; only the
		// bytes per frame differ.
		expect(full.frames).toBeGreaterThanOrEqual(3);
		expect(incremental.frames).toBeGreaterThanOrEqual(3);
		expect(incremental.perFrame).toBeLessThan(full.perFrame / 10);
	}, 15_000);
});
