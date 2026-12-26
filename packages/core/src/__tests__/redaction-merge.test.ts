/** #914: how a redacted row combines with a version that still has the text. */
import { describe, expect, it } from "bun:test";
import { mergeRedaction } from "../redaction-merge";

const T1 = "2026-01-01T00:00:01.000Z";
const T2 = "2026-01-01T00:00:02.000Z";
const redacted = (modified_at: string | null) => ({
	id: "x",
	content: "[redacted]",
	metadata: "old",
	modified_at,
});
const text = (modified_at: string | null) => ({
	id: "x",
	content: "secret",
	metadata: "new",
	modified_at,
});

describe("mergeRedaction", () => {
	it("keeps the redaction and the newer version's other columns, from either side", () => {
		const merged = {
			id: "x",
			content: "[redacted]",
			metadata: "new",
			modified_at: "2026-01-01T00:00:02.001Z",
		};
		expect(mergeRedaction("messages", redacted(T1), text(T2))).toEqual(merged);
		expect(mergeRedaction("messages", text(T2), redacted(T1))).toEqual(merged);
	});

	it("discards older or unversioned text, and leaves a newer redaction to the reducer", () => {
		expect(mergeRedaction("messages", redacted(T2), text(T1))).toBeNull();
		expect(mergeRedaction("messages", redacted(T2), text(null))).toBeNull();
		expect(mergeRedaction("messages", text(T1), redacted(T2))).toBeUndefined();
	});

	it("leaves two redacted versions, two unredacted ones and other tables alone", () => {
		expect(mergeRedaction("messages", redacted(T1), redacted(T2))).toBeUndefined();
		expect(mergeRedaction("messages", text(T1), text(T2))).toBeUndefined();
		const title = (modified_at: string, value: string) => ({ id: "x", title: value, modified_at });
		expect(mergeRedaction("threads", title(T1, "[redacted]"), title(T2, "new"))).toBeUndefined();
	});

	it("owns a memory's value and deleted flag only when both say it was redacted", () => {
		const memory = (value: string, deleted: number, modified_at: string, tier: string) => ({
			id: "x",
			value,
			deleted,
			tier,
			modified_at,
		});
		const erased = memory("[redacted]", 1, T1, "default");
		const reused = memory("secret", 0, T2, "pinned");
		const merged = memory("[redacted]", 1, "2026-01-01T00:00:02.001Z", "pinned");
		expect(mergeRedaction("semantic_memory", erased, reused)).toEqual(merged);
		expect(mergeRedaction("semantic_memory", reused, erased)).toEqual(merged);
		for (const ordinary of [
			memory("[redacted]", 0, T1, "default"),
			memory("text", 1, T1, "default"),
		])
			expect(mergeRedaction("semantic_memory", ordinary, reused)).toBeUndefined();
	});

	it.each([
		"2026-01-01T00:00:02Z",
		"2026-01-01 00:00:02",
		"2026-01-01T09:00:02+09:00",
		"not a date",
	])("sorts after a version written as %s", (version) => {
		const merged = mergeRedaction("messages", redacted("2026"), {
			...text(version),
		});
		expect(String(merged?.modified_at) > version).toBe(true);
	});
});
