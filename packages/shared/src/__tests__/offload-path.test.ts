import { describe, expect, it } from "bun:test";
import { offloadToolResultPath } from "../offload-path";

describe("offloadToolResultPath", () => {
	it("names the thread and the tool call under /home/user/.tool-results/", () => {
		expect(offloadToolResultPath("thread-1", "tool-abc-123")).toBe(
			"/home/user/.tool-results/thread-1/tool-abc-123.txt",
		);
	});

	it.each([
		"../../../etc/passwd",
		"..",
		".",
		"",
		"a/b",
		"a\\b",
		"a b\nc",
		"it's",
		"nul\0byte",
		"x".repeat(5_000),
	])("keeps a provider's call id %j inside the thread's directory", (id) => {
		const path = offloadToolResultPath("thread-1", id);
		expect(path).toMatch(
			/^\/home\/user\/\.tool-results\/thread-1\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\.txt$/,
		);
		expect(offloadToolResultPath("thread-1", id)).toBe(path);
	});

	it("keeps unsafe ids that clean up to the same text apart", () => {
		const paths = ["a/b", "a\\b", "a b", "a_b"].map((id) => offloadToolResultPath("t", id));
		expect(new Set(paths).size).toBe(4);
	});
});
