import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, getSyncedTableSchemas } from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { pruneChangeLog } from "../pruning.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { WsTransport } from "../ws-transport.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";

const PEER = "spoke";
const OLD = "2026-01-01T00:00:00.000Z_0000_hub";
const GAP = "2026-01-01T00:00:00.001Z_0000_hub";
const NEXT = "2026-01-01T00:00:00.002Z_0000_hub";
const KEY = new Uint8Array(32).fill(1);

function seed(db: Database) {
	applySchema(db);
	updatePeerCursor(db, PEER, { last_confirmed: OLD });
	for (const hlc of [OLD, GAP, NEXT]) {
		db.run("INSERT INTO change_log VALUES (?, 'users', ?, 'hub', '2026-01-01', '{}')", [hlc, hlc]);
	}
}

function entries(db: Database) {
	return db
		.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc")
		.all()
		.map((r) => r.hlc);
}

let db: Database;
let hub: WsTransport;
beforeEach(() => {
	db = new Database(":memory:");
	seed(db);
	hub = new WsTransport({ db, siteId: "hub", eventBus: new TypedEventEmitter(), isHub: true });
});
afterEach(() => {
	hub.stop();
	db.close();
});

function connect() {
	hub.addPeer(PEER, () => true, KEY);
}

function prune(through = GAP) {
	return pruneWithRecoveryForTest(db, through, (id) => hub.canPrunePastAck(id));
}

test("only an authenticated, still-authorized, offline peer can be excluded; production still pins it", () => {
	let authorized = true;
	connect();
	hub.recordRecoveryCapability(PEER, () => authorized);
	expect(prune()).toEqual({ deleted: 1 });
	expect(entries(db)).toEqual([GAP, NEXT]);
	hub.removePeer(PEER);
	expect(pruneChangeLog(db, "multi-host")).toEqual({ deleted: 0 });
	expect(getRecoveryObligation(db, PEER)).toBeNull();
	authorized = false;
	expect(prune()).toEqual({ deleted: 0 });
	expect(entries(db)).toEqual([GAP, NEXT]);
});

test("rollback of the delete also rolls back the recovery obligation", () => {
	connect();
	hub.recordRecoveryCapability(PEER, () => true);
	hub.removePeer(PEER);
	db.run(
		`CREATE TRIGGER reject_prune BEFORE DELETE ON change_log BEGIN SELECT RAISE(ABORT, 'reject prune'); END`,
	);
	expect(() => prune()).toThrow("reject prune");
	expect(getRecoveryObligation(db, PEER)).toBeNull();
	expect(entries(db)).toEqual([OLD, GAP, NEXT]);
});

test.skipIf(process.platform === "win32")(
	"a committed obligation survives SIGKILL and schema initialization, without replication",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-recovery-"));
		const path = join(dir, "test.sqlite");
		try {
			using initial = new Database(path);
			initial.run("PRAGMA journal_mode = WAL");
			seed(initial);
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
			import { Database } from "bun:sqlite";
			import { pruneWithRecoveryForTest } from ${JSON.stringify(new URL("./prune-with-recovery.ts", import.meta.url).href)};
			const db = new Database(process.argv[1]);
			pruneWithRecoveryForTest(db, ${JSON.stringify(GAP)}, () => true);
			process.kill(process.pid, "SIGKILL");
		`,
					path,
				],
				{ stderr: "pipe" },
			);
			await child.exited;
			expect(child.signalCode).toBe("SIGKILL");
			using reopened = new Database(path);
			applySchema(reopened);
			expect(entries(reopened)).toEqual([NEXT]);
			expect(getRecoveryObligation(reopened, PEER)).toEqual({
				first_missed_hlc: GAP,
				pruned_through_hlc: GAP,
			});
			expect(
				getSyncedTableSchemas(reopened).some(
					({ table }) => String(table) === "sync_recovery_obligations",
				),
			).toBe(false);
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);

test("disconnect, cursor removal/re-addition, and legacy reconnect cannot clear an obligation", () => {
	connect();
	hub.recordRecoveryCapability(PEER, () => true);
	hub.removePeer(PEER);
	expect(prune()).toEqual({ deleted: 2 });
	const gap = { first_missed_hlc: GAP, pruned_through_hlc: GAP };
	expect(getRecoveryObligation(db, PEER)).toEqual(gap);
	db.run("DELETE FROM sync_state WHERE peer_site_id = ?", [PEER]);
	expect(prune(NEXT)).toEqual({ deleted: 0 });
	connect();
	hub.seedNewPeer(PEER);
	expect(getPeerCursor(db, PEER)?.last_confirmed).toBe(HLC_ZERO);
	hub.removePeer(PEER);
	expect(prune(NEXT)).toEqual({ deleted: 0 });
	expect(getRecoveryObligation(db, PEER)).toEqual(gap);
	expect(entries(db)).toEqual([NEXT]);
});

test("incomplete, bare, and zero-failure row-pull ACKs never clear or shrink a committed gap", () => {
	connect();
	hub.recordRecoveryCapability(PEER, () => true);
	hub.removePeer(PEER);
	expect(prune()).toEqual({ deleted: 2 });
	expect(prune(NEXT)).toEqual({ deleted: 1 });
	const gap = { first_missed_hlc: GAP, pruned_through_hlc: NEXT };
	connect();
	for (const payload of [
		{ request_id: "incomplete", failed: 1 },
		{ request_id: "legacy" },
		{
			request_id: "zero-failed",
			applied: 1,
			skipped: 0,
			failed: 0,
			by_table: { users: { applied: 1, skipped: 0, failed: 0 } },
		},
	]) {
		hub.handleRowPullAck(PEER, payload);
		expect(getRecoveryObligation(db, PEER)).toEqual(gap);
		expect(getPeerCursor(db, PEER)?.last_confirmed).toBe(OLD);
	}
	hub.removePeer(PEER);
	expect(getRecoveryObligation(db, PEER)).toEqual(gap);
});
