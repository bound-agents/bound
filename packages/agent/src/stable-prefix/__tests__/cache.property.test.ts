import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import fc from "fast-check";
import { StableSubsectionCache, type StableSubsectionSnapshot } from "../cache";
import { collectStableVolatileInputs } from "../collect";
import { composeStableVolatileSubsection } from "../compose";
import { hashStableVolatileInputs } from "../hash";

const pool = ["0", "1", "-1", "", "__proto__", '<&:"[]'] as const;
const key = fc.constantFrom(...pool);
const step = fc.record({
	kind: fc.constantFrom("get", "get", "invalidate", "clear", "tick", "scavenge", "config"),
	key,
	pressure: fc.boolean(),
	elapsed: fc.constantFrom(0, 1, 2, 3, 4),
	models: fc.constantFrom(["model"], [], ["replacement"]),
});

test("stable-prefix cache keeps render time, fingerprint and bytes together across delayed reads", () => {
	fc.assert(
		fc.property(fc.array(step, { minLength: 3, maxLength: 12 }), fc.boolean(), (steps, eager) => {
			using db = new Database(":memory:");
			applySchema(db);
			const siteId = "site";
			const ts = "2026-05-25T11:00:00.000Z";
			insertRow(
				db,
				"hosts",
				{
					site_id: siteId,
					host_name: "host",
					models: '["model"]',
					online_at: ts,
					modified_at: ts,
					deleted: 0,
					work_spool_capable: 0,
					credentials_capable: 0,
				},
				siteId,
			);
			const cache = new StableSubsectionCache();
			const ttlMs = 3;
			let nowMs = 0;
			let entries: Array<{ key: string; pressure: boolean; snapshot: StableSubsectionSnapshot }> =
				[];
			const expire = () => {
				const before = entries.length;
				entries = entries.filter(({ snapshot }) => snapshot.renderedAtMs + ttlMs > nowMs);
				return before - entries.length;
			};
			const observe = (threadId: string, budgetPressure: boolean) => {
				expire();
				const hit = entries.find((e) => e.key === threadId && e.pressure === budgetPressure);
				const inputs = collectStableVolatileInputs(db, budgetPressure, siteId);
				const fresh = {
					lines: composeStableVolatileSubsection(inputs),
					inputFingerprint: hashStableVolatileInputs(inputs),
					sources: { summaries: [], memories: [] },
					renderedAtMs: nowMs,
				};
				const expected = hit?.snapshot ?? fresh;
				if (!hit)
					entries = [
						...entries.filter((e) => e.key !== threadId),
						{ key: threadId, pressure: budgetPressure, snapshot: fresh },
					];
				expect(cache.getSnapshot({ db, threadId, budgetPressure, siteId, nowMs, ttlMs })).toEqual(
					expected,
				);
			};
			observe("0", false);
			// Explicit [] replaces the populated host model configuration, but not an already rendered hit.
			updateRow(db, "hosts", siteId, { models: "[]" }, siteId);
			expect(collectStableVolatileInputs(db, false, siteId).clusterModels).toEqual([]);
			for (const s of steps) {
				switch (s.kind) {
					case "get":
						observe(s.key, s.pressure);
						break;
					case "invalidate":
						cache.invalidate(s.key);
						entries = entries.filter((e) => e.key !== s.key);
						break;
					case "clear":
						cache.clear();
						entries = [];
						break;
					case "tick":
						nowMs += s.elapsed;
						break;
					case "scavenge":
						expect(cache.scavenge(ttlMs, nowMs)).toBe(expire());
						break;
					case "config":
						updateRow(db, "hosts", siteId, { models: JSON.stringify(s.models) }, siteId);
						break;
				}
				expect(cache.size()).toBe(entries.length);
				if (eager) observe(s.key, s.pressure);
			}
			for (const name of pool) observe(name, false);
		}),
		{ numRuns: 32 },
	);
});
