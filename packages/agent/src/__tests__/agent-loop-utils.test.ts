import type { Database } from "bun:sqlite";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import { isTransientLLMError, shouldRetryRelayCall } from "@bound/loop";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import fc from "fast-check";
import {
	buildCommandOutput,
	clampMaxOutputTokens,
	convertDeltaMessages,
	createFileRefResolver,
	deltaRequiresColdReassembly,
	deriveCapabilityRequirements,
	getResolvedModelId,
	hasOrphanedToolCall,
	insertThreadMessage,
	resolveToolAnnotations,
} from "../agent-loop-utils";
import { compileDynamicPricing } from "../dynamic-pricing";
import type { ModelResolution } from "../model-resolution";
import { calculateTurnCost, calculateTurnCostBreakdown, resolveTurnCost } from "../turn-pricing";

// ---------------------------------------------------------------------------
// Test database setup
// ---------------------------------------------------------------------------
let db: Database;
let tmpDir: string;
const siteId = "test-site-0001";
const hostName = "test-host";

beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "helpers-test-"));
	db = createDatabase(join(tmpDir, "test.db"));
	applySchema(db);
});

afterAll(() => {
	db.close();
	cleanupTmpDirSync(tmpDir);
});

beforeEach(() => {
	db.exec("DELETE FROM messages");
	db.exec("DELETE FROM change_log");
});

// ---------------------------------------------------------------------------
// buildCommandOutput
// ---------------------------------------------------------------------------
describe("buildCommandOutput", () => {
	it("joins non-empty streams in stdout/stderr order", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1 }),
				fc.string({ minLength: 1 }),
				fc.option(fc.integer(), { nil: undefined }),
				(stdout, stderr, exitCode) => {
					expect(buildCommandOutput(stdout, stderr, exitCode)).toBe(`${stdout}\n${stderr}`);
				},
			),
		);
	});

	it("uses the one non-empty stream when the other is absent or empty", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1 }),
				fc.constantFrom<string | undefined>(undefined, ""),
				fc.option(fc.integer(), { nil: undefined }),
				(output, missingOrEmpty, exitCode) => {
					expect(buildCommandOutput(output, missingOrEmpty, exitCode)).toBe(output);
					expect(buildCommandOutput(missingOrEmpty, output, exitCode)).toBe(output);
				},
			),
		);
	});

	it("falls through absent and empty streams to the exit-status output", () => {
		fc.assert(
			fc.property(
				fc.constantFrom<string | undefined>(undefined, ""),
				fc.constantFrom<string | undefined>(undefined, ""),
				fc.integer({ min: -10_000, max: 10_000 }),
				(stdout, stderr, exitCode) => {
					expect(buildCommandOutput(stdout, stderr, exitCode)).toBe(
						exitCode === 0 ? "Command completed successfully" : `Exit code: ${exitCode}`,
					);
				},
			),
		);
	});

	it("treats an omitted exit code as successful when both streams are absent or empty", () => {
		for (const stdout of [undefined, ""]) {
			for (const stderr of [undefined, ""]) {
				expect(buildCommandOutput(stdout, stderr, undefined)).toBe(
					"Command completed successfully",
				);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// calculateTurnCost
// ---------------------------------------------------------------------------
describe("calculateTurnCost", () => {
	beforeAll(async () => {
		await compileDynamicPricing([
			{
				id: "gpt-5.6",
				priceFunction: `function price(turn) {
					const long = turn.inputTokens > 128000;
					return (turn.inputTokens * (long ? 2.5 : turn.pricesPerM.input)
						+ turn.outputTokens * (long ? 20 : turn.pricesPerM.output)
						+ turn.cacheReadTokens * turn.pricesPerM.cacheRead
						+ turn.cacheWriteTokens * turn.pricesPerM.cacheWrite) / 1e6;
				}`,
			},
			{
				id: "throws",
				priceFunction:
					"function price(t) { if (t.inputTokens > 10) throw new Error('bad'); return 0; }",
			},
			{
				id: "negative",
				priceFunction: "function price(t) { return t.inputTokens > 10 ? -1 : 0; }",
			},
			{ id: "nan", priceFunction: "function price(t) { return t.inputTokens > 10 ? NaN : 0; }" },
			{
				id: "infinity",
				priceFunction: "function price(t) { return t.inputTokens > 10 ? Infinity : 0; }",
			},
		]);
	});

	it("uses a dynamic price function for long-context pricing", () => {
		const cost = calculateTurnCost(
			"gpt-5.6",
			{
				inputTokens: 200_000,
				outputTokens: 10_000,
				cacheReadTokens: 50_000,
				cacheWriteTokens: 1_000,
			},
			[
				{
					id: "gpt-5.6",
					price_per_m_input: 1.25,
					price_per_m_output: 10,
					price_per_m_cache_read: 0.125,
					price_per_m_cache_write: 1.25,
					priceFunction: `function price(turn) {
					const long = turn.inputTokens > 128000;
					return (turn.inputTokens * (long ? 2.5 : turn.pricesPerM.input)
						+ turn.outputTokens * (long ? 20 : turn.pricesPerM.output)
						+ turn.cacheReadTokens * turn.pricesPerM.cacheRead
						+ turn.cacheWriteTokens * turn.pricesPerM.cacheWrite) / 1e6;
				}`,
				},
			],
		);
		expect(cost).toBeCloseTo(0.7075, 8);
	});

	it("falls back to static pricing when a dynamic price function throws", () => {
		const cost = calculateTurnCost(
			"throws",
			{ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null },
			[{ id: "throws", price_per_m_input: 3, priceFunction: "configured" }],
		);
		expect(cost).toBe(3);
	});

	it.each([
		["negative", "function price() { return -1; }"],
		["NaN", "function price() { return NaN; }"],
		["infinity", "function price() { return Infinity; }"],
	])("falls back to static pricing for %s dynamic results", (_label, priceFunction) => {
		const modelId = _label === "NaN" ? "nan" : _label;
		const cost = calculateTurnCost(
			modelId,
			{ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null },
			[{ id: modelId, price_per_m_input: 4, priceFunction }],
		);
		expect(cost).toBe(4);
	});
});

// ---------------------------------------------------------------------------
// calculateTurnCostBreakdown
// ---------------------------------------------------------------------------
describe("calculateTurnCostBreakdown", () => {
	it("splits static pricing into four parts that sum to calculateTurnCost", () => {
		const usage = {
			inputTokens: 1_000_000,
			outputTokens: 500_000,
			cacheReadTokens: 2_000_000,
			cacheWriteTokens: 100_000,
		};
		const backends = [
			{
				id: "static",
				price_per_m_input: 3,
				price_per_m_output: 15,
				price_per_m_cache_read: 0.3,
				price_per_m_cache_write: 3.75,
			},
		];
		const breakdown = calculateTurnCostBreakdown("static", usage, backends);
		expect(breakdown).not.toBeNull();
		expect(breakdown?.input).toBeCloseTo(3, 8);
		expect(breakdown?.output).toBeCloseTo(7.5, 8);
		expect(breakdown?.cacheRead).toBeCloseTo(0.6, 8);
		expect(breakdown?.cacheWrite).toBeCloseTo(0.375, 8);
		const sum =
			(breakdown?.input ?? 0) +
			(breakdown?.output ?? 0) +
			(breakdown?.cacheRead ?? 0) +
			(breakdown?.cacheWrite ?? 0);
		expect(sum).toBeCloseTo(calculateTurnCost("static", usage, backends), 8);
	});

	it("folds the 1h cache-write subset into cacheWrite", () => {
		const usage = {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 100_000,
			cacheWrite1hTokens: 40_000,
		};
		const backends = [{ id: "split", price_per_m_cache_write: 1, price_per_m_cache_write_1h: 2 }];
		const breakdown = calculateTurnCostBreakdown("split", usage, backends);
		// 60k at 1 + 40k at 2 = 60000/1e6 + 80000/1e6 = 0.06 + 0.08 = 0.14, all in cacheWrite.
		expect(breakdown?.cacheWrite).toBeCloseTo(0.14, 8);
		expect(breakdown?.input).toBe(0);
		expect(breakdown?.output).toBe(0);
		expect(breakdown?.cacheRead).toBe(0);
		const sum =
			(breakdown?.input ?? 0) +
			(breakdown?.output ?? 0) +
			(breakdown?.cacheRead ?? 0) +
			(breakdown?.cacheWrite ?? 0);
		expect(sum).toBeCloseTo(calculateTurnCost("split", usage, backends), 8);
	});

	it("returns null for a model with no static price and no callback", () => {
		const breakdown = calculateTurnCostBreakdown(
			"unpriced",
			{ inputTokens: 100, outputTokens: 50, cacheReadTokens: null, cacheWriteTokens: null },
			[{ id: "unpriced" }],
		);
		expect(breakdown).toBeNull();
	});

	it("returns null for a model absent from the backends list", () => {
		const breakdown = calculateTurnCostBreakdown(
			"missing",
			{ inputTokens: 100, outputTokens: 50, cacheReadTokens: null, cacheWriteTokens: null },
			[],
		);
		expect(breakdown).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// calculateTurnCost — 1h/5m cache-write split (Change A)
// ---------------------------------------------------------------------------
describe("calculateTurnCost 1h cache-write split", () => {
	it("bills the 1h subset at price_per_m_cache_write_1h and the rest at price_per_m_cache_write", () => {
		// 10_000 total cache-write tokens, 4_000 of them 1h. 1h priced 2x the 5m rate.
		const cost = calculateTurnCost(
			"split-model",
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 10_000,
				cacheWrite1hTokens: 4_000,
			},
			[
				{
					id: "split-model",
					price_per_m_cache_write: 1,
					price_per_m_cache_write_1h: 2,
				},
			],
		);
		// (6_000 * 1 + 4_000 * 2) / 1e6 = 14_000 / 1e6
		expect(cost).toBeCloseTo(14_000 / 1_000_000, 12);
	});

	it("falls back to price_per_m_cache_write for the 1h subset when price_per_m_cache_write_1h is unset", () => {
		const cost = calculateTurnCost(
			"no-1h-rate",
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 10_000,
				cacheWrite1hTokens: 4_000,
			},
			[{ id: "no-1h-rate", price_per_m_cache_write: 1 }],
		);
		// all 10_000 at rate 1
		expect(cost).toBeCloseTo(10_000 / 1_000_000, 12);
	});

	it("treats an unknown split (null / absent) as today's behavior — all at price_per_m_cache_write", () => {
		const withNull = calculateTurnCost(
			"unknown-split",
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 10_000,
				cacheWrite1hTokens: null,
			},
			[{ id: "unknown-split", price_per_m_cache_write: 1, price_per_m_cache_write_1h: 2 }],
		);
		const withAbsent = calculateTurnCost(
			"unknown-split",
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 10_000,
			},
			[{ id: "unknown-split", price_per_m_cache_write: 1, price_per_m_cache_write_1h: 2 }],
		);
		// null / absent 1h → everything at the 5m rate
		expect(withNull).toBeCloseTo(10_000 / 1_000_000, 12);
		expect(withAbsent).toBeCloseTo(10_000 / 1_000_000, 12);
	});

	it("passes cacheWrite1hTokens and pricesPerM.cacheWrite1h into the dynamic price callback", () => {
		const cost = calculateTurnCost(
			"dyn-split",
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 10_000,
				cacheWrite1hTokens: 4_000,
			},
			[
				{
					id: "dyn-split",
					price_per_m_cache_write: 1,
					price_per_m_cache_write_1h: 2,
					priceFunction: `function price(turn) {
						const oneH = turn.cacheWrite1hTokens;
						const rest = turn.cacheWriteTokens - oneH;
						return (rest * turn.pricesPerM.cacheWrite + oneH * turn.pricesPerM.cacheWrite1h) / 1e6;
					}`,
				},
			],
		);
		expect(cost).toBeCloseTo(14_000 / 1_000_000, 12);
	});
});

// ---------------------------------------------------------------------------
// resolveTurnCost — precedence (callback > static > provider > 0) (Change B)
// ---------------------------------------------------------------------------
describe("resolveTurnCost precedence", () => {
	beforeAll(async () => {
		// Register the gpt-5.6 price(turn) callback this block relies on, so the
		// precedence test does not depend on another describe's beforeAll ordering.
		await compileDynamicPricing([
			{
				id: "gpt-5.6",
				priceFunction: `function price(turn) {
					const long = turn.inputTokens > 128000;
					return (turn.inputTokens * (long ? 2.5 : turn.pricesPerM.input)
						+ turn.outputTokens * (long ? 20 : turn.pricesPerM.output)
						+ turn.cacheReadTokens * turn.pricesPerM.cacheRead
						+ turn.cacheWriteTokens * turn.pricesPerM.cacheWrite) / 1e6;
				}`,
			},
		]);
	});

	it("uses operator static pricing over a provider-reported cost", () => {
		const result = resolveTurnCost({
			modelId: "static-model",
			usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			backends: [{ id: "static-model", price_per_m_input: 5 }],
			providerCostUsd: 99,
		});
		// static wins: 1M * 5 / 1e6 = 5, not the provider's 99.
		expect(result.cost).toBeCloseTo(5, 10);
		// static path yields a component breakdown that sums to the cost.
		expect(result.breakdown).not.toBeNull();
		expect(result.breakdown?.input).toBeCloseTo(5, 10);
		expect(result.breakdown?.output).toBe(0);
	});

	it("falls through to the provider-reported cost when the backend has no explicit pricing", () => {
		const result = resolveTurnCost({
			modelId: "zero-priced",
			usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			backends: [{ id: "zero-priced" }],
			providerCostUsd: 0.42,
		});
		expect(result.cost).toBe(0.42);
		// provider-reported cost with no breakdown passed in → null breakdown.
		expect(result.breakdown).toBeNull();
	});

	it("carries a provider-reported breakdown through when supplied", () => {
		const result = resolveTurnCost({
			modelId: "zero-priced",
			usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			backends: [{ id: "zero-priced" }],
			providerCostUsd: 0.42,
			providerBreakdown: { input: 0.1, output: 0.3, cacheRead: 0.01, cacheWrite: 0.01 },
		});
		expect(result.cost).toBe(0.42);
		expect(result.breakdown).toEqual({
			input: 0.1,
			output: 0.3,
			cacheRead: 0.01,
			cacheWrite: 0.01,
		});
	});

	it("falls through to the provider cost for a model absent from the backends list", () => {
		const result = resolveTurnCost({
			modelId: "unknown",
			usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			backends: [],
			providerCostUsd: 0.1,
		});
		expect(result.cost).toBe(0.1);
		expect(result.breakdown).toBeNull();
	});

	it("records cost as unknown (null) when neither operator pricing nor any other source is present", () => {
		// Requirement 3: a backend with no price from any layer records cost as
		// unknown (null), NOT a misleading $0.
		const result = resolveTurnCost({
			modelId: "zero-priced",
			usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			backends: [{ id: "zero-priced" }],
			providerCostUsd: undefined,
		});
		expect(result.cost).toBeNull();
		expect(result.breakdown).toBeNull();
		expect(result.source).toBe("unknown");
	});

	it("prefers a price(turn) callback over both static pricing and the provider cost", () => {
		const result = resolveTurnCost({
			modelId: "gpt-5.6",
			usage: {
				inputTokens: 200_000,
				outputTokens: 10_000,
				cacheReadTokens: 50_000,
				cacheWriteTokens: 1_000,
			},
			// gpt-5.6 has a compiled price(turn) callback registered in beforeAll.
			backends: [{ id: "gpt-5.6", price_per_m_input: 1.25 }],
			providerCostUsd: 99,
		});
		// Long-context callback: input 200k > 128k → 2.5/M, output 10k at 20/M,
		// cache prices 0: (200000*2.5 + 10000*20)/1e6 = 0.7, not the provider's 99.
		expect(result.cost).toBeCloseTo(0.7, 8);
		// A plain-number callback yields no component split.
		expect(result.breakdown).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// resolveTurnCost — catalog-resolved pricing + context tiers (catalog slice)
// ---------------------------------------------------------------------------
describe("resolveTurnCost catalog pricing", () => {
	beforeAll(async () => {
		// A price(turn) callback that must still beat everything, incl. catalog.
		await compileDynamicPricing([
			{
				id: "callback-model",
				priceFunction: "function price(t) { return 0.123; }",
			},
		]);
	});

	const usage = {
		inputTokens: 1_000_000,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};

	it("prices from catalog pricing when the backend carries no explicit config price", () => {
		const result = resolveTurnCost({
			modelId: "cat",
			usage,
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { input_per_m: 3 },
			catalogPricingSource: "models_dev",
		});
		// 1M * 3 / 1e6 = 3, from the catalog.
		expect(result.cost).toBeCloseTo(3, 10);
		expect(result.source).toBe("models_dev");
		expect(result.breakdown?.input).toBeCloseTo(3, 10);
	});

	it("an explicit config price overrides catalog (models.dev) pricing", () => {
		const result = resolveTurnCost({
			modelId: "cat",
			usage,
			// Operator pins input to 5; catalog says 3. Operator wins.
			backends: [{ id: "cat", price_per_m_input: 5 }],
			providerCostUsd: undefined,
			catalogPricing: { input_per_m: 3 },
			catalogPricingSource: "models_dev",
		});
		expect(result.cost).toBeCloseTo(5, 10);
		expect(result.source).toBe("config");
	});

	it("an explicit config price of 0 overrides a nonzero catalog price", () => {
		const result = resolveTurnCost({
			modelId: "cat",
			usage,
			backends: [{ id: "cat", price_per_m_input: 0, price_per_m_output: 0 }],
			providerCostUsd: undefined,
			catalogPricing: { input_per_m: 3 },
			catalogPricingSource: "models_dev",
		});
		// Operator pinned 0 beats the catalog's 3.
		expect(result.cost).toBe(0);
		expect(result.source).toBe("config");
	});

	it("a price(turn) callback still wins over catalog pricing", () => {
		const result = resolveTurnCost({
			modelId: "callback-model",
			usage,
			backends: [{ id: "callback-model" }],
			providerCostUsd: undefined,
			catalogPricing: { input_per_m: 3 },
			catalogPricingSource: "models_dev",
		});
		expect(result.cost).toBeCloseTo(0.123, 8);
		expect(result.source).toBe("config_callback");
	});

	it("provider-published catalog pricing outranks models.dev for the same field", () => {
		// The catalog layer already merged provider over models.dev per field; the
		// cost layer just honors whatever source the catalog reports.
		const result = resolveTurnCost({
			modelId: "cat",
			usage,
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { input_per_m: 2 },
			catalogPricingSource: "provider",
		});
		expect(result.cost).toBeCloseTo(2, 10);
		expect(result.source).toBe("provider");
	});

	it("records cost as unknown (null) when no layer supplies a price", () => {
		const result = resolveTurnCost({
			modelId: "cat",
			usage,
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: undefined,
			catalogPricingSource: undefined,
		});
		expect(result.cost).toBeNull();
		expect(result.source).toBe("unknown");
		expect(result.breakdown).toBeNull();
	});

	it("a provider-reported done-chunk cost outranks catalog pricing (pre-stamped) ", () => {
		// When the provider driver already stamped a cost on the done chunk, that
		// realized cost wins over a catalog estimate — it reflects what was billed.
		const result = resolveTurnCost({
			modelId: "cat",
			usage,
			backends: [{ id: "cat" }],
			providerCostUsd: 0.5,
			catalogPricing: { input_per_m: 3 },
			catalogPricingSource: "models_dev",
		});
		expect(result.cost).toBe(0.5);
		expect(result.source).toBe("provider_reported");
		expect(result.source).toBe("provider_reported");
	});
});

// ---------------------------------------------------------------------------
// resolveTurnCost — per-lifetime cache-write pricing + estimate source (R-MC15)
// ---------------------------------------------------------------------------

describe("resolveTurnCost per-lifetime cache-write pricing (R-MC15)", () => {
	it("prices a reported write split per-lifetime from catalog prices", () => {
		// 400 tokens at the 5m/default price (2/M) + 600 at the 1h price (4/M).
		// 400*2/1e6 + 600*4/1e6 = 0.0008 + 0.0024 = 0.0032.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: 600,
				cacheWriteSplit: [
					{ ttl: "5m", tokens: 400 },
					{ ttl: "1h", tokens: 600 },
				],
			},
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { cache_write_5m_per_m: 2, cache_write_1h_per_m: 4 },
			catalogPricingSource: "provider",
		});
		expect(result.cost).toBeCloseTo(0.0032, 10);
		expect(result.breakdown?.cacheWrite).toBeCloseTo(0.0032, 10);
		// A fully-priced split is NOT an estimate.
		expect(result.source).toBe("provider");
	});

	it("marks the turn as `estimate` when write tokens are unsplit", () => {
		// No split reported: the whole cache-write total prices at the default
		// (5m) rate, which is an estimate of the real per-lifetime cost.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
			},
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { cache_write_5m_per_m: 2 },
			catalogPricingSource: "models_dev",
		});
		// 1000 * 2 / 1e6 = 0.002, priced at the default lifetime.
		expect(result.cost).toBeCloseTo(0.002, 10);
		expect(result.source).toBe("estimate");
	});

	it("prices an unsplit Responses write at its 30m protocol default as matched, not estimate (obj4)", () => {
		// The Responses endpoint reports a cache-write TOTAL but no per-lifetime split
		// (its usage carries no `{ttl,tokens}` breakdown, and the echo carries no token
		// count). The driver stamped the protocol's default lifetime (30m); the whole
		// unsplit total is attributed to that lifetime, which the catalog `cache_write`
		// rate prices as a lifetime-MATCHED figure — not an estimate. This is the fix
		// for a correctly-reported Responses write being mislabeled `estimate`.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
				// No split reported, but the route's protocol default lifetime is known.
				cacheWriteDefaultLifetime: "30m",
			},
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { cache_write_5m_per_m: 2 },
			catalogPricingSource: "provider",
		});
		expect(result.cost).toBeCloseTo(0.002, 10);
		expect(result.source).toBe("provider");
	});

	it("marks `estimate` when a split lifetime has no published price", () => {
		// The split names a 30m lifetime the catalog has no price for; those tokens
		// fall back to the default write price, so the turn is an estimate.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
				cacheWriteSplit: [{ ttl: "30m", tokens: 1000 }],
			},
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { cache_write_5m_per_m: 2 },
			catalogPricingSource: "models_dev",
		});
		expect(result.cost).toBeCloseTo(0.002, 10);
		expect(result.source).toBe("estimate");
	});

	it("matches a 30m split against a Responses route's 30m default lifetime (no estimate, obj3)", () => {
		// A Mantle-Responses turn correctly reports a 30m write. The route's protocol
		// default lifetime is 30m (not 5m), so the catalog `cache_write` rate is a
		// LIFETIME-MATCHED price for it, not a fallback — the turn is NOT an estimate.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
				cacheWriteSplit: [{ ttl: "30m", tokens: 1000 }],
				// The driver stamped its protocol's default cache lifetime onto the
				// done-chunk usage: the OpenAI Responses protocol's default is 30m.
				cacheWriteDefaultLifetime: "30m",
			},
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { cache_write_5m_per_m: 2 },
			catalogPricingSource: "provider",
		});
		// 1000 * 2 / 1e6 = 0.002, priced at the default-lifetime rate, lifetime-matched.
		expect(result.cost).toBeCloseTo(0.002, 10);
		expect(result.source).toBe("provider");
	});

	it("still estimates a 5m split on a Responses route whose default is 30m (obj3)", () => {
		// On a 30m-default route, a 5m split entry is NOT the default lifetime and has
		// no published 5m price, so it falls back to the default rate and flags estimate.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
				cacheWriteSplit: [{ ttl: "5m", tokens: 1000 }],
				cacheWriteDefaultLifetime: "30m",
			},
			backends: [{ id: "cat" }],
			providerCostUsd: undefined,
			catalogPricing: { cache_write_5m_per_m: 2 },
			catalogPricingSource: "provider",
		});
		expect(result.cost).toBeCloseTo(0.002, 10);
		expect(result.source).toBe("estimate");
	});
	it("does not mark `estimate` when a config override prices cache writes", () => {
		// An explicit operator price is authoritative, not an estimate, even with
		// an unsplit write.
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
			},
			backends: [{ id: "cat", price_per_m_cache_write: 3 }],
			providerCostUsd: undefined,
			catalogPricing: undefined,
			catalogPricingSource: undefined,
		});
		expect(result.cost).toBeCloseTo(0.003, 10);
		expect(result.source).toBe("config");
	});

	it("a provider-reported charge still outranks a per-lifetime estimate", () => {
		const result = resolveTurnCost({
			modelId: "cat",
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: null,
			},
			backends: [{ id: "cat" }],
			providerCostUsd: 0.9,
			catalogPricing: { cache_write_5m_per_m: 2 },
			catalogPricingSource: "models_dev",
		});
		expect(result.cost).toBe(0.9);
		expect(result.source).toBe("provider_reported");
	});
});

// ---------------------------------------------------------------------------
// resolveTurnCost — context-tier selection (requirement 2)
// ---------------------------------------------------------------------------
describe("resolveTurnCost context-tier selection", () => {
	// A models.dev-style catalog entry: base rate + one context tier at 272000.
	const catalogPricing = {
		input_per_m: 1,
		output_per_m: 4,
		cache_read_per_m: 0.1,
		cache_write_5m_per_m: 1.25,
		tiers: [
			{
				threshold: 272000,
				input_per_m: 2,
				output_per_m: 8,
				cache_read_per_m: 0.2,
				cache_write_5m_per_m: 2.5,
			},
		],
	};

	function priceAt(requestInput: number, requestCacheRead: number, requestCacheWrite: number) {
		return resolveTurnCost({
			modelId: "tiered",
			usage: {
				inputTokens: requestInput,
				outputTokens: 100_000,
				cacheReadTokens: requestCacheRead,
				cacheWriteTokens: requestCacheWrite,
			},
			backends: [{ id: "tiered" }],
			providerCostUsd: undefined,
			catalogPricing,
			catalogPricingSource: "models_dev",
		});
	}

	it("uses the base rate below the threshold", () => {
		// request size = input + cache_read + cache_write = 100000 < 272000 → base.
		const result = priceAt(100_000, 0, 0);
		// input 100000*1 + output 100000*4 = 0.1 + 0.4 = 0.5
		expect(result.cost).toBeCloseTo(0.5, 8);
	});

	it("uses the base rate exactly at the threshold (must strictly exceed)", () => {
		// request size = 272000, not > 272000 → base rate still applies.
		const result = priceAt(272_000, 0, 0);
		// input 272000*1 + output 100000*4 = 0.272 + 0.4 = 0.672
		expect(result.cost).toBeCloseTo(0.672, 8);
	});

	it("uses the tier rate above the threshold", () => {
		// request size = 272001 > 272000 → tier rate.
		const result = priceAt(272_001, 0, 0);
		// input 272001*2 + output 100000*8 = 0.544002 + 0.8 = 1.344002
		expect(result.cost).toBeCloseTo(1.344002, 6);
	});

	it("measures request size as input + cache_read + cache_write tokens", () => {
		// 200000 input + 60000 cache_read + 20000 cache_write = 280000 > 272000 → tier.
		const result = priceAt(200_000, 60_000, 20_000);
		// tier rates: input 200000*2 + output 100000*8 + cacheRead 60000*0.2 +
		//   cacheWrite 20000*2.5 = 0.4 + 0.8 + 0.012 + 0.05 = 1.262
		expect(result.cost).toBeCloseTo(1.262, 6);
	});

	it("an explicit config price overrides tiered catalog pricing entirely", () => {
		const result = resolveTurnCost({
			modelId: "tiered",
			usage: { inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			backends: [{ id: "tiered", price_per_m_input: 10 }],
			providerCostUsd: undefined,
			catalogPricing,
			catalogPricingSource: "models_dev",
		});
		// Config flat 10/M wins, no tier: 500000*10/1e6 = 5.
		expect(result.cost).toBeCloseTo(5, 8);
		expect(result.source).toBe("config");
	});
});

// ---------------------------------------------------------------------------
// getResolvedModelId
// ---------------------------------------------------------------------------
describe("getResolvedModelId", () => {
	it("returns modelId for every successful resolution kind", () => {
		const resolutions: ModelResolution[] = [
			{ kind: "local", backend: {} as never, modelId: "claude-opus" },
			{ kind: "remote", hosts: [], modelId: "claude-sonnet" },
		];
		for (const resolution of resolutions) {
			expect(getResolvedModelId(resolution)).toBe(resolution.modelId);
		}
	});
	it("returns 'unknown' for error resolution with no fallback", () => {
		const res: ModelResolution = {
			kind: "error",
			error: "no backends",
		};
		expect(getResolvedModelId(res)).toBe("unknown");
	});

	it("returns fallback for error resolution", () => {
		const res: ModelResolution = {
			kind: "error",
			error: "no backends",
		};
		expect(getResolvedModelId(res, "my-fallback")).toBe("my-fallback");
	});

	it("returns 'unknown' for null resolution", () => {
		expect(getResolvedModelId(null)).toBe("unknown");
	});
});

// ---------------------------------------------------------------------------
// deriveCapabilityRequirements
// ---------------------------------------------------------------------------
describe("deriveCapabilityRequirements", () => {
	const threadId = "thread-caps-test";

	it("returns tool_use when hasTools is true", () => {
		const req = deriveCapabilityRequirements(db, threadId, true);
		expect(req).toEqual({ tool_use: true });
	});

	it("returns undefined when no tools and no images", () => {
		const req = deriveCapabilityRequirements(db, threadId, false);
		expect(req).toBeUndefined();
	});

	it("detects vision requirement from image content blocks", () => {
		const imageContent = JSON.stringify([
			{ type: "text", text: "Look at this" },
			{ type: "image", source: { type: "base64", data: "abc" } },
		]);
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "user",
				content: imageContent,
				model_id: null,
				tool_name: null,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: hostName,
			},
			siteId,
		);

		const req = deriveCapabilityRequirements(db, threadId, false);
		expect(req).toEqual({ vision: true });
	});

	it("returns both tool_use and vision when applicable", () => {
		const imageContent = JSON.stringify([
			{ type: "image", source: { type: "base64", data: "abc" } },
		]);
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "user",
				content: imageContent,
				model_id: null,
				tool_name: null,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: hostName,
			},
			siteId,
		);

		const req = deriveCapabilityRequirements(db, threadId, true);
		expect(req).toEqual({ tool_use: true, vision: true });
	});

	it("ignores non-JSON content gracefully", () => {
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "user",
				content: "just plain text",
				model_id: null,
				tool_name: null,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: hostName,
			},
			siteId,
		);

		const req = deriveCapabilityRequirements(db, threadId, false);
		expect(req).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// insertThreadMessage
// ---------------------------------------------------------------------------
describe("insertThreadMessage", () => {
	const threadId = "thread-msg-test";

	it("stamps a call and its results in order when the clock does not advance", () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		try {
			const ids = (["tool_call", "tool_result", "tool_result"] as const).map((role) =>
				insertThreadMessage(
					db,
					{ threadId: "one-millisecond", role, content: role, hostOrigin: hostName },
					siteId,
				),
			);
			const stamps = ids.map(
				(id) =>
					(db.query("SELECT created_at FROM messages WHERE id = ?").get(id) as any).created_at,
			);
			expect(stamps).toEqual([
				"2026-01-01T00:00:00.000Z",
				"2026-01-01T00:00:00.001Z",
				"2026-01-01T00:00:00.002Z",
			]);
		} finally {
			setSystemTime();
		}
	});

	it("inserts a message and returns its id", () => {
		const id = insertThreadMessage(
			db,
			{
				threadId,
				role: "assistant",
				content: "Hello world",
				hostOrigin: hostName,
			},
			siteId,
		);

		expect(typeof id).toBe("string");
		const row = db.query("SELECT * FROM messages WHERE id = ?").get(id) as any;
		expect(row).not.toBeNull();
		expect(row.thread_id).toBe(threadId);
		expect(row.role).toBe("assistant");
		expect(row.content).toBe("Hello world");
		expect(row.host_origin).toBe(hostName);
	});

	it("sets model_id when provided", () => {
		const id = insertThreadMessage(
			db,
			{
				threadId,
				role: "assistant",
				content: "test",
				hostOrigin: hostName,
				modelId: "claude-opus",
			},
			siteId,
		);

		const row = db.query("SELECT model_id FROM messages WHERE id = ?").get(id) as any;
		expect(row.model_id).toBe("claude-opus");
	});

	it("writes supplied metadata in the insert changelog entry", () => {
		const id = insertThreadMessage(
			db,
			{
				threadId: "thread-metadata-test",
				role: "tool_result",
				content: "background placeholder",
				hostOrigin: hostName,
				metadata: { aux_thread: "aux-123", background: true },
			},
			siteId,
		);

		const row = db
			.query("SELECT metadata, created_at, modified_at FROM messages WHERE id = ?")
			.get(id) as {
			metadata: string;
			created_at: string;
			modified_at: string;
		};
		const change = db.query("SELECT row_data FROM change_log WHERE row_id = ?").get(id) as {
			row_data: string;
		};

		expect(JSON.parse(row.metadata)).toEqual({ aux_thread: "aux-123", background: true });
		expect(row.modified_at).toBe(row.created_at);
		expect(JSON.parse(change.row_data).metadata).toBe(row.metadata);
	});

	it("sets tool_name when provided", () => {
		const id = insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content: "result",
				hostOrigin: hostName,
				toolName: "tool-call-123",
			},
			siteId,
		);

		const row = db.query("SELECT tool_name FROM messages WHERE id = ?").get(id) as any;
		expect(row.tool_name).toBe("tool-call-123");
	});

	it("sets exit_code when provided", () => {
		const id = insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content: "error output",
				hostOrigin: hostName,
				exitCode: 1,
			},
			siteId,
		);

		const row = db.query("SELECT exit_code FROM messages WHERE id = ?").get(id) as any;
		expect(row.exit_code).toBe(1);
	});

	it("creates a changelog entry", () => {
		const countBefore = (db.query("SELECT COUNT(*) as c FROM change_log").get() as any).c;

		insertThreadMessage(
			db,
			{
				threadId,
				role: "alert",
				content: "test alert",
				hostOrigin: hostName,
			},
			siteId,
		);

		const countAfter = (db.query("SELECT COUNT(*) as c FROM change_log").get() as any).c;
		expect(countAfter).toBe(countBefore + 1);
	});
});

describe("isTransientLLMError", () => {
	it("returns true for http2 connection errors", () => {
		const err = new Error("http2 request did not get a response");
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for ECONNRESET", () => {
		const err = new Error("ECONNRESET");
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for socket hang up", () => {
		const err = new Error("socket hang up");
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for 'socket connection was closed unexpectedly'", () => {
		const err = new Error("The socket connection was closed unexpectedly");
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for 'socket connection was closed' wrapped as a provider LLMError (zai)", () => {
		// z.ai's undici transport closes mid-stream with this message. mapError
		// wraps it as an LLMError with no HTTP status code — a connection that
		// drops without a response is the textbook transient case.
		const { LLMError } = require("@bound/llm");
		const err = new LLMError(
			"zai request failed: The socket connection was closed unexpectedly",
			"zai",
			undefined,
			new Error("The socket connection was closed unexpectedly"),
		);
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns false for 'not valid JSON' — this is a 400 client error, not transient", () => {
		const err = new Error(
			"Bedrock request failed: The model returned the following errors: The request body is not valid JSON.",
		);
		expect(isTransientLLMError(err)).toBe(false);
	});

	it("returns false for LLMError with 4xx status code", () => {
		const { LLMError } = require("@bound/llm");
		const err = new LLMError("Bad request: blank text field", "bedrock", 400);
		expect(isTransientLLMError(err)).toBe(false);
	});

	it("returns false for LLMError with 422 status code even with transport-like message", () => {
		const { LLMError } = require("@bound/llm");
		const err = new LLMError("socket hang up during http2 request", "openai", 422);
		expect(isTransientLLMError(err)).toBe(false);
	});

	it("returns true for a 500 server fault (bedrock-mantle mid-stream server_error)", () => {
		// The Mantle endpoint intermittently 500s mid-response. The AI SDK
		// surfaces this as a finish with finishReason=error; the bridge now
		// throws it as a 5xx LLMError (commit eda6ce6b). A server fault is the
		// textbook transient case — retry (with backoff) clears the intermittent
		// blip. Verified via probe: 4 of 6 cold attempts succeeded.
		const { LLMError } = require("@bound/llm");
		const err = new LLMError(
			"bedrock-mantle response failed (finishReason=error): server fault mid-stream",
			"bedrock-mantle",
			500,
		);
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for 502/503/504 gateway/upstream faults", () => {
		const { LLMError } = require("@bound/llm");
		for (const code of [502, 503, 504]) {
			const err = new LLMError("upstream unavailable", "bedrock-mantle", code);
			expect(isTransientLLMError(err)).toBe(true);
		}
	});

	it("returns true for LLMError without status code and transport message", () => {
		const { LLMError } = require("@bound/llm");
		const err = new LLMError("http2 connection dropped", "bedrock", undefined);
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for a Bedrock transport timeout (no status code)", () => {
		// The AWS/runtime fetch transport imposes its own ~300s ceiling below
		// the AI SDK; when it fires, the error wraps as a TimeoutError with the
		// message "The operation timed out" and no HTTP status. A connection
		// that times out with no response is the textbook transient case.
		const { LLMError } = require("@bound/llm");
		const err = new LLMError(
			"bedrock request failed: The operation timed out",
			"bedrock",
			undefined,
		);
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for a bare TimeoutError-shaped message", () => {
		const err = new Error("The operation timed out");
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns true for ETIMEDOUT", () => {
		const err = new Error("connect ETIMEDOUT 10.0.0.1:443");
		expect(isTransientLLMError(err)).toBe(true);
	});

	it("returns false for the inactivity-abort message — a genuine stall, not a transport blip", () => {
		// message-handler's 35-min inactivity timer aborts with this exact
		// string. It must NOT be treated as a retryable transport error, or a
		// stuck turn would retry instead of surfacing. Note it says "timeout"
		// (one word), not "timed out", so the substring match below excludes it.
		const err = new Error("LLM response timeout");
		expect(isTransientLLMError(err)).toBe(false);
	});

	it("returns false for generic non-transport errors", () => {
		const err = new Error("Something went wrong");
		expect(isTransientLLMError(err)).toBe(false);
	});
});

describe("parseContentBlocks", () => {
	// Lazy import since we're adding this function
	let parseContentBlocks: typeof import("../agent-loop-utils").parseContentBlocks;

	beforeAll(async () => {
		const mod = await import("../agent-loop-utils");
		parseContentBlocks = mod.parseContentBlocks;
	});

	it("returns plain string as-is for regular text content", () => {
		const result = parseContentBlocks("hello world");
		expect(result).toBe("hello world");
	});

	it("returns plain string for invalid JSON", () => {
		const result = parseContentBlocks("not json at all");
		expect(result).toBe("not json at all");
	});

	it("returns plain string for JSON that is not a ContentBlock array", () => {
		const result = parseContentBlocks(JSON.stringify({ key: "value" }));
		expect(result).toBe(JSON.stringify({ key: "value" }));
	});

	it("returns plain string for JSON array without type fields", () => {
		const result = parseContentBlocks(JSON.stringify([1, 2, 3]));
		expect(result).toBe(JSON.stringify([1, 2, 3]));
	});

	it("returns ContentBlock[] when content is valid JSON with image blocks", () => {
		const blocks = [
			{ type: "text", text: "Here is the screenshot" },
			{
				type: "image",
				source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
			},
		];
		const result = parseContentBlocks(JSON.stringify(blocks));
		expect(Array.isArray(result)).toBe(true);
		expect(result).toHaveLength(2);
		expect((result as Array<Record<string, unknown>>)[0]).toEqual({
			type: "text",
			text: "Here is the screenshot",
		});
		expect((result as Array<Record<string, unknown>>)[1]).toEqual({
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
		});
	});

	it("returns ContentBlock[] for a file_ref image source (persisted prompt image)", () => {
		const blocks = [
			{ type: "text", text: "what's in this image?" },
			{
				type: "image",
				source: { type: "file_ref", media_type: "image/png", file_id: "abc-123" },
			},
		];
		const result = parseContentBlocks(JSON.stringify(blocks));
		expect(Array.isArray(result)).toBe(true);
		expect((result as Array<Record<string, unknown>>)[1]).toEqual({
			type: "image",
			source: { type: "file_ref", media_type: "image/png", file_id: "abc-123" },
		});
	});

	it("returns ContentBlock[] for document blocks", () => {
		const blocks = [
			{
				type: "document",
				source: { type: "file_ref", media_type: "application/pdf", file_id: "doc-1" },
				text_representation: "fallback text",
			},
		];
		const result = parseContentBlocks(JSON.stringify(blocks));
		expect(Array.isArray(result)).toBe(true);
		expect(result).toHaveLength(1);
	});

	it("returns plain string for text-only ContentBlock[] (no images)", () => {
		// Text-only arrays should stay as plain string to avoid unnecessary overhead
		const blocks = [{ type: "text", text: "just text" }];
		const result = parseContentBlocks(JSON.stringify(blocks));
		expect(result).toBe(JSON.stringify(blocks));
	});
});

describe("extractAssistantText", () => {
	let extractAssistantText: typeof import("../agent-loop-utils").extractAssistantText;

	beforeAll(async () => {
		const mod = await import("../agent-loop-utils");
		extractAssistantText = mod.extractAssistantText;
	});

	it("returns only text blocks from a persisted thinking and tool-use transcript", () => {
		const transcript = JSON.stringify([
			{ type: "thinking", thinking: "private chain of thought", signature: "sig" },
			{ type: "text", text: "The repository has two affected files." },
			{ type: "tool_use", id: "call-1", name: "bms_read", input: { path: "x.ts" } },
			{ type: "text", text: "The fix is ready." },
		]);

		expect(extractAssistantText(transcript)).toBe(
			"The repository has two affected files.\nThe fix is ready.",
		);
	});

	it("returns a fallback for a persisted transcript with no visible text", () => {
		const transcript = JSON.stringify([
			{ type: "thinking", thinking: "private chain of thought", signature: "sig" },
			{ type: "tool_use", id: "call-1", name: "bms_read", input: { path: "x.ts" } },
		]);

		expect(extractAssistantText(transcript)).toBe("(no response)");
	});

	it("returns ordinary assistant text unchanged", () => {
		expect(extractAssistantText("plain final answer")).toBe("plain final answer");
	});
});

// ---------------------------------------------------------------------------
// convertDeltaMessages — regression coverage for parallel tool-call delta
// ---------------------------------------------------------------------------
//
// Context: thread 0ab688b2 hit a Bedrock `tool_use_id_mismatch` after a
// parallel-tool-call turn. The LLM emitted two tool_use blocks in one
// assistant message; two client-tool results arrived back-to-back and were
// inserted as two consecutive `tool_result` DB rows. The warm-path delta
// converter dropped the second one because its `previousRole !== "tool_call"`
// predicate saw `tool_result` preceding it and treated it as orphaned.
//
// These tests pin the expected behavior: a `tool_result` whose predecessor is
// itself a `tool_result` tied to an earlier `tool_call` in the same delta is
// valid and must be preserved.

function mkRow(overrides: {
	role: string;
	content: string;
	tool_name?: string | null;
	created_at?: string;
}) {
	return {
		id: randomUUID(),
		thread_id: "t",
		role: overrides.role,
		content: overrides.content,
		model_id: null,
		tool_name: overrides.tool_name ?? null,
		created_at: overrides.created_at ?? new Date().toISOString(),
		modified_at: null,
		host_origin: "h",
		deleted: 0,
	};
}

describe("convertDeltaMessages", () => {
	it("preserves every consecutive result for generated parallel tool calls", () => {
		fc.assert(
			fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 8 }), (toolIds) => {
				const rows = [
					mkRow({
						role: "tool_call",
						content: JSON.stringify(
							toolIds.map((id) => ({ type: "tool_use", id, name: "tool", input: {} })),
						),
					}),
					...toolIds.map((id) =>
						mkRow({ role: "tool_result", content: `result-${id}`, tool_name: id }),
					),
				];
				const output = convertDeltaMessages(rows);
				expect(output).toHaveLength(toolIds.length + 1);
				expect(
					output
						.filter((message) => message.role === "tool_result")
						.map((message) => message.tool_use_id),
				).toEqual(toolIds);
			}),
		);
	});
	it("preserves an orphan result so the caller's cold-reassembly guard sees it", () => {
		const rows = [
			mkRow({ role: "user", content: "hi" }),
			mkRow({ role: "tool_result", content: "orphan", tool_name: "tu_X" }),
		];

		const out = convertDeltaMessages(rows);
		expect(out).toHaveLength(2);
		expect(out[0].role).toBe("user");
		expect(out[1].role).toBe("tool_result");
		expect(hasOrphanedToolCall(out)).toBe(true);
	});

	// Regression: alert-role rows (inference failures persisted via emitAlert)
	// must be converted to developer-role messages in the warm path, matching
	// the cold path's Stage 2.5 conversion in context-assembly.ts. Without
	// this, the warm path emits role:"alert" which fails the AI SDK's
	// ModelMessage[] schema validation, permanently poisoning the thread.
	it("converts alert-role rows to developer-role with [system alert] prefix", () => {
		const rows = [
			mkRow({ role: "user", content: "hello" }),
			mkRow({ role: "alert", content: "Failed after 3 attempts. Last error: undefined" }),
			mkRow({ role: "user", content: "bump" }),
		];

		const out = convertDeltaMessages(rows);

		expect(out).toHaveLength(3);
		expect(out[0].role).toBe("user");
		expect(out[1].role).toBe("developer");
		expect(out[1].content).toBe("[system alert] Failed after 3 attempts. Last error: undefined");
		expect(out[2].role).toBe("user");
	});

	it("marks purge deltas for cold reassembly instead of exposing the DB-only role", () => {
		const rows = [
			mkRow({ role: "user", content: "before" }),
			mkRow({
				role: "purge",
				content: JSON.stringify({ target_ids: ["old-message"], summary: "cleared" }),
			}),
		];

		expect(deltaRequiresColdReassembly(rows)).toBe(true);
		expect(
			convertDeltaMessages(rows).some((message) => (message as { role: string }).role === "purge"),
		).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// clampMaxOutputTokens
// ---------------------------------------------------------------------------
describe("clampMaxOutputTokens", () => {
	it("returns the documented positive-budget formula", () => {
		fc.assert(
			fc.property(
				fc.option(fc.double({ noNaN: true, noDefaultInfinity: true }), { nil: undefined }),
				fc.option(fc.double({ noNaN: true, noDefaultInfinity: true }), { nil: undefined }),
				(defaultMax, cap) => {
					const validDefault = typeof defaultMax === "number" && defaultMax > 0;
					const validCap = typeof cap === "number" && cap > 0;
					const expected =
						validDefault && validCap
							? Math.min(defaultMax, Math.floor(cap))
							: validDefault
								? defaultMax
								: validCap
									? Math.floor(cap)
									: 8_000;
					expect(clampMaxOutputTokens(defaultMax, cap)).toBe(expected);
				},
			),
		);
	});
});

// ---------------------------------------------------------------------------
// hasOrphanedToolCall
// ---------------------------------------------------------------------------
describe("hasOrphanedToolCall", () => {
	it("returns false for an empty message array", () => {
		expect(hasOrphanedToolCall([])).toBe(false);
	});

	it("returns false for conversation with no tool_calls", () => {
		expect(
			hasOrphanedToolCall([
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "hello" },
			]),
		).toBe(false);
	});

	it("returns false for a matched single-tool_use pair", () => {
		const toolCallContent = JSON.stringify([
			{ type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
		]);
		expect(
			hasOrphanedToolCall([
				{ role: "user", content: "run ls" },
				{ role: "tool_call", content: toolCallContent },
				{ role: "tool_result", content: "file1", tool_use_id: "tu_1" },
				{ role: "assistant", content: "done" },
			]),
		).toBe(false);
	});

	it("returns false for parallel tool_uses when all ids are matched", () => {
		const toolCallContent = JSON.stringify([
			{ type: "tool_use", id: "tu_a", name: "bash", input: {} },
			{ type: "tool_use", id: "tu_b", name: "bash", input: {} },
		]);
		expect(
			hasOrphanedToolCall([
				{ role: "tool_call", content: toolCallContent },
				{ role: "tool_result", content: "A", tool_use_id: "tu_a" },
				{ role: "tool_result", content: "B", tool_use_id: "tu_b" },
				{ role: "user", content: "next" },
			]),
		).toBe(false);
	});

	it("returns true when a tool_call has no tool_result before a user message", () => {
		// The prod failure shape: a client tool was in flight when the user
		// typed a follow-up. The warm path appends the new user message to
		// the stored prefix without synthesizing a tool_result.
		const toolCallContent = JSON.stringify([
			{ type: "tool_use", id: "tooluse_cBtTP010NOWBe6yiRFVIDb", name: "boundless_bash", input: {} },
		]);
		expect(
			hasOrphanedToolCall([
				{ role: "user", content: "run bun test" },
				{ role: "tool_call", content: toolCallContent },
				{ role: "user", content: "Why does the diff have 295 files?" },
			]),
		).toBe(true);
	});

	it("returns true when a parallel tool_call has only some ids matched", () => {
		const toolCallContent = JSON.stringify([
			{ type: "tool_use", id: "tu_a", name: "bash", input: {} },
			{ type: "tool_use", id: "tu_b", name: "bash", input: {} },
		]);
		expect(
			hasOrphanedToolCall([
				{ role: "tool_call", content: toolCallContent },
				{ role: "tool_result", content: "A", tool_use_id: "tu_a" },
				{ role: "user", content: "hold on" },
			]),
		).toBe(true);
	});

	it("returns true when a tool_result appears without any preceding tool_call", () => {
		expect(
			hasOrphanedToolCall([
				{ role: "user", content: "hi" },
				{ role: "tool_result", content: "stale", tool_use_id: "tu_ghost" },
			]),
		).toBe(true);
	});

	it("returns true when the array ends mid tool_call with no results", () => {
		const toolCallContent = JSON.stringify([
			{ type: "tool_use", id: "tu_x", name: "bash", input: {} },
		]);
		expect(
			hasOrphanedToolCall([
				{ role: "user", content: "do it" },
				{ role: "tool_call", content: toolCallContent },
			]),
		).toBe(true);
	});

	it("ignores cache and developer markers when checking tool pair windows", () => {
		const toolCallContent = JSON.stringify([
			{ type: "tool_use", id: "tu_1", name: "bash", input: {} },
		]);
		expect(
			hasOrphanedToolCall([
				{ role: "tool_call", content: toolCallContent },
				{ role: "cache", content: "" },
				{ role: "tool_result", content: "ok", tool_use_id: "tu_1" },
				{ role: "developer", content: "volatile" },
				{ role: "user", content: "next" },
			]),
		).toBe(false);
	});

	it("treats non-parseable tool_call content as an opaque single tool_use", () => {
		// Synthetic tool_calls produced by context assembly may carry JSON
		// content that's still parseable, but legacy / malformed rows must
		// still be treated as a tool pair that needs a following result.
		expect(
			hasOrphanedToolCall([
				{ role: "tool_call", content: "not-json-at-all" },
				{ role: "user", content: "hi" },
			]),
		).toBe(true);
		expect(
			hasOrphanedToolCall([
				{ role: "tool_call", content: "not-json-at-all" },
				{ role: "tool_result", content: "fine", tool_use_id: "whatever" },
				{ role: "user", content: "hi" },
			]),
		).toBe(false);
	});

	it("accepts ContentBlock[] content in addition to JSON strings", () => {
		expect(
			hasOrphanedToolCall([
				{
					role: "tool_call",
					content: [{ type: "tool_use", id: "tu_1", name: "bash", input: {} }],
				},
				{ role: "user", content: "hi" },
			]),
		).toBe(true);

		expect(
			hasOrphanedToolCall([
				{
					role: "tool_call",
					content: [{ type: "tool_use", id: "tu_1", name: "bash", input: {} }],
				},
				{ role: "tool_result", content: "ok", tool_use_id: "tu_1" },
				{ role: "user", content: "hi" },
			]),
		).toBe(false);
	});
});

describe("shouldRetryRelayCall", () => {
	it("follows the documented retry safety formula", () => {
		fc.assert(
			fc.property(
				fc.record({
					attempt: fc.integer({ min: 0, max: 5 }),
					maxAttempts: fc.integer({ min: 0, max: 5 }),
					aborted: fc.boolean(),
					retriable: fc.boolean(),
					definitelyNotExecuted: fc.boolean(),
					readOnly: fc.boolean(),
					idempotent: fc.boolean(),
				}),
				({
					attempt,
					maxAttempts,
					aborted,
					retriable,
					definitelyNotExecuted,
					readOnly,
					idempotent,
				}) => {
					const expected =
						!aborted &&
						attempt < maxAttempts &&
						retriable &&
						(definitelyNotExecuted || readOnly || idempotent);
					expect(
						shouldRetryRelayCall({
							attempt,
							maxAttempts,
							aborted,
							waitResult: {
								content: "result",
								retriable,
								definitely_not_executed: definitelyNotExecuted,
							},
							annotations: { readOnly, idempotent },
						}),
					).toBe(expected);
				},
			),
		);
	});
});

describe("resolveToolAnnotations", () => {
	const stubExecute = async () => "" as const;
	const stubDef = { type: "function" as const, function: { name: "x", description: "x" } };

	it("returns empty object for missing tool", () => {
		const registry = new Map();
		expect(resolveToolAnnotations(registry, "nope", {})).toEqual({});
	});

	it("returns static flags from RegisteredTool", () => {
		const registry = new Map();
		registry.set("clusterinfo", {
			kind: "builtin" as const,
			toolDefinition: stubDef,
			execute: stubExecute,
			idempotent: true,
			readOnly: true,
		});
		expect(resolveToolAnnotations(registry, "clusterinfo", {})).toEqual({
			idempotent: true,
			readOnly: true,
		});
	});

	it("static fields can express partial info (idempotent only)", () => {
		const registry = new Map();
		registry.set("archive", {
			kind: "builtin" as const,
			toolDefinition: stubDef,
			execute: stubExecute,
			idempotent: true,
		});
		expect(resolveToolAnnotations(registry, "archive", {})).toEqual({ idempotent: true });
	});

	it("calls resolveAnnotations(args) when defined and prefers it over static fields", () => {
		const registry = new Map();
		registry.set("memory", {
			kind: "builtin" as const,
			toolDefinition: stubDef,
			execute: stubExecute,
			idempotent: false,
			readOnly: false,
			resolveAnnotations: (args: Record<string, unknown>) => {
				if (args.action === "search") return { idempotent: true, readOnly: true };
				if (args.action === "store") return { idempotent: true, readOnly: false };
				return { idempotent: false, readOnly: false };
			},
		});
		expect(resolveToolAnnotations(registry, "memory", { action: "search" })).toEqual({
			idempotent: true,
			readOnly: true,
		});
		expect(resolveToolAnnotations(registry, "memory", { action: "store" })).toEqual({
			idempotent: true,
			readOnly: false,
		});
		expect(resolveToolAnnotations(registry, "memory", { action: "connect" })).toEqual({
			idempotent: false,
			readOnly: false,
		});
	});

	it("returns empty object when neither static nor resolveAnnotations is set", () => {
		const registry = new Map();
		registry.set("bash", {
			kind: "sandbox" as const,
			toolDefinition: stubDef,
		});
		expect(resolveToolAnnotations(registry, "bash", { command: "ls" })).toEqual({});
	});
});

describe("createFileRefResolver", () => {
	let db: Database;
	const siteId = "test-site";

	let dir: string;

	afterEach(() => {
		db.close();
		cleanupTmpDirSync(dir);
	});

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "fileref-"));
		db = createDatabase(join(dir, "test.db"));
		applySchema(db);
	});

	it("returns base64 content for an existing file row", () => {
		const fileId = randomUUID();
		insertRow(
			db,
			"files",
			{
				id: fileId,
				path: "test.png",
				content: "ZmFrZS1iYXNlNjQ=", // "fake-base64"
				is_binary: 1,
				size_bytes: 11,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: "test",
			},
			siteId,
		);
		const resolve = createFileRefResolver(db, {});
		expect(resolve(fileId)).toBe("ZmFrZS1iYXNlNjQ=");
	});

	it("returns null for a missing file id", () => {
		const resolve = createFileRefResolver(db, {});
		expect(resolve("does-not-exist")).toBeNull();
	});

	it("returns null for a soft-deleted file", () => {
		const fileId = randomUUID();
		insertRow(
			db,
			"files",
			{
				id: fileId,
				path: "deleted.png",
				content: "ZmFrZQ==",
				is_binary: 1,
				size_bytes: 4,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: "test",
				deleted: 1,
			},
			siteId,
		);
		const resolve = createFileRefResolver(db, {});
		expect(resolve(fileId)).toBeNull();
	});

	it("returns null when content is null on the row", () => {
		const fileId = randomUUID();
		insertRow(
			db,
			"files",
			{
				id: fileId,
				path: "empty.png",
				content: null,
				is_binary: 1,
				size_bytes: 0,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: "test",
			},
			siteId,
		);
		const resolve = createFileRefResolver(db, {});
		expect(resolve(fileId)).toBeNull();
	});
});
