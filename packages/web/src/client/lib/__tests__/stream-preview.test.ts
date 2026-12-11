import { describe, expect, it } from "bun:test";
import {
	applyStreamPreviewChunk,
	createStreamPreview,
	type FrameScheduler,
	shouldSmoothWebStream,
} from "../stream-preview";

function manualFrames() {
	let next = 1;
	const queued = new Map<number, () => void>();
	let t = 0;
	const scheduler: FrameScheduler = {
		request: (cb) => {
			const id = next++;
			queued.set(id, cb);
			return id;
		},
		cancel: (h) => {
			queued.delete(h as number);
		},
	};
	return {
		scheduler,
		now: () => t,
		get queued() {
			return queued.size;
		},
		frame(ms = 16) {
			t += ms;
			const cbs = [...queued.values()];
			queued.clear();
			for (const cb of cbs) cb();
		},
	};
}

function setup(enabled = true) {
	const frames = manualFrames();
	const updates: Array<[string, string]> = [];
	const preview = createStreamPreview({
		enabled,
		now: frames.now,
		scheduler: frames.scheduler,
		onUpdate: (text, reasoning) => updates.push([text, reasoning]),
	});
	return { frames, updates, preview };
}

describe("createStreamPreview (#587)", () => {
	it("reveals text and reasoning over animation frames and stops when drained", () => {
		const { frames, updates, preview } = setup();
		preview.pushReasoning("r".repeat(300));
		preview.pushText("t".repeat(300));
		expect(updates).toEqual([]);
		expect(frames.queued).toBe(1);
		frames.frame();
		const [text, reasoning] = updates.at(-1) ?? ["", ""];
		expect(text.length).toBeGreaterThan(0);
		expect(text.length).toBeLessThan(300);
		expect(reasoning.length).toBeGreaterThan(0);
		for (let i = 0; i < 100 && preview.pending; i++) frames.frame();
		expect(preview.pending).toBe(false);
		expect(updates.at(-1)).toEqual(["t".repeat(300), "r".repeat(300)]);
		expect(frames.queued).toBe(0);
	});

	it("flush reveals everything synchronously and cancels the pending frame", () => {
		const { frames, updates, preview } = setup();
		preview.pushText("partial answer");
		preview.flush();
		expect(updates.at(-1)).toEqual(["partial answer", ""]);
		expect(frames.queued).toBe(0);
		expect(preview.pending).toBe(false);
	});

	it("reset clears the preview and drops the buffer (thread switch, persisted row)", () => {
		const { frames, updates, preview } = setup();
		preview.pushText("x".repeat(500));
		frames.frame();
		preview.reset();
		expect(updates.at(-1)).toEqual(["", ""]);
		expect(frames.queued).toBe(0);
		frames.frame();
		expect(updates.at(-1)).toEqual(["", ""]);
	});

	it("dispose stops the frame loop without reporting (unmount)", () => {
		const { frames, updates, preview } = setup();
		preview.pushText("abc");
		preview.dispose();
		expect(frames.queued).toBe(0);
		expect(updates).toEqual([]);
	});

	it("reports each delta immediately when smoothing is disabled", () => {
		const { frames, updates, preview } = setup(false);
		preview.pushText("Hello ");
		preview.pushText("world");
		preview.pushReasoning("hmm");
		preview.pushText("");
		expect(updates).toEqual([
			["Hello ", ""],
			["Hello world", ""],
			["Hello world", "hmm"],
		]);
		expect(frames.queued).toBe(0);
	});

	it("is disabled under the test runner by default", () => {
		expect(shouldSmoothWebStream()).toBe(false);
	});
});

describe("applyStreamPreviewChunk (#587)", () => {
	it("routes text and thinking deltas through the smoother", () => {
		const { frames, updates, preview } = setup();
		applyStreamPreviewChunk(preview, { type: "text", content: "t".repeat(300) });
		applyStreamPreviewChunk(preview, { type: "thinking", content: "r".repeat(300) });
		applyStreamPreviewChunk(preview, { type: "text", content: "" });
		applyStreamPreviewChunk(preview, null);
		expect(updates).toEqual([]);
		expect(frames.queued).toBe(1);
		expect(preview.pending).toBe(true);
	});

	it("flushes buffered text synchronously when the stream ends (done)", () => {
		const { frames, updates, preview } = setup();
		applyStreamPreviewChunk(preview, { type: "thinking", content: "r".repeat(400) });
		applyStreamPreviewChunk(preview, { type: "text", content: "t".repeat(400) });
		frames.frame();
		const [partial] = updates.at(-1) ?? ["", ""];
		expect(partial.length).toBeLessThan(400);
		applyStreamPreviewChunk(preview, { type: "done" });
		expect(updates.at(-1)).toEqual(["t".repeat(400), "r".repeat(400)]);
		expect(preview.pending).toBe(false);
		expect(frames.queued).toBe(0);
	});

	for (const type of ["tool_use_start", "tool_use_args", "tool_use_end"]) {
		it(`flushes buffered text synchronously on ${type}`, () => {
			const { frames, updates, preview } = setup();
			applyStreamPreviewChunk(preview, { type: "text", content: "before the tool" });
			expect(updates).toEqual([]);
			applyStreamPreviewChunk(preview, { type, content: '{"a":1}' });
			expect(updates.at(-1)).toEqual(["before the tool", ""]);
			expect(frames.queued).toBe(0);
		});
	}
});
