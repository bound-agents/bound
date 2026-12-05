import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { generateHostKeypair, loadSuiteKeypair } from "@bound/sync";
import { runKeygen, runPubkey } from "../../keygen";
import { resolveBootSiteId } from "../bootstrap";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
});

describe("resolveBootSiteId", () => {
	it("adopts the key-derived id only for a freshly minted placeholder", () => {
		const derived = "a".repeat(32);
		expect(resolveBootSiteId("123e4567-e89b-42d3-a456-426614174000", true, derived)).toBe(derived);
		// A stale minted placeholder from an interrupted first boot is still replaced.
		expect(resolveBootSiteId("123e4567-e89b-42d3-a456-426614174000", false, derived)).toBe(derived);
	});

	it("keeps an established site id across key changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-siteid-"));
		dirs.push(dir);
		const first = await loadSuiteKeypair(dir, "mlkem1024-mldsa87");
		const established = resolveBootSiteId("placeholder-uuid-x", true, first.siteId);
		expect(established).toBe(first.siteId);

		// A replacement identity key derives a different id...
		const otherDir = mkdtempSync(join(tmpdir(), "bound-siteid-"));
		dirs.push(otherDir);
		const replaced = await generateHostKeypair(otherDir, "ml-dsa-87");
		expect(replaced.siteId).not.toBe(first.siteId);
		// ...but the persisted host_meta.site_id wins.
		expect(resolveBootSiteId(established, false, replaced.siteId)).toBe(first.siteId);
	});
});

describe("boundctl keygen / pubkey", () => {
	it("stages an ml-dsa-87 keypair and prints its base64 SPKI", async () => {
		const root = mkdtempSync(join(tmpdir(), "bound-keygen-"));
		dirs.push(root);
		const configDir = join(root, "config");
		const dataDir = join(root, "data");
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			await runKeygen({ alg: "ml-dsa-87", configDir });
			const spki = readFileSync(join(dataDir, "host.ml-dsa-87.pub"));
			expect(spki.length).toBe(2614);
			const printed = log.mock.calls.map((c) => String(c[0])).join("\n");
			expect(printed).toContain(spki.toString("base64"));

			log.mockClear();
			await runPubkey({ alg: "ml-dsa-87", configDir });
			expect(log.mock.calls[0]?.[0]).toBe(spki.toString("base64"));

			await expect(runKeygen({ alg: "ml-dsa-87", configDir })).rejects.toThrow(/already exists/);
			await expect(runKeygen({ alg: "rsa", configDir })).rejects.toThrow(/Unknown --alg/);
			await expect(runKeygen({ alg: "ed25519", configDir })).rejects.toThrow(/Unknown --alg/);
			await expect(runPubkey({ alg: "ed25519", configDir })).rejects.toThrow(/Unknown --alg/);
		} finally {
			log.mockRestore();
		}
	});
});
