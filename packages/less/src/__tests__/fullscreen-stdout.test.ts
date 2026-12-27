import { afterEach, describe, expect, it } from "bun:test";
import { SYNC_OUTPUT_BEGIN, SYNC_OUTPUT_END } from "../tui/util/fullscreen";
import { createFullscreenStdout, setFullscreenFrameOverlay } from "../tui/util/fullscreen-stdout";

function fakeStream() {
	const writes: unknown[] = [];
	return {
		writes,
		columns: 120,
		rows: 40,
		isTTY: true,
		write(chunk: unknown, ..._rest: unknown[]) {
			writes.push(chunk);
			return true;
		},
		size() {
			return this.writes.length;
		},
	};
}

afterEach(() => setFullscreenFrameOverlay(null));

describe("fullscreen stdout proxy (#322)", () => {
	it("splices the overlay before the ESU that ends an Ink frame", () => {
		const target = fakeStream();
		const out = createFullscreenStdout(target, () => () => ({ escapes: "IMG", cells: [] }));
		out.write(SYNC_OUTPUT_BEGIN);
		out.write("frame");
		out.write(SYNC_OUTPUT_END);
		out.write(`${SYNC_OUTPUT_BEGIN}frame2${SYNC_OUTPUT_END}`);
		expect(target.writes).toEqual([
			SYNC_OUTPUT_BEGIN,
			"frame",
			`IMG${SYNC_OUTPUT_END}`,
			`${SYNC_OUTPUT_BEGIN}frame2IMG${SYNC_OUTPUT_END}`,
		]);
	});

	it("erases cells an image left at the start of the next update, once (#1013)", () => {
		const target = fakeStream();
		let cells = [{ row: 3, col: 2, rows: 2, cols: 6 }];
		const out = createFullscreenStdout(target, () => () => ({ escapes: "", cells }));
		const frame = `${SYNC_OUTPUT_BEGIN}f${SYNC_OUTPUT_END}`;
		out.write(frame);
		out.write(frame);
		cells = [];
		out.write(SYNC_OUTPUT_BEGIN);
		out.write("f");
		out.write(SYNC_OUTPUT_END);
		out.write(frame);
		const erase = "\u001B7\u001B[0m\u001B[3;3H\u001B[6X\u001B[4;3H\u001B[6X\u001B8";
		expect(target.writes).toEqual([
			frame,
			frame,
			`${SYNC_OUTPUT_BEGIN}${erase}`,
			"f",
			SYNC_OUTPUT_END,
			frame,
		]);
	});

	it("erases nothing on the primary screen once the alternate screen closed", () => {
		const target = fakeStream();
		let cells = [{ row: 3, col: 2, rows: 2, cols: 6 }];
		const out = createFullscreenStdout(target, () => () => ({ escapes: "", cells }));
		const frame = `${SYNC_OUTPUT_BEGIN}f${SYNC_OUTPUT_END}`;
		out.write(frame);
		cells = [];
		out.write("\u001B[?1049l");
		out.write(frame);
		expect(target.writes).toEqual([frame, "\u001B[?1049l", frame]);
	});

	it("passes writes through untouched without an overlay or an ESU", () => {
		const target = fakeStream();
		const out = createFullscreenStdout(target, () => () => ({ escapes: "", cells: [] }));
		out.write(`a${SYNC_OUTPUT_END}`);
		const bytes = new Uint8Array([1, 2]);
		out.write(bytes);
		const live = createFullscreenStdout(target);
		live.write(`b${SYNC_OUTPUT_END}`);
		setFullscreenFrameOverlay(() => ({ escapes: "X", cells: [] }));
		live.write("no-esu");
		live.write(`c${SYNC_OUTPUT_END}`);
		expect(target.writes).toEqual([
			`a${SYNC_OUTPUT_END}`,
			bytes,
			`b${SYNC_OUTPUT_END}`,
			"no-esu",
			`cX${SYNC_OUTPUT_END}`,
		]);
	});

	it("reads every other property through to the real stream", () => {
		const target = fakeStream();
		const out = createFullscreenStdout(target);
		expect(out.columns).toBe(120);
		expect(out.rows).toBe(40);
		expect(out.isTTY).toBe(true);
		out.write("x");
		expect(out.size()).toBe(1);
	});
});
