import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { applySchema } from "@bound/core";
import { HLC_ZERO, type Logger, TypedEventEmitter } from "@bound/shared";
import { getMinConfirmedHlc, updatePeerCursor } from "../peer-cursor.js";
import { determinePruningMode, pruneChangeLog } from "../pruning.js";
import { WsTransport } from "../ws-transport.js";

const PEER = "spoke";
const OLD = "2026-01-01T00:00:00.000Z_0000_hub";
const GAP = "2026-01-01T00:00:00.001Z_0000_hub";
const NEXT = "2026-01-01T00:00:00.002Z_0000_hub";

function recordGap(db: Database) {
	db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [PEER, GAP, GAP]);
}

test.each([GAP, NEXT])("normal pruning distrusts acknowledgement %s at or beyond a gap", (ack) => {
	using db = new Database(":memory:");
	applySchema(db);
	updatePeerCursor(db, PEER, { last_confirmed: ack });
	updatePeerCursor(db, "other-spoke", { last_confirmed: NEXT });
	db.run("INSERT INTO change_log VALUES (?, 'users', 'user', 'hub', '2026-01-01', '{}')", [NEXT]);
	recordGap(db);
	expect(getMinConfirmedHlc(db)).toBe(HLC_ZERO);
	expect(pruneChangeLog(db, determinePruningMode(db))).toEqual({ deleted: 0 });
});

test("an acknowledgement strictly before the gap remains usable for pruning", () => {
	using db = new Database(":memory:");
	applySchema(db);
	updatePeerCursor(db, PEER, { last_confirmed: OLD });
	recordGap(db);
	expect(getMinConfirmedHlc(db)).toBe(OLD);
});

test("an obligation without its cursor still pins normal pruning", () => {
	using db = new Database(":memory:");
	applySchema(db);
	recordGap(db);
	expect(determinePruningMode(db)).toBe("multi-host");
	updatePeerCursor(db, "other-spoke", { last_confirmed: NEXT });
	expect(getMinConfirmedHlc(db)).toBe(HLC_ZERO);
});

test("a capable peer's paused outbound replay is logged once on each connection", () => {
	using db = new Database(":memory:");
	applySchema(db);
	recordGap(db);
	const warn = mock(() => {});
	const logger = { warn, debug() {}, info() {} } as unknown as Logger;
	const hub = new WsTransport({
		db,
		siteId: "hub",
		eventBus: new TypedEventEmitter(),
		isHub: true,
		logger,
	});
	const send = mock(() => true);
	try {
		for (const count of [1, 2]) {
			hub.addPeer(PEER, send, new Uint8Array(32));
			hub.recordRecoveryCapability(PEER, () => true);
			hub.drainChangelog(PEER, { reconnect: true });
			hub.handleRowPullAck(PEER, { request_id: "pull" });
			hub.drainChangelog(PEER);
			expect(send).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledTimes(count);
			expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("outbound replay paused"), {
				peerSiteId: PEER,
				firstMissedHlc: GAP,
				prunedThroughHlc: GAP,
			});
			hub.removePeer(PEER);
		}
	} finally {
		hub.stop();
	}
});
