import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, getSyncCryptoStatus, insertRow } from "@bound/core";
import { publishSyncCryptoStatus } from "../sync-crypto-status";

// #430: the booted sync crypto status is advertised on the synced hosts row
// through the outbox, alongside the local host_meta record (#427).

const SITE = "site-local";

function seedHost(db: Database): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: SITE,
			host_name: "local",
			version: null,
			commit_hash: null,
			sync_url: null,
			mcp_servers: null,
			mcp_tools: null,
			mcp_tool_annotations: null,
			mcp_capabilities: null,
			work_spool_capable: 1,
			models: null,
			online_at: null,
			modified_at: "2026-12-05T00:00:00.000Z",
			platforms: null,
			sync_crypto: null,
			deleted: 0,
		},
		SITE,
	);
}

function hostChangeCount(db: Database): number {
	return (
		db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'hosts' AND row_id = ?")
			.get(SITE) as { n: number }
	).n;
}

function syncCryptoColumn(db: Database): string | null {
	return (
		db.query("SELECT sync_crypto FROM hosts WHERE site_id = ?").get(SITE) as {
			sync_crypto: string | null;
		}
	).sync_crypto;
}

describe("publishSyncCryptoStatus", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		seedHost(db);
	});

	it("writes the suite and sorted PSK peer ids to host_meta and the synced hosts row", () => {
		const before = hostChangeCount(db);
		publishSyncCryptoStatus(db, SITE, {
			suite: "mlkem1024-mldsa87",
			pskPeers: ["peer-b", "peer-a"],
		});

		expect(syncCryptoColumn(db)).toBe(
			'{"suite":"mlkem1024-mldsa87","pskPeers":["peer-a","peer-b"]}',
		);
		expect(getSyncCryptoStatus(db)).toEqual({
			suite: "mlkem1024-mldsa87",
			pskPeers: ["peer-a", "peer-b"],
		});
		// Routed through the outbox so peers replicate it.
		expect(hostChangeCount(db)).toBe(before + 1);
		const entry = db
			.query(
				"SELECT row_data FROM change_log WHERE table_name = 'hosts' AND row_id = ? ORDER BY hlc DESC LIMIT 1",
			)
			.get(SITE) as { row_data: string };
		expect(JSON.parse(entry.row_data).sync_crypto).toBe(
			'{"suite":"mlkem1024-mldsa87","pskPeers":["peer-a","peer-b"]}',
		);
	});

	it("skips the synced write when the advertisement is unchanged (SIGHUP with no PSK edit)", () => {
		publishSyncCryptoStatus(db, SITE, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-a"] });
		const after = hostChangeCount(db);
		publishSyncCryptoStatus(db, SITE, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-a"] });
		expect(hostChangeCount(db)).toBe(after);
	});

	it("re-advertises when a SIGHUP changes the PSK peer set", () => {
		publishSyncCryptoStatus(db, SITE, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-a"] });
		publishSyncCryptoStatus(db, SITE, { suite: "mlkem1024-mldsa87", pskPeers: [] });
		expect(syncCryptoColumn(db)).toBe('{"suite":"mlkem1024-mldsa87","pskPeers":[]}');
	});

	it("clears both records when sync is not configured", () => {
		publishSyncCryptoStatus(db, SITE, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-a"] });
		publishSyncCryptoStatus(db, SITE, null);
		expect(syncCryptoColumn(db)).toBeNull();
		expect(getSyncCryptoStatus(db)).toBeNull();
	});

	it("leaves a fresh null column untouched when sync is not configured", () => {
		const before = hostChangeCount(db);
		publishSyncCryptoStatus(db, SITE, null);
		expect(hostChangeCount(db)).toBe(before);
	});

	it("is a no-op on the hosts table when the host row does not exist yet", () => {
		publishSyncCryptoStatus(db, "unregistered", { suite: "mlkem1024-mldsa87", pskPeers: [] });
		expect(
			db.query("SELECT COUNT(*) AS n FROM hosts WHERE site_id = 'unregistered'").get(),
		).toEqual({
			n: 0,
		});
	});
});
