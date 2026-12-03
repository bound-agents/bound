import { describe, expect, it } from "bun:test";
import type { ChatParams, CountTokensOptions } from "@bound/llm";
import { countTokensBounded } from "../provider-token-count";

const params: ChatParams = { messages: [{ role: "user", content: "hi" }] };

describe("countTokensBounded", () => {
	it("returns null when the backend has no countTokens", async () => {
		expect(await countTokensBounded({}, params)).toBeNull();
	});

	it("returns the provider count", async () => {
		let seen: CountTokensOptions | undefined;
		const n = await countTokensBounded(
			{
				countTokens: async (_p, opts) => {
					seen = opts;
					return 321;
				},
			},
			params,
		);
		expect(n).toBe(321);
		expect(seen?.signal).toBeInstanceOf(AbortSignal);
	});

	it("falls back to null when the provider count is null", async () => {
		expect(await countTokensBounded({ countTokens: async () => null }, params)).toBeNull();
	});

	it("falls back to null on a rejected or synchronously throwing count", async () => {
		expect(
			await countTokensBounded(
				{
					countTokens: async () => {
						throw new Error("boom");
					},
				},
				params,
			),
		).toBeNull();
		expect(
			await countTokensBounded(
				{
					countTokens: () => {
						throw new Error("sync boom");
					},
				},
				params,
			),
		).toBeNull();
	});

	it("rejects non-finite / negative counts", async () => {
		expect(await countTokensBounded({ countTokens: async () => Number.NaN }, params)).toBeNull();
		expect(await countTokensBounded({ countTokens: async () => -5 }, params)).toBeNull();
	});

	it("times out, aborts the count, and returns null", async () => {
		let signal: AbortSignal | undefined;
		const started = Date.now();
		const n = await countTokensBounded(
			{
				countTokens: (_p, opts) => {
					signal = opts?.signal;
					return new Promise<number>(() => {});
				},
			},
			params,
			{ timeoutMs: 30 },
		);
		expect(n).toBeNull();
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(signal?.aborted).toBe(true);
	});

	it("skips the count when the parent signal is already aborted", async () => {
		const ac = new AbortController();
		ac.abort();
		let called = false;
		const n = await countTokensBounded(
			{
				countTokens: async () => {
					called = true;
					return 1;
				},
			},
			params,
			{ signal: ac.signal },
		);
		expect(n).toBeNull();
		expect(called).toBe(false);
	});

	it("propagates a parent abort into the count signal", async () => {
		const ac = new AbortController();
		let signal: AbortSignal | undefined;
		const pending = countTokensBounded(
			{
				countTokens: (_p, opts) => {
					signal = opts?.signal;
					return new Promise<number | null>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(null));
					});
				},
			},
			params,
			{ signal: ac.signal, timeoutMs: 5_000 },
		);
		ac.abort();
		expect(await pending).toBeNull();
		expect(signal?.aborted).toBe(true);
	});
});
