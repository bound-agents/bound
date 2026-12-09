import { describe, expect, it } from "bun:test";
import { applyThreadTitleUpdate, needsTitleRefresh } from "../thread-title";

// #540: live `thread:updated` frames patch the open view's thread title.

describe("applyThreadTitleUpdate", () => {
	const thread = { id: "t-1", title: null as string | null, color: 3 };

	it("returns a patched copy when the update targets this thread", () => {
		const next = applyThreadTitleUpdate(thread, { thread_id: "t-1", title: "Generated" });
		expect(next).toEqual({ id: "t-1", title: "Generated", color: 3 });
		expect(next).not.toBe(thread);
	});

	it("returns the same object for another thread's update", () => {
		expect(applyThreadTitleUpdate(thread, { thread_id: "t-2", title: "x" })).toBe(thread);
	});

	it("returns the same object when the title is unchanged", () => {
		const titled = { ...thread, title: "Same" };
		expect(applyThreadTitleUpdate(titled, { thread_id: "t-1", title: "Same" })).toBe(titled);
	});

	it("passes through a missing thread", () => {
		expect(applyThreadTitleUpdate(null, { thread_id: "t-1", title: "x" })).toBeNull();
	});

	it("ignores malformed frames", () => {
		expect(applyThreadTitleUpdate(thread, { thread_id: "t-1" } as never)).toBe(thread);
		expect(applyThreadTitleUpdate(thread, null as never)).toBe(thread);
	});
});

describe("needsTitleRefresh", () => {
	it("is true only for a loaded thread without a title", () => {
		expect(needsTitleRefresh({ title: null })).toBe(true);
		expect(needsTitleRefresh({ title: "  " })).toBe(true);
		expect(needsTitleRefresh({ title: "Named" })).toBe(false);
		expect(needsTitleRefresh(null)).toBe(false);
	});
});
