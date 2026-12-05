import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, createDatabase, setSyncCryptoStatus } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { runSyncStatus } from "../sync-status.js";

const SITE = "sync-status-local-site";
const PEER_A = "aaaaaaaa11111111aaaaaaaa11111111";
const PEER_B = "bbbbbbbb22222222bbbbbbbb22222222";

describe("runSyncStatus crypto visibility (#427)", () => {
	let root: string;
	let configDir: string;
	let dataDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-syncstatus-"));
		configDir = join(root, "config");
		dataDir = join(root, "data");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
	});

	afterEach(async () => {
		await cleanupTmpDir(root);
	});

	function setupDb(crypto: Parameters<typeof setSyncCryptoStatus>[1] | undefined) {
		const db = createDatabase(join(dataDir, "bound.db"));
		applySchema(db);
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [SITE]);
		for (const peer of [PEER_A, PEER_B]) {
			db.run("INSERT INTO sync_state (peer_site_id, last_sync_at, sync_errors) VALUES (?, ?, 0)", [
				peer,
				new Date().toISOString(),
			]);
		}
		if (crypto !== undefined) setSyncCryptoStatus(db, crypto);
		db.close();
	}

	async function capture(): Promise<string> {
		const lines: string[] = [];
		const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		try {
			await runSyncStatus({ configDir });
		} finally {
			spy.mockRestore();
		}
		return lines.join("\n");
	}

	function pskCell(output: string, peer: string): string | undefined {
		const row = output.split("\n").find((l) => l.includes(peer.substring(0, 8)) && l.includes("│"));
		return row
			?.split("│")
			.map((c) => c.trim())
			.filter(Boolean)
			.pop();
	}

	it("shows the booted suite and marks every peer unprotected when no PSKs are configured", async () => {
		setupDb({ suite: "mlkem1024-mldsa87", pskPeers: [] });
		const out = await capture();
		expect(out).toContain("Sync crypto suite: mlkem1024-mldsa87");
		expect(out).toContain("Pre-shared keys: none configured");
		expect(pskCell(out, PEER_A)).toBe("no");
		expect(pskCell(out, PEER_B)).toBe("no");
	});

	it("reports per-peer PSK status for a mixed set", async () => {
		setupDb({ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A] });
		const out = await capture();
		expect(out).toContain("Pre-shared keys: 1 peer(s)");
		expect(pskCell(out, PEER_A)).toBe("yes");
		expect(pskCell(out, PEER_B)).toBe("no");
	});

	it("reports every peer protected when all have PSKs", async () => {
		setupDb({ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A, PEER_B] });
		const out = await capture();
		expect(out).toContain("Pre-shared keys: 2 peer(s)");
		expect(pskCell(out, PEER_A)).toBe("yes");
		expect(pskCell(out, PEER_B)).toBe("yes");
	});

	it("says the suite is unknown when the daemon never recorded it", async () => {
		setupDb(undefined);
		const out = await capture();
		expect(out).toContain("Sync crypto suite: unknown");
		expect(pskCell(out, PEER_A)).toBe("?");
	});
});
