import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	findHostSyncCryptoById,
	parseSyncCryptoStatus,
	serializeSyncCryptoStatus,
} from "../repositories";
import { applySchema } from "../schema";

// #430: hosts.sync_crypto carries each host's booted sync crypto advertisement.

describe("hosts.sync_crypto (#430)", () => {
	it("is present on a fresh schema", () => {
		const db = new Database(":memory:");
		applySchema(db);
		const cols = db.query("PRAGMA table_info(hosts)").all() as Array<{ name: string }>;
		expect(cols.map((c) => c.name)).toContain("sync_crypto");
	});

	it("is added idempotently to a hosts table that predates it", () => {
		const db = new Database(":memory:");
		db.run(
			"CREATE TABLE hosts (site_id TEXT PRIMARY KEY, host_name TEXT NOT NULL, modified_at TEXT NOT NULL, deleted INTEGER DEFAULT 0) STRICT",
		);
		db.run("INSERT INTO hosts (site_id, host_name, modified_at) VALUES ('old', 'old-host', 'x')");
		applySchema(db);
		applySchema(db);
		const cols = db.query("PRAGMA table_info(hosts)").all() as Array<{ name: string }>;
		expect(cols.filter((c) => c.name === "sync_crypto")).toHaveLength(1);
		expect(findHostSyncCryptoById(db, "old")).toEqual({ sync_crypto: null });
		expect(findHostSyncCryptoById(db, "missing")).toBeNull();
	});

	it("serializes with sorted peers and round-trips through the parser", () => {
		const raw = serializeSyncCryptoStatus({ suite: "mlkem1024-mldsa87", pskPeers: ["b", "a"] });
		expect(raw).toBe('{"suite":"mlkem1024-mldsa87","pskPeers":["a","b"]}');
		expect(parseSyncCryptoStatus(raw)).toEqual({
			suite: "mlkem1024-mldsa87",
			pskPeers: ["a", "b"],
		});
	});

	it("parses absent or malformed advertisements as null", () => {
		expect(parseSyncCryptoStatus(null)).toBeNull();
		expect(parseSyncCryptoStatus("")).toBeNull();
		expect(parseSyncCryptoStatus("not json")).toBeNull();
		expect(parseSyncCryptoStatus("null")).toBeNull();
		expect(parseSyncCryptoStatus('{"suite":1,"pskPeers":[]}')).toBeNull();
		expect(parseSyncCryptoStatus('{"suite":"s","pskPeers":["a",2]}')).toEqual({
			suite: "s",
			pskPeers: ["a"],
		});
	});
});
