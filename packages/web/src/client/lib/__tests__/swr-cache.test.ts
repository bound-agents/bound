import { afterEach, describe, expect, it } from "bun:test";
import {
	clearSwrCache,
	fetchCached,
	invalidateCache,
	isCacheFresh,
	peekCache,
	setCache,
} from "../swr-cache";

afterEach(() => {
	clearSwrCache();
});

describe("swr-cache", () => {
	it("returns undefined on miss and stores fetched values for synchronous peek", async () => {
		expect(peekCache<string>("k1")).toBeUndefined();
		expect(isCacheFresh("k1")).toBe(false);

		const value = await fetchCached("k1", async () => "hello");
		expect(value).toBe("hello");
		expect(peekCache<string>("k1")).toBe("hello");
		expect(isCacheFresh("k1")).toBe(true);
	});

	it("skips refetching while an entry is within staleTimeMs", async () => {
		let calls = 0;
		const fetcher = async () => `v${++calls}`;

		expect(await fetchCached("k", fetcher, { staleTimeMs: 10_000 })).toBe("v1");
		expect(await fetchCached("k", fetcher, { staleTimeMs: 10_000 })).toBe("v1");
		expect(calls).toBe(1);
	});

	it("revalidates once staleTimeMs has elapsed or when force is true", async () => {
		let calls = 0;
		const fetcher = async () => `v${++calls}`;

		expect(await fetchCached("k", fetcher, { staleTimeMs: 0 })).toBe("v1");
		expect(await fetchCached("k", fetcher, { staleTimeMs: 0 })).toBe("v2");
		expect(await fetchCached("k", fetcher, { staleTimeMs: 60_000, force: true })).toBe("v3");
		expect(calls).toBe(3);
	});

	it("deduplicates concurrent in-flight fetches for the same key", async () => {
		let calls = 0;
		let release: ((v: string) => void) | null = null;
		const fetcher = () => {
			calls++;
			return new Promise<string>((resolve) => {
				release = resolve;
			});
		};

		const p1 = fetchCached("shared", fetcher);
		const p2 = fetchCached("shared", fetcher);
		expect(calls).toBe(1);

		release?.("ok");
		expect(await Promise.all([p1, p2])).toEqual(["ok", "ok"]);
	});

	it("preserves prior cached data when a background revalidation fails", async () => {
		setCache("k", "stale-good");
		await expect(
			fetchCached(
				"k",
				async () => {
					throw new Error("boom");
				},
				{ force: true },
			),
		).rejects.toThrow("boom");

		expect(peekCache<string>("k")).toBe("stale-good");
	});

	it("supports exact-key and prefix invalidation", () => {
		setCache("memory:graph", [1]);
		setCache("memory:meta", { a: 1 });
		setCache("tasks", [2]);

		invalidateCache("memory:");
		expect(peekCache("memory:graph")).toBeUndefined();
		expect(peekCache("memory:meta")).toBeUndefined();
		expect(peekCache("tasks")).toEqual([2]);

		invalidateCache("tasks");
		expect(peekCache("tasks")).toBeUndefined();
	});
});
