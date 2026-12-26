import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

	it("shows the local transfer status and the next step", async () => {
		setupDb(undefined);
		{
			using db = createDatabase(join(dataDir, "bound.db"));
			db.run(
				"INSERT INTO sync_recovery_transfer (peer_site_id, status, first_missed_hlc, pruned_through_hlc) VALUES (?, 'waiting', 'first', 'last')",
				[PEER_A],
			);
		}
		expect(await capture()).toContain(
			`${PEER_A}: recovery transfer waiting; retries automatically`,
		);
	});
	it("shows durable source size failures after reopening the hub database", async () => {
		setupDb(undefined);
		{
			using db = createDatabase(join(dataDir, "bound.db"));
			db.run(
				"INSERT INTO sync_recovery_conflicts VALUES (?, 'users', NULL, 'source-row-too-large', 'first')",
				[PEER_A],
			);
		}
		const out = await capture();
		expect(out).toContain("users");
		expect(out).toContain("source-row-too-large");
		expect(out).toContain(`${PEER_A}: recovery source row too large`);
		expect(out).not.toContain("merge blocked");
	});
});

describe("runSyncStatus PSK policy and diagnostics (#427)", () => {
	let root: string;
	let configDir: string;
	let dataDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-syncstatus-policy-"));
		configDir = join(root, "config");
		dataDir = join(root, "data");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
	});

	afterEach(async () => {
		await cleanupTmpDir(root);
	});

	function setupDb(
		crypto: Parameters<typeof setSyncCryptoStatus>[1],
		advertised: Record<string, unknown> = {},
	) {
		const db = createDatabase(join(dataDir, "bound.db"));
		applySchema(db);
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [SITE]);
		const now = new Date().toISOString();
		for (const [peer, name] of [
			[PEER_A, "peer-a"],
			[PEER_B, "peer-b"],
		] as const) {
			db.run("INSERT INTO sync_state (peer_site_id, last_sync_at, sync_errors) VALUES (?, ?, 0)", [
				peer,
				now,
			]);
			const ad = advertised[peer];
			db.run(
				"INSERT INTO hosts (site_id, host_name, modified_at, deleted, sync_crypto) VALUES (?, ?, ?, 0, ?)",
				[peer, name, now, ad === undefined ? null : JSON.stringify(ad)],
			);
		}
		setSyncCryptoStatus(db, crypto);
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

	it("states the policy is disabled and how to enable it when no PSKs are configured", async () => {
		setupDb({ suite: "mlkem1024-mldsa87", pskPeers: [] });
		const out = await capture();
		expect(out).toContain("PSK policy: disabled (optional)");
		expect(out).toContain("boundctl keygen --psk");
		expect(out).not.toContain("mismatches");
	});

	it("names the unprotected peers for a partial policy", async () => {
		setupDb({ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A] });
		const out = await capture();
		expect(out).toContain(
			"PSK policy: enabled for 1 of 2 peer(s); without a PSK: peer-b (bbbbbbbb)",
		);
	});

	it("reports full coverage when every peer has a PSK", async () => {
		setupDb({ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A, PEER_B] });
		const out = await capture();
		expect(out).toContain("PSK policy: enabled for all 2 peer(s).");
	});

	it("flags one-sided PSK pairs in both directions with a fix", async () => {
		setupDb(
			{ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A] },
			{
				[PEER_A]: { suite: "mlkem1024-mldsa87", pskPeers: [] },
				[PEER_B]: { suite: "mlkem1024-mldsa87", pskPeers: [SITE] },
			},
		);
		const out = await capture();
		expect(out).toContain("⚠ Sync crypto mismatches:");
		expect(out).toContain(
			"psk: this host has a PSK for peer-a (aaaaaaaa), but the peer has none for this host",
		);
		expect(out).toContain(
			"psk: peer-b (bbbbbbbb) has a PSK for this host, but this host has none for it",
		);
		expect(out).toContain("boundctl config reload psk");
	});

	it("stays quiet when both ends agree", async () => {
		setupDb(
			{ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A] },
			{ [PEER_A]: { suite: "mlkem1024-mldsa87", pskPeers: [SITE] } },
		);
		const out = await capture();
		expect(out).not.toContain("mismatches");
	});

	it("flags a suite mismatch against a peer's advertisement", async () => {
		setupDb(
			{ suite: "mlkem1024-mldsa87", pskPeers: [] },
			{ [PEER_A]: { suite: "future-suite", pskPeers: [] } },
		);
		const out = await capture();
		expect(out).toContain(
			"suite: peer-a (aaaaaaaa) booted future-suite, this host booted mlkem1024-mldsa87",
		);
	});

	it("never prints key material, even when psk.json and an advertisement carry it", async () => {
		const secret = Buffer.alloc(32, 7).toString("base64");
		writeFileSync(join(configDir, "psk.json"), JSON.stringify({ peers: { [PEER_A]: secret } }));
		writeFileSync(join(dataDir, "host.psk"), `${secret}\n`, { mode: 0o600 });
		setupDb(
			{ suite: "mlkem1024-mldsa87", pskPeers: [PEER_A] },
			{ [PEER_A]: { suite: "mlkem1024-mldsa87", pskPeers: [SITE], psk: secret } },
		);
		const out = await capture();
		expect(out).not.toContain(secret);
	});
});
