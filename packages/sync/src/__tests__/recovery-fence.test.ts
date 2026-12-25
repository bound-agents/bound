import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import { HLC_ZERO, type Logger, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { getConfirmedSyncWatermark, getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { pruneChangeLog } from "../pruning.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";

const PEER = "spoke";
const OLD = "2026-01-01T00:00:00.000Z_0000_hub";
const GAP = "2026-01-01T00:00:00.001Z_0000_hub";
const NEXT = "2026-01-01T00:00:00.002Z_0000_hub";
const LIVE = "2026-01-01T00:00:00.003Z_0000_hub";
const KEY = new Uint8Array(32).fill(1);

function insertEntry(db: Database, hlc: string) {
	db.run("INSERT INTO change_log VALUES (?, 'users', ?, 'hub', '2026-01-01', '{}')", [hlc, hlc]);
}

function transport(db: Database) {
	const eventBus = new TypedEventEmitter();
	const warn = mock(() => {});
	const logger = { warn, debug() {}, info() {} } as unknown as Logger;
	const hub = new WsTransport({ db, siteId: "hub", eventBus, isHub: true, logger });
	const frames: number[] = [];
	const add = (capable: boolean) => {
		hub.addPeer(
			PEER,
			(frame) => {
				frames.push(frame[0]);
				return true;
			},
			KEY,
		);
		if (capable) hub.recordRecoveryCapability(PEER, () => true);
		hub.seedNewPeer(PEER);
	};
	return { hub, eventBus, frames, add, warn };
}

function makeGap(db: Database, f: ReturnType<typeof transport>, lastSent = OLD) {
	applySchema(db);
	f.add(true);
	updatePeerCursor(db, PEER, { last_confirmed: OLD, last_sent: lastSent });
	f.hub.removePeer(PEER);
	for (const hlc of [OLD, GAP, NEXT]) insertEntry(db, hlc);
	expect(pruneWithRecoveryForTest(db, GAP, (id) => f.hub.canPrunePastAck(id))).toEqual({
		deleted: 2,
	});
}

function expectPinned(db: Database) {
	expect(getPeerCursor(db, PEER)).toMatchObject({ last_sent: OLD, last_confirmed: OLD });
	expect(getConfirmedSyncWatermark(db, PEER)).toBe(OLD);
	expect(getRecoveryObligation(db, PEER)).toEqual({
		first_missed_hlc: GAP,
		pruned_through_hlc: GAP,
	});
}

test("a returning capable spoke's plain ACK cannot advance either outbound cursor", () => {
	using db = new Database(":memory:");
	const f = transport(db);
	try {
		makeGap(db, f);
		f.add(true);
		f.hub.handleChangelogAck(PEER, { cursor: NEXT });
		expectPinned(db);
	} finally {
		f.hub.stop();
	}
});

test("even an ACK for a tracked legacy snapshot cannot bridge a recovery gap", () => {
	using db = new Database(":memory:");
	const f = transport(db);
	try {
		makeGap(db, f);
		f.add(true);
		// A bare SNAPSHOT_ACK without tracked state already cannot advance the cursor.
		const { snapshotStates } = f.hub as unknown as {
			snapshotStates: Map<string, { snapshotHlc: string }>;
		};
		snapshotStates.set(PEER, { snapshotHlc: NEXT });
		f.hub.handleSnapshotAck(PEER, { snapshot_hlc: NEXT });
		expect(snapshotStates.has(PEER)).toBe(false);
		expectPinned(db);
	} finally {
		f.hub.stop();
	}
});

test("recording a gap revokes optimistic send progress and cursor writes cannot cross the boundary", () => {
	using db = new Database(":memory:");
	const f = transport(db);
	try {
		makeGap(db, f, NEXT);
		expectPinned(db);
		updatePeerCursor(db, PEER, { last_sent: GAP, last_confirmed: GAP });
		updatePeerCursor(db, PEER, { last_sent: NEXT });
		expectPinned(db);
	} finally {
		f.hub.stop();
	}
});

test("delegation fails closed if a stored confirmation is already beyond a pending gap", () => {
	using db = new Database(":memory:");
	const f = transport(db);
	try {
		makeGap(db, f);
		db.run("UPDATE sync_state SET last_confirmed = ? WHERE peer_site_id = ?", [NEXT, PEER]);
		expect(getConfirmedSyncWatermark(db, PEER)).toBe(HLC_ZERO);
	} finally {
		f.hub.stop();
	}
});

test("reconnect, row-pull ACK and live writes do not send across the gap or arm a retry", async () => {
	using db = new Database(":memory:");
	const f = transport(db);
	try {
		makeGap(db, f);
		f.hub.start();
		f.add(true);
		f.hub.drainChangelog(PEER, { reconnect: true });
		f.hub.handleRowPullAck(PEER, { request_id: "pull" });
		insertEntry(db, LIVE);
		f.eventBus.emit("changelog:written", { hlc: LIVE, tableName: "users", siteId: "hub" });
		await Promise.resolve();
		f.hub.resumeChangelogDrain(PEER);
		expect(f.frames).toEqual([]);
		expectPinned(db);
	} finally {
		f.hub.stop();
	}
});

test("legacy rollback logs once per connection and cannot retain offline prune eligibility", () => {
	using db = new Database(":memory:");
	const f = transport(db);
	try {
		makeGap(db, f);
		expect(f.hub.canPrunePastAck(PEER)).toBe(true);
		for (let connection = 1; connection <= 2; connection++) {
			f.add(false);
			f.hub.drainChangelog(PEER, { reconnect: true });
			f.hub.handleChangelogAck(PEER, { cursor: NEXT });
			f.hub.handleRowPullAck(PEER, { request_id: "pull" });
			f.hub.resumeChangelogDrain(PEER);
			expect(f.warn).toHaveBeenCalledTimes(connection);
			expectPinned(db);
			f.hub.removePeer(PEER);
			expect(f.hub.canPrunePastAck(PEER)).toBe(false);
			expect(pruneWithRecoveryForTest(db, NEXT, (id) => f.hub.canPrunePastAck(id))).toEqual({
				deleted: 0,
			});
		}
		expect(f.frames).not.toContain(WsMessageType.CHANGELOG_PUSH);
	} finally {
		f.hub.stop();
	}
});

test("a restarted hub reopens the gap before processing ordinary replay or ACKs", () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-recovery-fence-"));
	const path = join(dir, "test.sqlite");
	try {
		{
			using db = new Database(path);
			const f = transport(db);
			try {
				makeGap(db, f);
			} finally {
				f.hub.stop();
			}
		}
		using reopened = new Database(path);
		applySchema(reopened);
		const restarted = transport(reopened);
		try {
			expect(restarted.hub.canPrunePastAck(PEER)).toBe(false);
			restarted.add(true);
			restarted.hub.drainChangelog(PEER, { reconnect: true });
			restarted.hub.handleChangelogAck(PEER, { cursor: NEXT });
			expect(restarted.frames).toEqual([]);
			expectPinned(reopened);
			expect(pruneChangeLog(reopened, "multi-host")).toEqual({ deleted: 0 });
		} finally {
			restarted.hub.stop();
		}
	} finally {
		cleanupTmpDirSync(dir);
	}
});
