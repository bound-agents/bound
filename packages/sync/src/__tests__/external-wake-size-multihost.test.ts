/**
 * Piece 13 step 8 (R-ET37) over real WebSocket sync: the largest wake the
 * builder accepts passes from the starting host through the hub to the route host.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	queueExternalWake,
	readExternalWakeSend,
	setChangelogEventBus,
} from "@bound/core";
import { EXTERNAL_WAKE_MAX_PAYLOAD_BYTES } from "@bound/shared";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

const MIN_VERSION = "0.0.391";
const WAKE = "wake-p14o";
const T0 = "2026-01-01T00:00:00.000Z";
const HEAVY = '"q" \\ b\n\t\u0001</x>&日本語🚆é';

let cluster: WsTestCluster | null = null;
afterEach(async () => {
	await cluster?.cleanup();
	cluster = null;
});

function seed(db: Database, siteId: string): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	db.run("UPDATE hosts SET version = ?", [MIN_VERSION]);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u1', 'web', 'seed', 0, ?, ?, ?, 0)",
		[T0, T0, T0],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-1', 't-1', 'user', 'hi', ?, ?, 'seed', 0)",
		[T0, T0],
	);
}

/** A payload of exactly `bytes` UTF-8 bytes, half of it escape-heavy and non-ASCII. */
function payloadOfBytes(bytes: number): string {
	const shell = (varying: string) =>
		JSON.stringify({
			thread_id: "t-1",
			route_id: "route:agy:m",
			triggers: [{ message_id: "m-1" }],
			trigger_count: 1,
			repeated: { known: true, keys: [] },
			context: { history_sources: [], varying },
		});
	const unit = Buffer.byteLength(JSON.stringify(HEAVY), "utf8") - 2;
	const heavy = HEAVY.repeat(Math.floor(bytes / 2 / unit));
	const rest = bytes - Buffer.byteLength(shell(heavy), "utf8");
	return shell(heavy + "a".repeat(rest));
}

describe("largest accepted external wake over real sync (piece 13 step 8)", () => {
	it("passes from the starting host through the hub to the route host unchanged", async () => {
		cluster = await createWsTestCluster({
			spokeCount: 2,
			basePort: 0,
			testRunId: `p14o-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			inMemoryDb: true,
			initializeDb: (db) => {
				applySchema(db);
				applyMetricsSchema(db);
			},
		});
		setChangelogEventBus(cluster.hub.eventBus);
		const hub = cluster.hub;
		const [origin, route] = cluster.spokes;
		for (const node of [hub, origin, route]) seed(node.db, node.siteId);

		const payload = payloadOfBytes(EXTERNAL_WAKE_MAX_PAYLOAD_BYTES);
		expect(Buffer.byteLength(payload, "utf8")).toBe(EXTERNAL_WAKE_MAX_PAYLOAD_BYTES);
		const started = performance.now();
		expect(
			queueExternalWake(
				origin.db,
				{
					id: WAKE,
					target_site_id: route.siteId,
					kind: "notify_wakeup",
					payload,
					idempotency_key: `notify:${WAKE}`,
					expires_at: new Date(Date.now() + 120_000).toISOString(),
					source_site: origin.siteId,
				},
				{ thread_id: "t-1", turn_kind: "message", owner_id: null },
				{ hubSiteId: hub.siteId, minVersion: MIN_VERSION },
			),
		).toBe(true);
		const row = (db: Database) =>
			db
				.query<{ claim_state: string; payload: string }, [string]>(
					"SELECT claim_state, payload FROM durable_work WHERE id = ?",
				)
				.get(WAKE);
		await waitFor({
			description: "the wake to land on the route host and leave the hub",
			observe: () => ({
				state: readExternalWakeSend(origin.db, WAKE)?.state ?? null,
				hub: row(hub.db)?.claim_state ?? null,
				route: row(route.db)?.claim_state ?? null,
			}),
			isReady: (s) => s.state === "accepted" && s.hub === null && s.route !== null,
			timeoutMs: 30_000,
			intervalMs: 10,
		});
		console.log(
			`largest wake origin -> hub -> route: ${Math.round(performance.now() - started)} ms`,
		);
		expect(row(origin.db)).toBeNull();
		const landed = row(route.db);
		expect(landed?.claim_state).not.toBe("dead_letter");
		expect(
			landed?.payload === payload || JSON.stringify(JSON.parse(landed?.payload ?? "")) === payload,
		).toBe(true);
	}, 60_000);
});
