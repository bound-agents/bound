import { describe, expect, it } from "bun:test";
import { Box, Text } from "ink";
import { useState } from "react";
import { useFullscreenTerminal } from "../tui/hooks/useFullscreenTerminal";
import { mountTerminal, tick } from "./ink-terminal-harness";
import { VtScreen } from "./vt-screen";

/**
 * #780: the alternate screen used to be entered by a raw stdout write from a
 * mount effect, after Ink had already painted its first frame on the primary
 * screen. Ink's incremental writer still believed that frame was on screen,
 * so on the fresh alternate buffer it painted only rows (and, through
 * line-update, only the row suffixes) that changed afterwards: the footer's
 * connection dot and thread id, before the model name, and the whole key-hint
 * row stayed blank until some layout change rewrote every row.
 */

const THREAD = "3f1c0a9e-1111-2222-3333-444455556666";
let setModel: (model: string) => void = () => {};

function Screen() {
	const [model, setM] = useState("default");
	setModel = setM;
	useFullscreenTerminal(THREAD, []);
	return (
		<Box flexDirection="column">
			<Text>
				● {THREAD} · {model}
			</Text>
			<Text>/help more /model model /attach thread Ctrl-C exit</Text>
		</Box>
	);
}
describe("fullscreen entry repaints Ink's frame (#780)", () => {
	it("paints every row on the alternate screen, including rows that never change", async () => {
		const t = mountTerminal(<Screen />, {
			rows: 20,
			columns: 100,
			debug: false,
			inkOptions: { interactive: true, incrementalRendering: true },
		});
		const vt = new VtScreen(20, 100);
		let seen = 0;
		const screen = () => {
			for (; seen < t.stdout.writes.length; seen++) vt.write(t.stdout.writes[seen]);
			return vt.lines();
		};
		try {
			await tick(200);
			expect(screen()).toContain(`● ${THREAD} · default`);
			expect(screen()).toContain("/help more /model model /attach thread Ctrl-C exit");
			// Only the model segment changes; the row's prefix and the hint row
			// must already be on the alternate screen.
			setModel("claude-opus-5-5");
			await tick(200);
			expect(screen()).toContain(`● ${THREAD} · claude-opus-5-5`);
			expect(screen()).toContain("/help more /model model /attach thread Ctrl-C exit");
		} finally {
			t.unmount();
		}
	}, 10_000);
});
