import { describe, expect, it } from "bun:test";
import { RecentKeys } from "../recent-keys";

describe("RecentKeys", () => {
	it("reports a key present until its expiry", () => {
		let now = 1_000;
		const keys = new RecentKeys(10, () => now);
		keys.add("a", 2_000);
		expect(keys.has("a")).toBe(true);
		now = 2_000;
		expect(keys.has("a")).toBe(false);
		expect(keys.size).toBe(0);
	});

	it("evicts oldest-inserted keys past the cap", () => {
		const keys = new RecentKeys(3, () => 0);
		for (const key of ["a", "b", "c", "d"]) keys.add(key, 10);
		expect(keys.size).toBe(3);
		expect(keys.has("a")).toBe(false);
		expect(keys.has("d")).toBe(true);
	});

	it("re-adding a key refreshes its position and expiry", () => {
		let now = 0;
		const keys = new RecentKeys(2, () => now);
		keys.add("a", 10);
		keys.add("b", 10);
		keys.add("a", 50);
		keys.add("c", 10);
		expect(keys.has("b")).toBe(false);
		expect(keys.has("a")).toBe(true);
		now = 20;
		expect(keys.has("a")).toBe(true);
		expect(keys.has("c")).toBe(false);
	});

	it("stays bounded across many distinct keys", () => {
		const keys = new RecentKeys(100, () => 0);
		for (let i = 0; i < 10_000; i++) keys.add(`k${i}`, 1);
		expect(keys.size).toBe(100);
		expect(keys.has("k9999")).toBe(true);
	});

	it("rejects a non-positive cap", () => {
		expect(() => new RecentKeys(0)).toThrow(RangeError);
	});
});
