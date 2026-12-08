/**
 * R-CS9 / R-CS10 / R-CS29: symmetric VAULT_KEY_SYNC exchange over real
 * authenticated WS links, semilattice convergence, fan-out, and the
 * per-connection credentials catch-up flag.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	emptyVaultKeyRing,
	loadVaultKeyRingFile,
	mintVaultKey,
	VaultKeyRingManager,
	vaultKeyPath,
	writeVaultKeyRingFile,
} from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";

const dirs: string[] = [];
let cluster: WsTestCluster | null = null;

afterEach(async () => {
	await cluster?.cleanup();
	cluster = null;
	for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
});

function vaultDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bound-vks-"));
	dirs.push(dir);
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

function managerWithMintedKey(dir: string, nowIso: string): VaultKeyRingManager {
	const { ring } = mintVaultKey(emptyVaultKeyRing(), nowIso);
	writeVaultKeyRingFile(vaultKeyPath(dir), ring);
	return VaultKeyRingManager.open({ path: vaultKeyPath(dir), role: "hub", liveCredentialCount: 0 });
}

describe("VAULT_KEY_SYNC (R-CS9, R-CS10)", () => {
	it("a spoke with no vault.key adopts the hub key, persists it, and completes catch-up", async () => {
		const hubDir = vaultDir();
		const spokeDir = vaultDir();
		const hubVault = managerWithMintedKey(hubDir, "2026-12-01T00:00:00.000Z");
		const spokeVault = VaultKeyRingManager.open({
			path: vaultKeyPath(spokeDir),
			role: "spoke",
			liveCredentialCount: 0,
		});
		const catchUp: Array<[string, boolean]> = [];
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `vks-join-${randomBytes(4).toString("hex")}`,
			transportOverrides: [
				{ vaultKeyRing: hubVault },
				{ vaultKeyRing: spokeVault, onCredentialsCatchUpChange: (p, c) => catchUp.push([p, c]) },
			],
		});
		const spoke = cluster.spokes[0];
		const hubKeyId = hubVault.activeSealingKey()?.keyId as string;

		await waitFor(() => spokeVault.getKey(hubKeyId) !== null);
		expect(loadVaultKeyRingFile(vaultKeyPath(spokeDir))?.keys[hubKeyId]).toEqual(
			hubVault.ring.keys[hubKeyId],
		);
		await waitFor(() => spoke.wsTransport.isCredentialsCatchUpComplete());
		expect(catchUp).toEqual([[cluster.hub.siteId, true]]);
		expect(cluster.hub.wsTransport.isCredentialsCatchUpComplete()).toBe(true);

		// R-CS9: a disconnect resets the per-connection flag.
		spoke.wsTransport.removePeer(cluster.hub.siteId);
		expect(spoke.wsTransport.isCredentialsCatchUpComplete()).toBe(false);
		expect(catchUp.at(-1)).toEqual([cluster.hub.siteId, false]);
	});

	it("two previously standalone nodes keep both keys and converge on one sealing key", async () => {
		const hubDir = vaultDir();
		const spokeDir = vaultDir();
		const hubVault = managerWithMintedKey(hubDir, "2026-12-01T00:00:00.000Z");
		const spokeVault = managerWithMintedKey(spokeDir, "2026-12-02T00:00:00.000Z");
		const hubKey = hubVault.activeSealingKey()?.keyId as string;
		const spokeKey = spokeVault.activeSealingKey()?.keyId as string;
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `vks-merge-${randomBytes(4).toString("hex")}`,
			transportOverrides: [{ vaultKeyRing: hubVault }, { vaultKeyRing: spokeVault }],
		});
		await waitFor(() => hubVault.getKey(spokeKey) !== null && spokeVault.getKey(hubKey) !== null);
		expect(hubVault.ring).toEqual(spokeVault.ring);
		expect(hubVault.activeSealingKey()?.keyId).toBe(spokeKey);
		expect(spokeVault.activeSealingKey()?.keyId).toBe(spokeKey);
	});

	it("fans a rotation out through the hub to other spokes, echo-suppressing the sender", async () => {
		const hubVault = managerWithMintedKey(vaultDir(), "2026-12-01T00:00:00.000Z");
		const spokeVaults = [0, 1].map(() =>
			VaultKeyRingManager.open({
				path: vaultKeyPath(vaultDir()),
				role: "spoke",
				liveCredentialCount: 0,
			}),
		);
		cluster = await createWsTestCluster({
			spokeCount: 2,
			basePort: 0,
			testRunId: `vks-fan-${randomBytes(4).toString("hex")}`,
			transportOverrides: [
				{ vaultKeyRing: hubVault },
				{ vaultKeyRing: spokeVaults[0] },
				{ vaultKeyRing: spokeVaults[1] },
			],
		});
		const firstKey = hubVault.activeSealingKey()?.keyId as string;
		await waitFor(() => spokeVaults.every((v) => v.getKey(firstKey) !== null));

		// Spoke 0 rotates and gossips to its only peer (the hub); the hub
		// merges, persists, and forwards to spoke 1.
		const rotated = spokeVaults[0].rotate();
		const spoke0 = cluster.spokes[0];
		// Send the rotated ring the way a rotation endpoint would.
		(spoke0.wsTransport as unknown as { startVaultKeySync(id: string): void }).startVaultKeySync(
			cluster.hub.siteId,
		);
		await waitFor(
			() => hubVault.getKey(rotated) !== null && spokeVaults[1].getKey(rotated) !== null,
		);
		expect(spokeVaults[1].activeSealingKey()?.keyId).toBe(rotated);
		expect(hubVault.ring).toEqual(spokeVaults[0].ring);
	});

	it("conflicting active key bytes are excluded, reported once, and never loop", async () => {
		const hubVault = managerWithMintedKey(vaultDir(), "2026-12-01T00:00:00.000Z");
		const keyId = hubVault.activeSealingKey()?.keyId as string;
		const forgedDir = vaultDir();
		writeVaultKeyRingFile(vaultKeyPath(forgedDir), {
			keys: {
				[keyId]: {
					status: "active",
					key: randomBytes(32).toString("base64"),
					created_at: "2026-12-01T00:00:00.000Z",
				},
			},
		});
		const spokeVault = VaultKeyRingManager.open({
			path: vaultKeyPath(forgedDir),
			role: "spoke",
			liveCredentialCount: 0,
		});
		const conflicts: string[] = [];
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `vks-conflict-${randomBytes(4).toString("hex")}`,
			transportOverrides: [
				{ vaultKeyRing: hubVault, onVaultKeyConflict: (id) => conflicts.push(`hub:${id}`) },
				{ vaultKeyRing: spokeVault, onVaultKeyConflict: (id) => conflicts.push(`spoke:${id}`) },
			],
		});
		await waitFor(() => conflicts.length === 2);
		await new Promise((r) => setTimeout(r, 200));
		expect(conflicts.sort()).toEqual([`hub:${keyId}`, `spoke:${keyId}`]);
		expect(hubVault.ring.keys[keyId]).not.toEqual(spokeVault.ring.keys[keyId]);
	});

	it("warns after the timeout when the peer never sends VAULT_KEY_SYNC", async () => {
		const warnings: string[] = [];
		const logger = {
			debug() {},
			info() {},
			error() {},
			warn(message: string) {
				warnings.push(message);
			},
		};
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `vks-timeout-${randomBytes(4).toString("hex")}`,
			transportOverrides: [
				undefined, // hub without a vault ignores the frame (older build)
				{
					vaultKeyRing: VaultKeyRingManager.open({
						path: vaultKeyPath(vaultDir()),
						role: "spoke",
						liveCredentialCount: 0,
					}),
					vaultKeySyncTimeoutMs: 100,
					logger: logger as any,
				},
			],
		});
		await waitFor(() => warnings.some((w) => w.includes("No VAULT_KEY_SYNC")));
		expect(cluster.spokes[0].wsTransport.isCredentialsCatchUpComplete()).toBe(false);
	});
});

describe("VAULT_KEY_SYNC frame gating (R-CS29)", () => {
	it("decodes only under the session key and validates the payload shape", () => {
		const sessionKey = new Uint8Array(randomBytes(32));
		const frame = encodeFrame(WsMessageType.VAULT_KEY_SYNC, { keys: {} }, sessionKey);
		expect(frame[0]).toBe(0x50);
		const ok = decodeFrame(frame, sessionKey);
		expect(ok.ok && ok.value.type).toBe(WsMessageType.VAULT_KEY_SYNC);
		expect(decodeFrame(frame, new Uint8Array(randomBytes(32)))).toEqual({
			ok: false,
			error: "decryption_failed",
		});
		const bad = encodeFrame(WsMessageType.VAULT_KEY_SYNC, { keys: [] }, sessionKey);
		expect(decodeFrame(bad, sessionKey)).toEqual({ ok: false, error: "invalid_payload" });
	});
});

describe("WsTransport.broadcastVaultKeySync (R-CS13, R-CS13b)", () => {
	it("sends the current ring to every connected peer after a local rotation", async () => {
		const hubVault = managerWithMintedKey(vaultDir(), "2026-12-01T00:00:00.000Z");
		const spokeVaults = [0, 1].map(() =>
			VaultKeyRingManager.open({
				path: vaultKeyPath(vaultDir()),
				role: "spoke",
				liveCredentialCount: 0,
			}),
		);
		cluster = await createWsTestCluster({
			spokeCount: 2,
			basePort: 0,
			testRunId: `vks-bcast-${randomBytes(4).toString("hex")}`,
			transportOverrides: [
				{ vaultKeyRing: hubVault },
				{ vaultKeyRing: spokeVaults[0] },
				{ vaultKeyRing: spokeVaults[1] },
			],
		});
		const firstKey = hubVault.activeSealingKey()?.keyId as string;
		await waitFor(() => spokeVaults.every((v) => v.getKey(firstKey) !== null));

		const rotated = hubVault.rotate();
		expect(cluster.hub.wsTransport.broadcastVaultKeySync()).toBe(2);
		await waitFor(() => spokeVaults.every((v) => v.getKey(rotated) !== null));
		for (const vault of spokeVaults) expect(vault.activeSealingKey()?.keyId).toBe(rotated);

		const pruned = hubVault.prune([firstKey]);
		expect(pruned).toEqual([firstKey]);
		cluster.hub.wsTransport.broadcastVaultKeySync();
		await waitFor(() => spokeVaults.every((v) => v.ring.keys[firstKey]?.status === "pruned"));
	});

	it("is a no-op without a configured vault key ring", async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `vks-bcast-none-${randomBytes(4).toString("hex")}`,
		});
		expect(cluster.hub.wsTransport.broadcastVaultKeySync()).toBe(0);
	});
});
