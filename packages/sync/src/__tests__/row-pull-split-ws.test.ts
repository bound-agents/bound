import { beforeEach, expect, spyOn, test } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { clearColumnCache } from "../reducers.js";
import type { WsTransport } from "../ws-transport.js";
import { createWsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

/**
 * #1102 over a real WebSocket: the spoke must pull more keys than fit in one
 * 16 MiB frame (Bun's default `maxPayloadLength`, which the hub keeps). Long
 * keys keep the row count, and so the consistency pass, small: 24,000 keys of
 * 800 bytes are about 19 MiB of request before encryption.
 */

const OLD = "2026-01-01T00:00:00.000Z";
const ROWS = 24_000;
const KEY_BYTES = 800;
const FRAME_LIMIT = 16 * 1024 * 1024;

const backfillState = (transport: WsTransport) =>
	transport as unknown as { lastBackfillAt: number; backfillRunning: boolean };

beforeEach(clearColumnCache);

test("#1102 a pull larger than one 16 MiB frame completes over a real socket and both hosts match", async () => {
	const cluster = await createWsTestCluster({
		spokeCount: 1,
		basePort: 0,
		testRunId: `rowpull-split-${crypto.randomUUID()}`,
		inMemoryDb: true,
		initializeDb: (db) => {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	const {
		hub,
		spokes: [spoke],
	} = cluster;
	const requests = spyOn(hub.wsTransport, "handleRowPullRequest");
	const rowIds = (db: typeof hub.db) =>
		(db.query("SELECT id FROM semantic_memory ORDER BY id").all() as { id: string }[]).map(
			(row) => row.id,
		);
	try {
		await waitFor({
			description: "the backfill on connect to finish",
			observe: () => backfillState(spoke.wsTransport),
			isReady: (state) => state.lastBackfillAt > 0 && !state.backfillRunning,
			timeoutMs: 10_000,
		});
		// Raw rows: no change_log entry, so only a backfill pull can carry them.
		const insert = hub.db.prepare(
			"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, 'v', 'test', ?, ?, 0)",
		);
		hub.db.transaction(() => {
			for (let i = 0; i < ROWS; i++) {
				const id = String(i).padStart(KEY_BYTES, "k");
				insert.run(id, id, OLD, OLD);
			}
		})();
		const requestBytes = ROWS * (KEY_BYTES + 3);
		expect(requestBytes).toBeGreaterThan(FRAME_LIMIT);

		backfillState(spoke.wsTransport).lastBackfillAt = 0;
		const result = await spoke.wsTransport.runBackfill();
		expect(result).toMatchObject({ requested: ROWS, pulled: ROWS });
		expect(result.incomplete).toBeUndefined();
		expect(requests.mock.calls.length).toBeGreaterThan(1);
		expect(
			requests.mock.calls.reduce(
				(sum, [, payload]) => sum + payload.tables.reduce((n, t) => n + t.pks.length, 0),
				0,
			),
		).toBe(ROWS);
		expect(spoke.wsTransport.hasPeer(hub.siteId)).toBe(true);
		const hubIds = rowIds(hub.db);
		expect(hubIds).toHaveLength(ROWS);
		expect(rowIds(spoke.db)).toEqual(hubIds);
	} finally {
		requests.mockRestore();
		await cluster.cleanup();
	}
}, 120_000);
