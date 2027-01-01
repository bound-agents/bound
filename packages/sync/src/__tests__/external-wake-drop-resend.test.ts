/**
 * Piece 13 step 9, S7 (C10) test (b), over real WebSocket sync: the frame
 * reached the hub and the connection dropped before the acknowledgement came
 * back. After the stale-transfer sweep re-pends the row, the next begin marks
 * `left_host`, and the record never returns to `queued`, even when that resend
 * is rolled back by a second drop.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	isSpoolTransfer,
	linked,
	online,
	record,
	rowCount,
	sendThenDropBeforeAck,
	socketOf,
	startCluster,
	WAIT,
	wakeRow,
	wrapClientSend,
} from "./external-wake-drop-helpers.js";
import type { WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

const WAKE = "wake-p15c-b";
let cluster: WsTestCluster | null = null;
afterEach(async () => {
	await cluster?.cleanup();
	cluster = null;
});

describe("external wake, resend after a frame left (S7 b)", () => {
	it("a second begin marks left_host and a rolled-back resend stays unsettled-but-sent", async () => {
		const started = await startCluster("p15c-b");
		cluster = started.cluster;
		const { hub, origin, route } = started;

		await sendThenDropBeforeAck(hub, origin, route, WAKE);
		const first = record(origin.db, WAKE);
		expect(first?.state).toBe("sending");
		expect(first?.left_host).toBe(0);
		expect(wakeRow(origin.db, WAKE)?.claim_state).toBe("transferring");

		// The ack is overdue: the running-process sweep re-pends the row.
		origin.wsTransport.sweepAndRedriveStaleDurableWork(new Date(Date.now() + 31_000).toISOString());
		expect(wakeRow(origin.db, WAKE)?.claim_state).toBe("pending");
		expect(record(origin.db, WAKE)?.state).toBe("sending");

		let snapshot: unknown = null;
		let dropped = false;
		const restore = wrapClientSend(origin, (frame, real) => {
			if (!dropped && isSpoolTransfer(frame)) {
				dropped = true;
				socketOf(origin).terminate?.() ?? socketOf(origin).close();
				queueMicrotask(() => {
					snapshot = { row: wakeRow(origin.db, WAKE), record: record(origin.db, WAKE) };
				});
				return false;
			}
			return real(frame);
		});
		await online(hub, origin);
		await waitFor({
			description: "the refused resend",
			observe: () => snapshot,
			isReady: (s) => s !== null,
			...WAIT,
		});
		expect(snapshot).toEqual({
			row: { claim_state: "pending", claim_token: null, last_error: null },
			record: { state: "sending", left_host: 1, transfer_token: null },
		});
		restore();

		// Redial: the resend reaches the hub, which already holds the wake.
		await linked(hub, origin);
		await waitFor({
			description: "the resend acknowledged and the record accepted",
			observe: () => ({ origin: rowCount(origin.db, WAKE), state: record(origin.db, WAKE)?.state }),
			isReady: (s) => s.origin === 0 && s.state === "accepted",
			...WAIT,
		});
		expect(record(origin.db, WAKE)?.left_host).toBe(1);
		// Never two wakes: one row on the route host, none left on the hub.
		await waitFor({
			description: "one copy on the route host",
			observe: () => ({ route: rowCount(route.db, WAKE), hub: rowCount(hub.db, WAKE) }),
			isReady: (s) => s.route === 1 && s.hub === 0,
			...WAIT,
		});
		const kinds = route.db
			.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'notify_wakeup'")
			.get() as { n: number };
		expect(kinds.n).toBe(1);
	}, 60_000);
});
