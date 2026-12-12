import { describe, expect, it } from "bun:test";
import { copyText } from "../../lib/clipboard";

// #631: the copy helper prefers the async clipboard and falls back to
// execCommand when the clipboard is unavailable or rejects.

describe("copyText", () => {
	it("uses navigator.clipboard when available", async () => {
		const writes: string[] = [];
		const ok = await copyText("hello", { writeText: async (t) => void writes.push(t) }, undefined);
		expect(ok).toBe(true);
		expect(writes).toEqual(["hello"]);
	});

	it("falls back to execCommand when the clipboard rejects", async () => {
		const appended: unknown[] = [];
		const fakeDoc = {
			body: { appendChild: (n: unknown) => appended.push(n) },
			createElement: () => ({
				value: "",
				style: {},
				setAttribute() {},
				select() {},
				remove() {},
			}),
			execCommand: (cmd: string) => cmd === "copy",
		} as unknown as Document;
		const ok = await copyText(
			"x",
			{
				writeText: async () => {
					throw new Error("denied");
				},
			},
			fakeDoc,
		);
		expect(ok).toBe(true);
		expect(appended).toHaveLength(1);
	});

	it("reports failure with no clipboard and no document", async () => {
		expect(await copyText("x", undefined, undefined)).toBe(false);
	});
});
