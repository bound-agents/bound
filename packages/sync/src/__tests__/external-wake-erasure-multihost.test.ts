/**
 * Piece 13 step 4 (R-ET113, D7) across connected hosts: a starting host, the hub
 * and a route host over real WebSocket sync. A queued external wake is erased on
 * every host holding a copy when a source it lists is erased anywhere.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	drainExternalWakeErasures,
	externalWakeSourcesErased,
	queueExternalWake,
	readExternalWakeSend,
	readExternalWakeTurn,
	setChangelogEventBus,
	updateRow,
} from "@bound/core";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

// EXTERNAL_WAKE_MIN_VERSION is null: the gate gets this minimum, and every host row
// in the fixture advertises it.
const MIN_VERSION = "0.0.391";
const WAKE = "wake-p13m";
const REDACTED = "[redacted]";
const T0 = "2026-01-01T00:00:00.000Z";
const WAIT = { timeoutMs: 10_000, intervalMs: 5 };

type Node = WsTestCluster["spokes"][number];
type Hub = WsTestCluster["hub"];
type Row = Record<string, unknown>;

let cluster: WsTestCluster | null = null;
afterEach(async () => {
	await cluster?.cleanup();
	cluster = null;
});

function rawInsert(db: Database, table: string, row: Row): void {
	const columns = Object.keys(row);
	db.run(
		`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		Object.values(row) as Array<string | number | null>,
	);
}

/** The same rows on every host, written raw so no changelog traffic precedes the test. */
function seed(db: Database, siteId: string): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	db.run("UPDATE hosts SET version = ?", [MIN_VERSION]);
	const thread = {
		user_id: "u1",
		interface: "web",
		host_origin: "seed",
		color: 0,
		created_at: T0,
		last_message_at: T0,
		modified_at: T0,
		deleted: 0,
	};
	rawInsert(db, "threads", { ...thread, id: "t-1" });
	rawInsert(db, "threads", { ...thread, id: "t-2", title: "other", summary: "other summary" });
	const message = {
		thread_id: "t-1",
		role: "user",
		created_at: T0,
		modified_at: T0,
		host_origin: "seed",
		deleted: 0,
	};
	rawInsert(db, "messages", { ...message, id: "m-1", content: "secret" });
	rawInsert(db, "messages", { ...message, id: "m-2", content: "unrelated" });
	rawInsert(db, "semantic_memory", {
		id: "mem-1",
		key: "k",
		value: "remembered",
		source: "t-2",
		created_at: T0,
		modified_at: T0,
		deleted: 0,
	});
}

async function start(): Promise<{ hub: Hub; origin: Node; route: Node }> {
	cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: `p13m-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		inMemoryDb: true,
		initializeDb: (db) => {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	setChangelogEventBus(cluster.hub.eventBus);
	const [origin, route] = cluster.spokes;
	for (const node of [cluster.hub, origin, route]) seed(node.db, node.siteId);
	return { hub: cluster.hub, origin, route };
}

function payloadFor(keys: string[]): Row {
	return {
		thread_id: "t-1",
		route_id: "route:agy:m",
		triggers: [{ message_id: "m-1" }],
		trigger_count: 1,
		repeated: { known: true, keys },
		context: { history_sources: [] },
	};
}

const expiresAt = () => new Date(Date.now() + 60_000).toISOString();

function queue(origin: Node, route: Node, hub: Hub, keys: string[] = []): void {
	expect(
		queueExternalWake(
			origin.db,
			{
				id: WAKE,
				target_site_id: route.siteId,
				kind: "notify_wakeup",
				payload: JSON.stringify(payloadFor(keys)),
				idempotency_key: `notify:${WAKE}`,
				expires_at: expiresAt(),
				source_site: origin.siteId,
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			{ hubSiteId: hub.siteId, minVersion: MIN_VERSION },
		),
	).toBe(true);
}

const wakeRow = (db: Database) =>
	db
		.query<{ claim_state: string; target_site_id: string }, [string]>(
			"SELECT claim_state, target_site_id FROM durable_work WHERE id = ?",
		)
		.get(WAKE);
const replies = (db: Database) =>
	db
		.query<{ target_site_id: string; ref_id: string; payload: string }, []>(
			"SELECT target_site_id, ref_id, payload FROM durable_work WHERE kind = 'error'",
		)
		.all();
const alerts = (db: Database) =>
	(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get() as { n: number }).n;
const sendState = (db: Database) => readExternalWakeSend(db, WAKE)?.state ?? null;
const column = (db: Database, table: string, id: string, name: string) =>
	(db.query(`SELECT ${name} AS v FROM ${table} WHERE id = ?`).get(id) as { v: unknown } | null)?.v;

async function offline(hub: Hub, route: Node): Promise<void> {
	route.wsClient.close();
	await waitFor({
		description: "the hub to lose the route host",
		observe: () => hub.wsTransport.hasPeer(route.siteId),
		isReady: (connected) => !connected,
		...WAIT,
	});
}

/** `close()` stops the client for good; clear that flag and dial again. */
async function online(hub: Hub, route: Node): Promise<void> {
	(route.wsClient as unknown as { stopped: boolean }).stopped = false;
	await route.wsClient.connect();
	await waitFor({
		description: "the route host and the hub to reconnect",
		observe: () => [hub.wsTransport.hasPeer(route.siteId), route.wsTransport.hasPeer(hub.siteId)],
		isReady: (links) => links.every(Boolean),
		...WAIT,
	});
}

async function heldOnHub(hub: Hub, origin: Node, route: Node, keys: string[] = []): Promise<void> {
	await offline(hub, route);
	queue(origin, route, hub, keys);
	await waitFor({
		description: "the wake to wait on the hub, acknowledged to the starting host",
		observe: () => ({
			origin: wakeRow(origin.db),
			state: sendState(origin.db),
			hub: wakeRow(hub.db),
		}),
		isReady: (s) => s.origin === null && s.state === "accepted" && s.hub?.claim_state === "pending",
		...WAIT,
	});
}

async function heldOnRoute(hub: Hub, origin: Node, route: Node): Promise<void> {
	queue(origin, route, hub);
	await waitFor({
		description: "the wake to wait unclaimed on the route host",
		observe: () => ({
			state: sendState(origin.db),
			hub: wakeRow(hub.db),
			route: wakeRow(route.db),
		}),
		isReady: (s) => s.state === "accepted" && s.hub === null && s.route?.claim_state === "pending",
		...WAIT,
	});
}

/** A local erasure, then the drain the local erasure paths run after their write. */
function erase(
	node: Node | Hub,
	table: "messages" | "semantic_memory" | "threads",
	id: string,
	update: Row,
): void {
	updateRow(node.db, table, id, update as never, node.siteId);
	drainExternalWakeErasures(node.db, node.siteId);
}

async function settledErased(origin: Node): Promise<void> {
	await waitFor({
		description: "the starting host's record to settle erased",
		observe: () => ({ state: sendState(origin.db), alerts: alerts(origin.db) }),
		isReady: (s) => s.state === "erased" && s.alerts >= 1,
		...WAIT,
	});
	expect(alerts(origin.db)).toBe(1);
}

const erasures = [
	{
		name: "a listed message is redacted",
		keys: [] as string[],
		table: "messages" as const,
		id: "m-1",
		update: { content: REDACTED },
		seen: (db: Database) => column(db, "messages", "m-1", "content") === REDACTED,
	},
	{
		name: "a repeated memory is forgotten",
		keys: ["memory:mem-1"],
		table: "semantic_memory" as const,
		id: "mem-1",
		update: { deleted: 1 },
		seen: (db: Database) => column(db, "semantic_memory", "mem-1", "deleted") === 1,
	},
	{
		name: "a repeated thread is soft-deleted",
		keys: ["thread:t-2"],
		table: "threads" as const,
		id: "t-2",
		update: { deleted: 1 },
		seen: (db: Database) => column(db, "threads", "t-2", "deleted") === 1,
	},
];

describe("external wake erasure across connected hosts", () => {
	it.each(erasures)(
		"held on the hub, route host offline: $name on the starting host removes every copy",
		async ({ keys, table, id, update, seen }) => {
			const { hub, origin, route } = await start();
			await heldOnHub(hub, origin, route, keys);

			erase(origin, table, id, update);
			expect(sendState(origin.db)).toBe("erased");
			expect(alerts(origin.db)).toBe(1);

			await waitFor({
				description: "the hub's copy to disappear",
				observe: () => wakeRow(hub.db),
				isReady: (row) => row === null,
				...WAIT,
			});
			expect(replies(hub.db)).toEqual([]);

			await online(hub, route);
			await waitFor({
				description: "the route host to catch up on the erasure",
				observe: () => seen(route.db),
				isReady: Boolean,
				...WAIT,
			});
			expect(wakeRow(route.db)).toBeNull();
			expect(readExternalWakeTurn(route.db, WAKE)).toBeNull();
			expect(replies(origin.db)).toEqual([]);
			expect(replies(hub.db)).toEqual([]);
			expect(sendState(origin.db)).toBe("erased");
			expect(alerts(origin.db)).toBe(1);
		},
	);

	it("held unclaimed on the route host: the redaction arriving by sync refuses it, and a resend is refused again", async () => {
		const { hub, origin, route } = await start();
		await heldOnRoute(hub, origin, route);

		erase(origin, "messages", "m-1", { content: REDACTED });
		expect(sendState(origin.db)).toBe("erased");

		await waitFor({
			description: "the route host to delete its inbox row",
			observe: () => wakeRow(route.db),
			isReady: (row) => row === null,
			...WAIT,
		});
		const link = readExternalWakeTurn(route.db, WAKE);
		expect(link?.state).toBe("refused");
		expect(link?.turn_id).toBeNull();
		const refusal = JSON.parse(link?.outcome ?? "null") as { kind: string; body: Row };
		expect(refusal.kind).toBe("error");
		expect(refusal.body).toMatchObject({ code: "external_wake_refused", reason: "erased" });

		const [reply] = await waitFor({
			description: "the refusal to reach the starting host",
			observe: () => replies(origin.db),
			isReady: (rows) => rows.length === 1,
			...WAIT,
		});
		expect(reply.ref_id).toBe(WAKE);
		expect(JSON.parse(reply.payload)).toMatchObject({ reason: "erased", retriable: false });
		expect(sendState(origin.db)).toBe("erased");
		expect(alerts(origin.db)).toBe(1);

		// A late resend of the same wake through the hub (the hub's copy was pruned,
		// then redriven): the hub already has the redaction, so it stores and forwards
		// only the stub, and the route host stores only the stub.
		const payload = payloadFor([]);
		const resend = (token: string) => ({
			entries: [
				{
					id: WAKE,
					target_site_id: route.siteId,
					kind: "notify_wakeup",
					payload,
					idempotency_key: `notify:${WAKE}`,
					expires_at: expiresAt(),
					source_site: origin.siteId,
					token,
				},
			],
		});
		const stub = { thread_id: "t-1", route_id: "route:agy:m", erased: true };
		const stored = (db: Database) =>
			db
				.query<{ payload: string }, [string]>("SELECT payload FROM durable_work WHERE id = ?")
				.get(WAKE)?.payload ?? null;
		await waitFor({
			description: "the hub to apply the redaction",
			observe: () => column(hub.db, "messages", "m-1", "content"),
			isReady: (v) => v === REDACTED,
			...WAIT,
		});
		const hubWrites: string[] = [];
		hub.eventBus.on("durable_work:written", (row) => {
			if (row.id === WAKE) hubWrites.push(stored(hub.db) ?? "gone");
		});
		hub.wsTransport.handleSpoolTransfer(origin.siteId, resend("late-hub") as never, true);
		expect(hubWrites.map((p) => JSON.parse(p))).toEqual([stub]);
		await waitFor({
			description: "the hub to forward the stub to the route host",
			observe: () => ({ hub: wakeRow(hub.db), route: stored(route.db) }),
			isReady: (s) => s.hub === null && s.route !== null,
			...WAIT,
		});
		expect(JSON.parse(stored(route.db) ?? "null")).toEqual(stub);
		expect(wakeRow(route.db)?.claim_state).toBe("pending");

		// A direct resend to the route host: the fence holds, the row stays the stub.
		route.wsTransport.handleSpoolTransfer(hub.siteId, resend("late-resend") as never);
		expect(JSON.parse(stored(route.db) ?? "null")).toEqual(stub);
		expect(externalWakeSourcesErased(route.db, stored(route.db) ?? "")).toBe(true);
		// Store time, fence pruned: only the stub is written.
		route.db.run("DELETE FROM durable_work WHERE id = ?", [WAKE]);
		route.wsTransport.handleSpoolTransfer(hub.siteId, resend("late-resend-2") as never);
		expect(JSON.parse(stored(route.db) ?? "null")).toEqual(stub);
		for (const db of [origin.db, hub.db, route.db]) {
			expect(
				db
					.query<{ n: number }, [string]>(
						"SELECT COUNT(*) AS n FROM durable_work WHERE instr(payload, ?) > 0",
					)
					.get("trigger_count")?.n,
			).toBe(0);
		}

		// An erasure naming the resent row leaves the refused link as it is, writes no
		// second refusal, and keeps the row only as a stub (its fence).
		route.db.run(
			"INSERT OR IGNORE INTO external_wake_erasures (kind, source_id) VALUES ('message', 'm-1')",
		);
		expect(drainExternalWakeErasures(route.db, route.siteId)).toBe(0);
		expect(readExternalWakeTurn(route.db, WAKE)).toEqual(link);
		const kept = route.db
			.query<{ claim_state: string; payload: string }, [string]>(
				"SELECT claim_state, payload FROM durable_work WHERE id = ?",
			)
			.get(WAKE);
		expect(kept?.claim_state).toBe("pending");
		expect(JSON.parse(kept?.payload ?? "null")).toEqual({
			thread_id: "t-1",
			route_id: "route:agy:m",
			erased: true,
		});
		expect(replies(route.db).filter((r) => r.ref_id === WAKE)).toEqual([]);
		expect(replies(origin.db).filter((r) => r.ref_id === WAKE)).toHaveLength(1);
		expect(
			route.db
				.query("SELECT COUNT(*) AS n FROM external_wake_turns WHERE turn_id IS NOT NULL")
				.get(),
		).toEqual({ n: 0 });
	});

	it("a redaction made on the hub settles the starting host's record erased", async () => {
		const { hub, origin, route } = await start();
		await heldOnHub(hub, origin, route);

		erase(hub, "messages", "m-1", { content: REDACTED });
		expect(wakeRow(hub.db)).toBeNull();
		expect(replies(hub.db)).toEqual([]);

		await settledErased(origin);
		await online(hub, route);
		await waitFor({
			description: "the route host to catch up on the erasure",
			observe: () => column(route.db, "messages", "m-1", "content"),
			isReady: (v) => v === REDACTED,
			...WAIT,
		});
		expect(wakeRow(route.db)).toBeNull();
	});

	it("a redaction made on the route host settles the starting host's record erased", async () => {
		const { hub, origin, route } = await start();
		await heldOnRoute(hub, origin, route);

		erase(route, "messages", "m-1", { content: REDACTED });
		expect(wakeRow(route.db)).toBeNull();
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("refused");

		await settledErased(origin);
		expect(
			replies(hub.db).filter((r) => r.ref_id === WAKE && r.target_site_id === hub.siteId),
		).toEqual([]);
	});

	it("an unrelated redaction leaves the wake in place on every host", async () => {
		const { hub, origin, route } = await start();
		await heldOnHub(hub, origin, route);

		erase(origin, "messages", "m-2", { content: REDACTED });
		await waitFor({
			description: "the hub to apply the unrelated redaction",
			observe: () => column(hub.db, "messages", "m-2", "content"),
			isReady: (v) => v === REDACTED,
			...WAIT,
		});
		expect(wakeRow(hub.db)?.claim_state).toBe("pending");
		expect(sendState(origin.db)).toBe("accepted");
		expect(alerts(origin.db)).toBe(0);

		// Reconnecting delivers the held wake (the negative checks above rely on this path).
		await online(hub, route);
		await waitFor({
			description: "the route host to receive the wake",
			observe: () => wakeRow(route.db),
			isReady: (row) => row?.claim_state === "pending",
			...WAIT,
		});

		erase(origin, "threads", "t-2", { summary: null });
		await waitFor({
			description: "the route host to apply the unrelated summary erasure",
			observe: () => column(route.db, "threads", "t-2", "summary"),
			isReady: (v) => v === null,
			...WAIT,
		});
		expect(wakeRow(route.db)?.claim_state).toBe("pending");
		expect(readExternalWakeTurn(route.db, WAKE)).toBeNull();
		expect(sendState(origin.db)).toBe("accepted");
		expect(alerts(origin.db)).toBe(0);
		expect(replies(origin.db)).toEqual([]);
	});

	it("a resend whose link was refused as stale is stored on the route host only as its stub", async () => {
		const { hub, origin, route } = await start();
		const body = { error: "e", retriable: false, code: "external_wake_refused", reason: "stale" };
		rawInsert(route.db, "external_wake_turns", {
			wake_id: WAKE,
			thread_id: "t-1",
			source_site: origin.siteId,
			state: "refused",
			turn_id: null,
			outcome: JSON.stringify({ kind: "error", body }),
			claimed_at: T0,
			settled_at: T0,
		});
		route.wsTransport.handleSpoolTransfer(hub.siteId, {
			entries: [
				{
					id: WAKE,
					target_site_id: route.siteId,
					kind: "notify_wakeup",
					payload: payloadFor([]),
					idempotency_key: `notify:${WAKE}`,
					expires_at: expiresAt(),
					source_site: origin.siteId,
					token: "late-stale",
				},
			],
		} as never);
		const stored = route.db
			.query<{ payload: string }, [string]>("SELECT payload FROM durable_work WHERE id = ?")
			.get(WAKE);
		expect(JSON.parse(stored?.payload ?? "null")).toEqual({
			thread_id: "t-1",
			route_id: "route:agy:m",
			erased: true,
		});
	});
});
