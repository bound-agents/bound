/**
 * Semilattice properties of the R-CS10 vault key ring join, over rings with no
 * conflicting active key bytes (conflicts are excluded from the join by design).
 */
import { describe, expect, it } from "bun:test";
import type { VaultKeyEntry, VaultKeyRing } from "@bound/shared";
import fc from "fast-check";
import { mergeVaultKeyRings, selectActiveSealingKey } from "../vault-key-ring";

const KEY_IDS = Array.from({ length: 5 }, (_, i) => `vk_${String(i).repeat(32)}`);
// One canonical byte string per id, so rings never conflict.
const KEY_BYTES = KEY_IDS.map((_, i) => Buffer.alloc(32, i + 1).toString("base64"));

const isoArb = fc
	.integer({
		min: Date.parse("2026-01-01T00:00:00.000Z"),
		max: Date.parse("2027-01-01T00:00:00.000Z"),
	})
	.map((ms) => new Date(ms).toISOString());

const entryArb = (index: number): fc.Arbitrary<VaultKeyEntry> =>
	fc.oneof(
		isoArb.map((created_at) => ({ status: "active" as const, key: KEY_BYTES[index], created_at })),
		fc.tuple(isoArb, isoArb).map(([created_at, pruned_at]) => ({
			status: "pruned" as const,
			created_at,
			pruned_at,
		})),
	);

const ringArb: fc.Arbitrary<VaultKeyRing> = fc
	.tuple(...KEY_IDS.map((_, i) => fc.option(entryArb(i), { nil: undefined })))
	.map((entries) => {
		const keys: VaultKeyRing["keys"] = {};
		entries.forEach((entry, i) => {
			if (entry) keys[KEY_IDS[i]] = entry;
		});
		return { keys };
	});

const join = (a: VaultKeyRing, b: VaultKeyRing) => mergeVaultKeyRings(a, b).merged;
const canonical = (r: VaultKeyRing) =>
	JSON.stringify(Object.fromEntries(Object.entries(r.keys).sort(([x], [y]) => (x < y ? -1 : 1))));

describe("vault key ring semilattice join (R-CS10)", () => {
	it("is commutative", () => {
		fc.assert(
			fc.property(ringArb, ringArb, (a, b) => {
				expect(canonical(join(a, b))).toBe(canonical(join(b, a)));
			}),
			{ numRuns: 300 },
		);
	});

	it("is associative", () => {
		fc.assert(
			fc.property(ringArb, ringArb, ringArb, (a, b, c) => {
				expect(canonical(join(join(a, b), c))).toBe(canonical(join(a, join(b, c))));
			}),
			{ numRuns: 300 },
		);
	});

	it("is idempotent and a fixed point reports no mutation or reply", () => {
		fc.assert(
			fc.property(ringArb, (a) => {
				const result = mergeVaultKeyRings(a, a);
				expect(canonical(result.merged)).toBe(canonical(a));
				expect(result.mutated).toBe(false);
				expect(result.needsReply).toBe(false);
			}),
			{ numRuns: 300 },
		);
	});

	it("converges in one exchange: the reply leaves both sides equal with no further reply", () => {
		fc.assert(
			fc.property(ringArb, ringArb, (a, b) => {
				const onB = mergeVaultKeyRings(b, a);
				const aAfter = onB.needsReply
					? mergeVaultKeyRings(a, onB.merged)
					: { merged: a, needsReply: false };
				expect(aAfter.needsReply).toBe(false);
				// Both sides now pick the same sealing key.
				expect(selectActiveSealingKey(aAfter.merged)?.keyId).toBe(
					selectActiveSealingKey(onB.merged)?.keyId,
				);
				expect(canonical(aAfter.merged)).toBe(canonical(onB.merged));
			}),
			{ numRuns: 300 },
		);
	});

	it("prune always wins and is never resurrected", () => {
		fc.assert(
			fc.property(ringArb, ringArb, (a, b) => {
				const merged = join(a, b);
				for (const [keyId, entry] of Object.entries(a.keys)) {
					if (entry.status === "pruned") expect(merged.keys[keyId].status).toBe("pruned");
				}
			}),
			{ numRuns: 300 },
		);
	});
});
