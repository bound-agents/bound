/**
 * Property tests for the Hybrid Logical Clock.
 *
 * HLCs underpin the entire sync ordering — they are the causal-order
 * key for every change_log row, every relay envelope, every snapshot
 * marker. Violations cause sync reducer ambiguity that's invisible
 * until two hosts disagree about which write "won."
 *
 * Properties exercised here:
 *
 *   H1 Generate monotonicity — `generateHlc(wallClock, prev, site)`
 *      always produces an HLC strictly greater than `prev`,
 *      regardless of whether wallClock advanced, stayed equal, or
 *      went backward (clock skew).
 *
 *   H2 Merge dominance — `mergeHlc(local, remote, site)` produces
 *      an HLC strictly greater than BOTH `local` and `remote`. This
 *      is the property that makes HLC merges unambiguous: a peer
 *      that received `remote` and called `mergeHlc` will not
 *      produce something the other side might consider "earlier."
 *
 *   H3 String comparison matches structural compare — for any two
 *      HLCs A and B, `A < B` lexicographically iff A precedes B in
 *      causal order. This is what makes `ORDER BY hlc ASC` correct
 *      in SQL.
 *
 *   H4 Counter overflow with a frozen wall clock — generation stays
 *      lexicographically increasing through ffff, then advances the
 *      timestamp by 1 ms and starts the counter again at 0000.
 *
 *   H5 Site-id preservation — the siteId of a generated/merged HLC
 *      always equals the siteId argument, regardless of the
 *      siteIds embedded in the inputs. This is what guarantees the
 *      "who wrote this?" attribution stays accurate.
 */

import { describe, it } from "bun:test";
import fc from "fast-check";
import { generateHlc, mergeHlc, parseHlc } from "../hlc";

const siteIdArb = fc
	.string({ minLength: 4, maxLength: 32 })
	.filter((s) => /^[a-z0-9]+$/.test(s) && !s.includes("_"))
	.filter((s) => s.length >= 4);

const wallClockArb = fc
	.tuple(
		fc.integer({ min: 2024, max: 2030 }),
		fc.integer({ min: 1, max: 12 }),
		fc.integer({ min: 1, max: 28 }),
		fc.integer({ min: 0, max: 23 }),
		fc.integer({ min: 0, max: 59 }),
		fc.integer({ min: 0, max: 59 }),
		fc.integer({ min: 0, max: 999 }),
	)
	.map(
		([y, mo, d, h, mi, s, ms]) =>
			`${String(y)}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}Z`,
	);

describe("HLC — property tests", () => {
	it("H1: generateHlc(wallClock, prev, site) > prev for any wallClock", () => {
		fc.assert(
			fc.property(wallClockArb, wallClockArb, siteIdArb, siteIdArb, (wc1, wc2, siteA, siteB) => {
				const prev = generateHlc(wc1, null, siteA);
				const next = generateHlc(wc2, prev, siteB);
				return next > prev;
			}),
			{ numRuns: 200 },
		);
	});

	it("H2: mergeHlc(local, remote, site) > local AND > remote", () => {
		const counterArb = fc
			.oneof(fc.integer({ min: 0, max: 0xffff }), fc.integer({ min: 0xfffe, max: 0x10001 }))
			.map((counter) => counter.toString(16).padStart(4, "0"));
		fc.assert(
			fc.property(
				wallClockArb,
				wallClockArb,
				siteIdArb,
				siteIdArb,
				siteIdArb,
				counterArb,
				counterArb,
				(wc1, wc2, siteA, siteB, mergeSite, counterA, counterB) => {
					const local = `${wc1}_${counterA}_${siteA}`;
					const remote = `${wc2}_${counterB}_${siteB}`;
					const merged = mergeHlc(local, remote, mergeSite);
					return merged > local && merged > remote && /^[0-9a-f]{4}$/.test(parseHlc(merged)[1]);
				},
			),
			{ numRuns: 200 },
		);
	});

	it("H3: lexicographic compare matches generation order", () => {
		// A sequence of generated HLCs must sort lexicographically in
		// the same order as the sequence. Shuffle and re-sort; the
		// resulting order must be the original.
		fc.assert(
			fc.property(
				fc.array(wallClockArb, { minLength: 5, maxLength: 20 }),
				siteIdArb,
				(wallClocks, site) => {
					const hlcs: string[] = [];
					let prev: string | null = null;
					for (const wc of wallClocks) {
						const h = generateHlc(wc, prev, site);
						hlcs.push(h);
						prev = h;
					}
					const sorted = [...hlcs].sort();
					// Each generated HLC is > its predecessor by H1, so the
					// generation sequence is already sorted.
					return JSON.stringify(sorted) === JSON.stringify(hlcs);
				},
			),
			{ numRuns: 50 },
		);
	});

	it("H4: generation stays ordered across counter rollover with a frozen wall clock", () => {
		fc.assert(
			fc.property(wallClockArb, siteIdArb, fc.integer({ min: 1, max: 100 }), (wc, site, n) => {
				const start = 0xffff - n;
				const nextMs = new Date(Date.parse(wc) + 1).toISOString();
				let prev = `${wc}_${start.toString(16)}_${site}`;
				for (let i = 1; i <= n + 2; i++) {
					const next = generateHlc(wc, prev, site);
					const expectedTs = i <= n ? wc : nextMs;
					const expectedCounter = i <= n ? start + i : i - n - 1;
					if (
						next <= prev ||
						next !== `${expectedTs}_${expectedCounter.toString(16).padStart(4, "0")}_${site}`
					) {
						return false;
					}
					prev = next;
				}
				return true;
			}),
			{ numRuns: 50 },
		);
	});

	it("H5: site-id preservation through generate and merge", () => {
		fc.assert(
			fc.property(
				wallClockArb,
				wallClockArb,
				siteIdArb,
				siteIdArb,
				siteIdArb,
				(wc1, wc2, siteA, siteB, mergeSite) => {
					const local = generateHlc(wc1, null, siteA);
					const remote = generateHlc(wc2, null, siteB);
					const [, , localSite] = parseHlc(local);
					const [, , remoteSite] = parseHlc(remote);
					if (localSite !== siteA) return false;
					if (remoteSite !== siteB) return false;
					const merged = mergeHlc(local, remote, mergeSite);
					const [, , mergedSite] = parseHlc(merged);
					return mergedSite === mergeSite;
				},
			),
			{ numRuns: 100 },
		);
	});

	it("H1 regression: clock skew (wallClock < prev's timestamp) still produces increasing HLC", () => {
		// Specifically pin the "wall clock went backward" branch since
		// that's the failure mode where naive HLC implementations break.
		const prev = generateHlc("2026-05-25T12:00:00.000Z", null, "siteA");
		const skewed = generateHlc("2026-05-25T11:00:00.000Z", prev, "siteB");
		if (skewed <= prev) throw new Error(`H1 regression: ${skewed} <= ${prev}`);
	});
});
