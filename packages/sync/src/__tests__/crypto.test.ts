import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair, loadKeypair, loadSuiteKeypair } from "../crypto";

describe("crypto module", () => {
	let testDataDir: string;

	beforeEach(() => {
		testDataDir = join(tmpdir(), `bound-test-${Date.now()}-${Math.random()}`);
	});

	afterEach(async () => {
		if (existsSync(testDataDir)) {
			await cleanupTmpDir(testDataDir);
		}
	});

	describe("ensureKeypair", () => {
		it("generates an ML-DSA-87 keypair on first call", async () => {
			const result = await ensureKeypair(testDataDir);
			expect(result.algorithm).toBe("ml-dsa-87");
			expect(result.publicKeySpki.length).toBe(2614);
			expect(result.siteId).toMatch(/^[0-9a-f]{32}$/);
		});

		it("writes host.ml-dsa-87.key / host.ml-dsa-87.pub and never host.key / host.pub", async () => {
			await ensureKeypair(testDataDir);
			expect(existsSync(join(testDataDir, "host.ml-dsa-87.key"))).toBe(true);
			expect(existsSync(join(testDataDir, "host.ml-dsa-87.pub"))).toBe(true);
			expect(existsSync(join(testDataDir, "host.key"))).toBe(false);
			expect(existsSync(join(testDataDir, "host.pub"))).toBe(false);
		});

		// Windows uses NTFS ACLs rather than unix mode bits; `statSync.mode` does not
		// reflect actual access control there.
		it.skipIf(process.platform === "win32")(
			"creates the private key with restrictive permissions (0600)",
			async () => {
				await ensureKeypair(testDataDir);
				const mode = statSync(join(testDataDir, "host.ml-dsa-87.key")).mode & 0o777;
				expect(mode).toBe(0o600);
			},
		);

		it("reuses the existing keypair on second call", async () => {
			const result1 = await ensureKeypair(testDataDir);
			const result2 = await ensureKeypair(testDataDir);
			expect(result2.siteId).toBe(result1.siteId);
			expect(encodeKeyringPublicKey(result2)).toBe(encodeKeyringPublicKey(result1));
		});
	});

	describe("legacy host.key / host.pub", () => {
		function writeLegacyFiles(): { key: Buffer; pub: string } {
			mkdirSync(testDataDir, { recursive: true });
			const key = Buffer.from("not-a-real-pkcs8-key");
			const pub = "ed25519:bm90LWEtcmVhbC1rZXk=";
			writeFileSync(join(testDataDir, "host.key"), key);
			writeFileSync(join(testDataDir, "host.pub"), pub);
			return { key, pub };
		}

		it("loadKeypair ignores a legacy pair and reports no key", async () => {
			writeLegacyFiles();
			expect(await loadKeypair(testDataDir, "ml-dsa-87")).toBeNull();
		});

		it("the boot suite keypair is the same whether host.key / host.pub are absent or present", async () => {
			const absent = await loadSuiteKeypair(testDataDir, "mlkem1024-mldsa87");
			const legacy = writeLegacyFiles();
			const present = await loadSuiteKeypair(testDataDir, "mlkem1024-mldsa87");
			expect(present.algorithm).toBe("ml-dsa-87");
			expect(present.siteId).toBe(absent.siteId);
			expect(encodeKeyringPublicKey(present)).toBe(encodeKeyringPublicKey(absent));
			// The legacy files are neither read nor rewritten.
			expect(readFileSync(join(testDataDir, "host.key"))).toEqual(legacy.key);
			expect(readFileSync(join(testDataDir, "host.pub"), "utf-8")).toBe(legacy.pub);
		});

		it("a host with only host.key / host.pub boots on a fresh ML-DSA-87 key", async () => {
			writeLegacyFiles();
			const kp = await loadSuiteKeypair(testDataDir, "mlkem1024-mldsa87");
			expect(kp.algorithm).toBe("ml-dsa-87");
			expect(existsSync(join(testDataDir, "host.ml-dsa-87.key"))).toBe(true);
		});
	});
});
