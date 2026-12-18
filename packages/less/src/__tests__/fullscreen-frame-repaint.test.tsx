import { describe, expect, it, vi } from "bun:test";
import React, { useState } from "react";
import { useFullscreenTerminal } from "../tui/hooks/useFullscreenTerminal";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { mountTerminal, tick } from "./ink-terminal-harness";
import { messageFixture as msg } from "./tui-message-fixtures";
import { VtScreen } from "./vt-screen";

/**
 * #780: in boundless the footer (connection dot + thread id, and the whole
 * key-hint row) and other unchanged rows went missing until a layout change
 * shifted every row. The alternate screen was entered by a raw stdout write
 * after Ink had painted its first frame on the primary screen, so Ink's
 * incremental diff believed rows were on screen that the fresh alt buffer
 * never got, and only repainted the parts of rows that later changed.
 */

const THREAD = "3f1c0a9e-1111-2222-3333-444455556666";
const ROWS = 40;
const COLUMNS = 150;
const words = (tag: string) => Array.from({ length: 60 }, (_, i) => `${tag}w${i}`);

const messages = [
	msg({ id: "u1", role: "user", content: "status?", created_at: "2026-12-01T00:00:00Z" }),
	msg({
		id: "a1",
		role: "assistant",
		content: `${words("A").join(" ")}\n\n${words("B").join(" ")}`,
		created_at: "2026-12-01T00:00:01Z",
	}),
];

let setModel: (model: string | null) => void = () => {};
let setBanner: (banner: string | null) => void = () => {};

function Session() {
	const [model, setM] = useState<string | null>(null);
	const [banner, setB] = useState<string | null>(null);
	setModel = setM;
	setBanner = setB;
	useFullscreenTerminal(THREAD, messages);
	const props: ChatViewProps = {
		client: null,
		threadId: THREAD,
		model,
		connectionState: "connected",
		cwd: "/tmp/work",
		commitHash: "test-sha",
		messages,
		inFlightTools: new Map(),
		mcpServerCount: 0,
		bannerMessage: banner,
		bannerType: banner ? "info" : null,
		ctrlCHint: null,
		isProcessing: false,
		onModelChange: vi.fn(),
		onModelPicker: vi.fn(),
		onAttachThread: vi.fn(),
		onMcpView: vi.fn(),
		onInspect: vi.fn(),
		onClear: vi.fn(),
		onBannerDismiss: vi.fn(),
		onSendMessage: vi.fn(),
	};
	return React.createElement(ChatView, props);
}

describe("fullscreen frame stays painted (#780)", () => {
	it("keeps the footer and every wrapped row on screen through layout changes", async () => {
		const t = mountTerminal(React.createElement(Session), {
			rows: ROWS,
			columns: COLUMNS,
			debug: false,
			inkOptions: { interactive: true, incrementalRendering: true },
		});
		const vt = new VtScreen(ROWS, COLUMNS);
		let seen = 0;
		const screen = () => {
			for (; seen < t.stdout.writes.length; seen++) vt.write(t.stdout.writes[seen]);
			return vt.lines().join("\n");
		};
		const missing = (text: string) => {
			const tokens = new Set(text.split(/\s+/));
			return [THREAD, "/help", "Ctrl-C", ...words("A"), ...words("B")].filter(
				(word) => !tokens.has(word),
			);
		};
		try {
			await tick(800);
			const frames: Array<[string, string[]]> = [["settled", missing(screen())]];
			// The status row changes after mount (the model resolves), as in a live session.
			setModel("claude-opus-5-5");
			await tick(400);
			frames.push(["model resolved", missing(screen())]);
			expect(screen()).toContain("claude-opus-5-5");
			setBanner("image staged");
			await tick(400);
			frames.push(["banner", missing(screen())]);
			setBanner(null);
			await tick(400);
			frames.push(["banner cleared", missing(screen())]);
			t.stdout.resize(ROWS, 120);
			vt.resize(ROWS, 120);
			await tick(600);
			frames.push(["resized", missing(screen())]);
			expect(frames).toEqual(frames.map(([label]) => [label, []]));
		} finally {
			t.unmount();
		}
	}, 20_000);
});
