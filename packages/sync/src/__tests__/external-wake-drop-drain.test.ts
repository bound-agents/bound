/**
 * Piece 13 step 9, S7 (C10) test (a), over real WebSocket sync: a batch drain
 * whose socket is closed as the SPOOL_TRANSFER frame is handed to it. The row
 * the drain began and its ledger entry return to `pending`/`queued`; a row the
 * drain did not begin keeps its state and token.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { beginDurableWorkTransfer } from "@bound/core";
import {
	isSpoolTransfer,
	linked,
	online,
	queue,
	record,
	rowCount,
	socketOf,
	startCluster,
	unlinked,
	WAIT,
	wakeRow,
	wrapClientSend,
} from "./external-wake-drop-helpers.js";
import type { WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

let cluster: WsTestCluster | null = null;
afterEach(async () => {
	await cluster?.cleanup();
	cluster = null;
});

describe("external wake, batch drain over a dropped socket (S7 a)", () => {
	it("rolls back only the rows the drain began; the wake lands once", async () => {
		const started = await startCluster("p15c-a");
		cluster = started.cluster;
		const { hub, origin, route } = started;
		origin.wsClient.close();
		await unlinked(hub, origin);

		queue(origin, route, hub, "wake-new");
		queue(origin, route, hub, "wake-old");
		// An earlier attempt began wake-old; its frame is in flight or lost.
		const oldToken = beginDurableWorkTransfer(origin.db, "wake-old");
		expect(oldToken).toBeTruthy();
		expect(record(origin.db, "wake-new")).toEqual({
			state: "queued",
			left_host: 0,
			transfer_token: null,
		});
		expect(record(origin.db, "wake-old")).toEqual({
			state: "sending",
			left_host: 0,
			transfer_token: oldToken,
		});

		let snapshot: unknown = null;
		let dropped = false;
		const restore = wrapClientSend(origin, (frame, real) => {
			if (!dropped && isSpoolTransfer(frame)) {
				dropped = true;
				socketOf(origin).terminate?.() ?? socketOf(origin).close();
				// The drain's rollback runs synchronously after this returns.
				queueMicrotask(() => {
					snapshot = {
						newRow: wakeRow(origin.db, "wake-new"),
						newRecord: record(origin.db, "wake-new"),
						oldRow: wakeRow(origin.db, "wake-old"),
						oldRecord: record(origin.db, "wake-old"),
					};
				});
				return false;
			}
			return real(frame);
		});
		await online(hub, origin);
		await waitFor({
			description: "the refused drain",
			observe: () => snapshot,
			isReady: (s) => s !== null,
			...WAIT,
		});
		expect(snapshot).toEqual({
			newRow: { claim_state: "pending", claim_token: null, last_error: null },
			newRecord: { state: "queued", left_host: 0, transfer_token: null },
			oldRow: { claim_state: "transferring", claim_token: oldToken, last_error: null },
			oldRecord: { state: "sending", left_host: 0, transfer_token: oldToken },
		});
		restore();

		// The client redials after the drop; both wakes land once each.
		await linked(hub, origin);
		await waitFor({
			description: "both wakes accepted and on the route host",
			observe: () => ({
				states: [record(origin.db, "wake-new")?.state, record(origin.db, "wake-old")?.state],
				route: [rowCount(route.db, "wake-new"), rowCount(route.db, "wake-old")],
			}),
			isReady: (s) => s.states.every((x) => x === "accepted") && s.route.every((n) => n === 1),
			...WAIT,
		});
		expect(rowCount(origin.db, "wake-new") + rowCount(origin.db, "wake-old")).toBe(0);
		const onRoute = route.db
			.query("SELECT id FROM durable_work WHERE kind = 'notify_wakeup' ORDER BY id")
			.all() as Array<{ id: string }>;
		expect(onRoute.map((r) => r.id)).toEqual(["wake-new", "wake-old"]);
	}, 60_000);
});
