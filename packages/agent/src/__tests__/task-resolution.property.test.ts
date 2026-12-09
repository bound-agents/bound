import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import type { Task } from "@bound/shared";
import fc from "fast-check";
import { canRunHere, computeNextRunAt, selectFiringHost } from "../task-resolution";

it("matches exact host names plus the * wildcard, ANDed with site affinity", () => {
	const names = fc.constantFrom(
		"0",
		"1",
		"-1",
		"",
		"__proto__",
		"a.b",
		"a+b",
		"a[b",
		"a|b",
		"ab",
		"axb",
		"x",
	);
	fc.assert(
		fc.property(
			names,
			names,
			names,
			fc.constantFrom("exact", "prefix", "sandwich", "array"),
			fc.boolean(),
			(host, left, right, mode, siteAllowed) => {
				using db = new Database(":memory:");
				const pattern =
					mode === "exact"
						? left
						: mode === "prefix"
							? `${left}*`
							: mode === "sandwich"
								? `${left}*${right}`
								: [left, right];
				const expected =
					mode === "exact"
						? host === left
						: mode === "prefix"
							? host.startsWith(left)
							: mode === "array"
								? [left, right].includes(host)
								: host.length >= left.length + right.length &&
									host.startsWith(left) &&
									host.endsWith(right);
				const task = {
					depends_on: null,
					requires: JSON.stringify({ host: pattern, site_id: siteAllowed ? "site" : "other" }),
				} as Task;
				expect(canRunHere(db, task, host, "site")).toBe(expected && siteAllowed);
			},
		),
		{
			numRuns: 120,
			examples: [
				["axb", "a.b", "", "prefix", true],
				["x", "a[b", "", "prefix", true],
			],
		},
	);
});

it("rejects malformed cron step framing, then still computes the next valid UTC tick", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 59 }),
			fc.integer({ min: 0, max: 59 }),
			fc.constantFrom("0", "1", "-1", "", "__proto__", ":@|"),
			(step, minute, suffix) => {
				const from = new Date(Date.UTC(2026, 0, 1, 23, minute, 59));
				expect(() => computeNextRunAt(`*/${step}/${suffix} * * * *`, from)).toThrow();
				const valid = Array.from(
					{ length: 61 },
					(_, i) => new Date(from.getTime() + 1000 + i * 60_000),
				).find((d) => d.getUTCMinutes() % step === 0);
				expect(computeNextRunAt(`*/${step} * * * *`, from)).toEqual(valid);
			},
		),
		{ numRuns: 55 },
	);
});

it("rendezvous selection ignores input order and removing any loser", () => {
	const sites = fc.uniqueArray(fc.constantFrom("0", "1", "-1", "__proto__", "a:b", "a|b"), {
		maxLength: 6,
	});
	fc.assert(
		fc.property(sites, fc.string({ maxLength: 16 }), (ids, key) => {
			const candidates = ids.map((siteId) => ({ siteId, hostName: `host-${siteId}` }));
			const winner = selectFiringHost(key, candidates);
			expect(winner === null ? ids.length === 0 : ids.includes(winner)).toBe(true);
			expect(selectFiringHost(key, candidates.toReversed())).toBe(winner);
			for (const loser of ids.filter((id) => id !== winner))
				expect(
					selectFiringHost(
						key,
						candidates.filter((h) => h.siteId !== loser),
					),
				).toBe(winner);
		}),
		{ numRuns: 65 },
	);
});
