import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VaultKeyRing } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	emptyVaultKeyRing,
	getActiveVaultKey,
	listPruneCandidates,
	loadVaultKeyRingFile,
	mergeVaultKeyRings,
	mintVaultKey,
	parseVaultKeyRing,
	pruneVaultKeys,
	selectActiveSealingKey,
	VaultKeyRingError,
	VaultKeyRingManager,
	vaultKeyPath,
	writeVaultKeyRingFile,
} from "../vault-key-ring";

const KEY_A = `vk_${"a".repeat(32)}`;
const KEY_B = `vk_${"b".repeat(32)}`;
const bytesA = randomBytes(32).toString("base64");
const bytesB = randomBytes(32).toString("base64");

function ring(keys: VaultKeyRing["keys"]): VaultKeyRing {
	return { keys };
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "bound-vault-"));
});
afterEach(() => {
	cleanupTmpDirSync(dir);
});

describe("vault key ring validation (R-CS3, R-CS31)", () => {
	it("accepts a well-formed ring", () => {
		const parsed = parseVaultKeyRing(
			JSON.stringify({
				keys: {
					[KEY_A]: { status: "active", key: bytesA, created_at: "2026-12-01T00:00:00.000Z" },
					[KEY_B]: {
						status: "pruned",
						created_at: "2026-11-01T00:00:00.000Z",
						pruned_at: "2026-12-02T00:00:00.000Z",
					},
				},
			}),
		);
		expect(Object.keys(parsed.keys).sort()).toEqual([KEY_A, KEY_B]);
	});

	const bad: Array<[string, string]> = [
		["malformed JSON", "{not json"],
		[
			"bad key_id",
			JSON.stringify({
				keys: {
					vk_short: { status: "active", key: bytesA, created_at: "2026-12-01T00:00:00.000Z" },
				},
			}),
		],
		[
			"uppercase key_id",
			JSON.stringify({
				keys: {
					[`vk_${"A".repeat(32)}`]: {
						status: "active",
						key: bytesA,
						created_at: "2026-12-01T00:00:00.000Z",
					},
				},
			}),
		],
		[
			"16-byte key",
			JSON.stringify({
				keys: {
					[KEY_A]: {
						status: "active",
						key: randomBytes(16).toString("base64"),
						created_at: "2026-12-01T00:00:00.000Z",
					},
				},
			}),
		],
		[
			"non-base64 key",
			JSON.stringify({
				keys: {
					[KEY_A]: {
						status: "active",
						key: "!".repeat(44),
						created_at: "2026-12-01T00:00:00.000Z",
					},
				},
			}),
		],
		[
			"non-fixed-width timestamp",
			JSON.stringify({
				keys: { [KEY_A]: { status: "active", key: bytesA, created_at: "2026-12-01T00:00:00Z" } },
			}),
		],
		[
			"pruned with key bytes",
			JSON.stringify({
				keys: {
					[KEY_A]: {
						status: "pruned",
						key: bytesA,
						created_at: "2026-12-01T00:00:00.000Z",
						pruned_at: "2026-12-01T00:00:00.000Z",
					},
				},
			}),
		],
		["missing keys", JSON.stringify({})],
	];
	for (const [label, text] of bad) {
		it(`fails closed on ${label}`, () => {
			expect(() => parseVaultKeyRing(text)).toThrow(VaultKeyRingError);
		});
	}
});

describe("atomic file persistence (R-CS3)", () => {
	it("writes mode 0600 via temp+rename and round-trips", () => {
		const path = vaultKeyPath(dir);
		const { ring: minted } = mintVaultKey(emptyVaultKeyRing());
		writeVaultKeyRingFile(path, minted);
		expect(loadVaultKeyRingFile(path)).toEqual(minted);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	it("returns null when absent and throws when corrupted", () => {
		const path = vaultKeyPath(dir);
		expect(loadVaultKeyRingFile(path)).toBeNull();
		writeFileSync(path, "garbage");
		expect(() => loadVaultKeyRingFile(path)).toThrow(VaultKeyRingError);
	});
});

describe("VaultKeyRingManager.open startup policy (R-CS8)", () => {
	it("mints and persists on a hub with zero live credentials", () => {
		const path = vaultKeyPath(dir);
		const manager = VaultKeyRingManager.open({ path, role: "hub", liveCredentialCount: 0 });
		expect(existsSync(path)).toBe(true);
		expect(manager.activeSealingKey()?.keyId).toMatch(/^vk_[0-9a-f]{32}$/);
	});

	it("fails closed when absent with live credentials", () => {
		const path = vaultKeyPath(dir);
		expect(() =>
			VaultKeyRingManager.open({ path, role: "standalone", liveCredentialCount: 3 }),
		).toThrow(/FATAL/);
		expect(existsSync(path)).toBe(false);
	});

	it("a spoke never mints; it starts with an empty in-memory ring", () => {
		const path = vaultKeyPath(dir);
		const manager = VaultKeyRingManager.open({ path, role: "spoke", liveCredentialCount: 0 });
		expect(manager.ring).toEqual({ keys: {} });
		expect(existsSync(path)).toBe(false);
	});

	it("fails closed on a corrupted existing file regardless of role", () => {
		const path = vaultKeyPath(dir);
		writeFileSync(
			path,
			JSON.stringify({ keys: { [KEY_A]: { status: "active", key: "x", created_at: "x" } } }),
		);
		for (const role of ["hub", "spoke", "standalone"] as const) {
			expect(() => VaultKeyRingManager.open({ path, role, liveCredentialCount: 0 })).toThrow(
				VaultKeyRingError,
			);
		}
	});

	it("merge persists only when the ring mutated", () => {
		const path = vaultKeyPath(dir);
		const spoke = VaultKeyRingManager.open({ path, role: "spoke", liveCredentialCount: 0 });
		const noop = spoke.merge(emptyVaultKeyRing());
		expect(noop.mutated).toBe(false);
		expect(existsSync(path)).toBe(false);
		const result = spoke.merge(
			ring({ [KEY_A]: { status: "active", key: bytesA, created_at: "2026-12-01T00:00:00.000Z" } }),
		);
		expect(result.mutated).toBe(true);
		expect(loadVaultKeyRingFile(path)?.keys[KEY_A]).toBeDefined();
		expect(spoke.getKey(KEY_A)).toEqual(new Uint8Array(Buffer.from(bytesA, "base64")));
	});
});

describe("mergeVaultKeyRings (R-CS10)", () => {
	const activeA = {
		status: "active" as const,
		key: bytesA,
		created_at: "2026-12-01T00:00:00.000Z",
	};

	it("adopts unknown ids and asks for no reply when the sender is ahead", () => {
		const result = mergeVaultKeyRings(emptyVaultKeyRing(), ring({ [KEY_A]: activeA }));
		expect(result.merged.keys[KEY_A]).toEqual(activeA);
		expect(result.mutated).toBe(true);
		expect(result.needsReply).toBe(false);
	});

	it("replies when the sender lacks entries", () => {
		const result = mergeVaultKeyRings(ring({ [KEY_A]: activeA }), emptyVaultKeyRing());
		expect(result.mutated).toBe(false);
		expect(result.needsReply).toBe(true);
	});

	it("prune wins over active, keeping min created_at and the pruned side's pruned_at", () => {
		const pruned = {
			status: "pruned" as const,
			created_at: "2026-12-02T00:00:00.000Z",
			pruned_at: "2026-12-05T00:00:00.000Z",
		};
		const result = mergeVaultKeyRings(ring({ [KEY_A]: activeA }), ring({ [KEY_A]: pruned }));
		expect(result.merged.keys[KEY_A]).toEqual({
			status: "pruned",
			created_at: "2026-12-01T00:00:00.000Z",
			pruned_at: "2026-12-05T00:00:00.000Z",
		});
		expect(result.mutated).toBe(true);
		// Sender carried the later created_at, so it must hear back.
		expect(result.needsReply).toBe(true);
	});

	it("both pruned take min(created_at) and min(pruned_at)", () => {
		const a = {
			status: "pruned" as const,
			created_at: "2026-12-01T00:00:00.000Z",
			pruned_at: "2026-12-09T00:00:00.000Z",
		};
		const b = {
			status: "pruned" as const,
			created_at: "2026-12-03T00:00:00.000Z",
			pruned_at: "2026-12-04T00:00:00.000Z",
		};
		expect(
			mergeVaultKeyRings(ring({ [KEY_A]: a }), ring({ [KEY_A]: b })).merged.keys[KEY_A],
		).toEqual({
			status: "pruned",
			created_at: "2026-12-01T00:00:00.000Z",
			pruned_at: "2026-12-04T00:00:00.000Z",
		});
	});

	it("identical active bytes converge on min(created_at)", () => {
		const later = { ...activeA, created_at: "2026-12-03T00:00:00.000Z" };
		const result = mergeVaultKeyRings(ring({ [KEY_A]: later }), ring({ [KEY_A]: activeA }));
		expect(result.merged.keys[KEY_A]).toEqual(activeA);
		expect(result.mutated).toBe(true);
		expect(result.needsReply).toBe(false);
	});

	it("differing active bytes conflict: local kept, no mutation, no reply loop", () => {
		const other = { ...activeA, key: bytesB };
		const result = mergeVaultKeyRings(ring({ [KEY_A]: activeA }), ring({ [KEY_A]: other }));
		expect(result.conflicts).toEqual([KEY_A]);
		expect(result.merged.keys[KEY_A]).toEqual(activeA);
		expect(result.mutated).toBe(false);
		expect(result.needsReply).toBe(false);
	});

	it("drops invalid incoming entries without touching valid ones", () => {
		const result = mergeVaultKeyRings(
			emptyVaultKeyRing(),
			ring({
				[KEY_A]: activeA,
				vk_bad: activeA,
				[KEY_B]: { status: "active", key: "short", created_at: "2026-12-01T00:00:00.000Z" },
			}),
		);
		expect(Object.keys(result.merged.keys)).toEqual([KEY_A]);
		expect(result.rejected).toEqual([KEY_B, "vk_bad"].sort());
	});
});

describe("sealing key selection, mint, prune (R-CS3, R-CS13, R-CS13b)", () => {
	it("selects the greatest (created_at, key_id) active entry", () => {
		const r = ring({
			[KEY_A]: { status: "active", key: bytesA, created_at: "2026-12-01T00:00:00.000Z" },
			[KEY_B]: { status: "active", key: bytesB, created_at: "2026-12-01T00:00:00.000Z" },
			[`vk_${"c".repeat(32)}`]: {
				status: "pruned",
				created_at: "2027-01-01T00:00:00.000Z",
				pruned_at: "2027-01-01T00:00:00.000Z",
			},
		});
		expect(selectActiveSealingKey(r)?.keyId).toBe(KEY_B);
		expect(selectActiveSealingKey(emptyVaultKeyRing())).toBeNull();
	});

	it("mint produces a strictly later created_at even with a future-dated entry", () => {
		const r = ring({
			[KEY_A]: { status: "active", key: bytesA, created_at: "2030-01-01T00:00:00.000Z" },
		});
		const { ring: next, keyId } = mintVaultKey(r, "2026-12-07T00:00:00.000Z");
		expect(next.keys[keyId].created_at).toBe("2030-01-01T00:00:00.001Z");
		expect(selectActiveSealingKey(next)?.keyId).toBe(keyId);
		expect(next.keys[KEY_A]).toEqual(r.keys[KEY_A]);
	});

	it("prune removes key bytes and refuses the sealing key", () => {
		const { ring: r1 } = mintVaultKey(emptyVaultKeyRing(), "2026-12-01T00:00:00.000Z");
		const oldId = Object.keys(r1.keys)[0];
		const { ring: r2, keyId: newId } = mintVaultKey(r1, "2026-12-02T00:00:00.000Z");
		expect(listPruneCandidates(r2)).toEqual([oldId]);
		const pruned = pruneVaultKeys(r2, [oldId], "2026-12-03T00:00:00.000Z");
		expect(pruned.keys[oldId]).toEqual({
			status: "pruned",
			created_at: "2026-12-01T00:00:00.000Z",
			pruned_at: "2026-12-03T00:00:00.000Z",
		});
		expect(getActiveVaultKey(pruned, oldId)).toBeNull();
		expect(() => pruneVaultKeys(r2, [newId])).toThrow(/active sealing key/);
		expect(() => pruneVaultKeys(r2, ["vk_missing"])).toThrow(/unknown/);
	});
});
