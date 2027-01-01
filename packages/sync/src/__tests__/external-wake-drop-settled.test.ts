/**
 * Piece 13 step 9, S7 (C10) test (c), over real WebSocket sync: a wake whose
 * frame left before the connection dropped expires to `uncertain`; an operator
 * redrive puts the row back to `pending`, and the written-push over that settled
 * record sends no frame and dead-letters the row with
 * EXTERNAL_WAKE_SETTLED_LAST_ERROR.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	deadLetterExpiredDurableWork,
	EXTERNAL_WAKE_SETTLED_LAST_ERROR,
	emitDurableWorkWritten,
	redriveDeadLetterDurableWork,
} from "@bound/core";
import {
	isSpoolTransfer,
	online,
	record,
	rowCount,
	sendThenDropBeforeAck,
	startCluster,
	wakeRow,
	wrapClientSend,
} from "./external-wake-drop-helpers.js";
import type { WsTestCluster } from "./test-harness.js";

const WAKE = "wake-p15c-c";
let cluster: WsTestCluster | null = null;
afterEach(async () => {
	await cluster?.cleanup();
	cluster = null;
});

describe("external wake, written-push over a settled record (S7 c)", () => {
	it("sends no frame and dead-letters the row", async () => {
		const started = await startCluster("p15c-c");
		cluster = started.cluster;
		const { hub, origin, route } = started;

		await sendThenDropBeforeAck(hub, origin, route, WAKE);
		// Expiry while dark: the frame may have left, so the record is uncertain.
		expect(
			deadLetterExpiredDurableWork(origin.db, new Date(Date.now() + 121_000).toISOString()),
		).toBe(1);
		expect(record(origin.db, WAKE)?.state).toBe("uncertain");
		expect(wakeRow(origin.db, WAKE)?.claim_state).toBe("dead_letter");

		await online(hub, origin);
		let spoolFrames = 0;
		const restore = wrapClientSend(origin, (frame, real) => {
			if (isSpoolTransfer(frame)) spoolFrames++;
			return real(frame);
		});
		// Operator redrive, then the write event the push path listens for.
		expect(
			redriveDeadLetterDurableWork(origin.db, WAKE, new Date(Date.now() + 120_000).toISOString()),
		).toBe(true);
		emitDurableWorkWritten([{ id: WAKE, target_site_id: route.siteId }]);
		restore();

		expect(spoolFrames).toBe(0);
		expect(wakeRow(origin.db, WAKE)).toEqual({
			claim_state: "dead_letter",
			claim_token: null,
			last_error: EXTERNAL_WAKE_SETTLED_LAST_ERROR,
		});
		expect(record(origin.db, WAKE)).toEqual({
			state: "uncertain",
			left_host: 0,
			transfer_token: null,
		});
		// The copy the hub forwarded before the drop is the only one.
		expect(rowCount(route.db, WAKE)).toBe(1);
		expect(rowCount(hub.db, WAKE)).toBe(0);
	}, 60_000);
});
