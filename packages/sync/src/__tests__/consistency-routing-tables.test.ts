import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { CONSISTENCY_TABLES, installRowHashInvalidationTriggers } from "@bound/core";
import type { ConsistencyResponsePayload } from "../ws-frames.js";
import type { WsTransport } from "../ws-transport.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

/**
 * #437: model_routing_rules, route_drains, and model_aliases ride the
 * consistency exchange. Drift between peers is repaired by auto-backfill, and a
 * peer running the previous 12-table list neither crashes nor reports drift.
 */

const ROUTING_TABLES = ["model_routing_rules", "route_drains", "model_aliases"] as const;
const LEGACY_TABLES = CONSISTENCY_TABLES.filter(
	(table) => !(ROUTING_TABLES as readonly string[]).includes(table),
);

type Db = WsTestCluster["hub"]["db"];

type TransportInternals = {
	backfillRunning: boolean;
	lastBackfillAt: number;
	computeLocalTableDigests: (
		tables: readonly string[],
		includeV1: boolean,
	) => { digests: Map<string, string>; bucketDigests: Map<string, string[]> };
	handleConsistencyRequest: (peerSiteId: string, payload: Record<string, unknown>) => void;
	handleConsistencyResponse: (payload: ConsistencyResponsePayload) => void;
};

function internals(transport: WsTransport): TransportInternals {
	return transport as unknown as TransportInternals;
}

function until(description: string, isReady: () => boolean): Promise<boolean> {
	return waitFor({ description, observe: isReady, isReady: (ready) => ready, timeoutMs: 5_000 });
}

const BASE = "2026-01-01T00:00:00.000Z";

function insertRule(db: Db, model: string, order: string[], modifiedAt = BASE): void {
	db.run(
		"INSERT INTO model_routing_rules (logical_model, route_order, fallback_policy, deleted, modified_at) VALUES (?, ?, NULL, 0, ?) ON CONFLICT(logical_model) DO UPDATE SET route_order = excluded.route_order, modified_at = excluded.modified_at",
		[model, JSON.stringify(order), modifiedAt],
	);
}

function insertDrain(db: Db, routeId: string, reason: string, modifiedAt = BASE): void {
	db.run(
		"INSERT INTO route_drains (route_id, drained_at, reason, deleted, modified_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(route_id) DO UPDATE SET reason = excluded.reason, modified_at = excluded.modified_at",
		[routeId, BASE, reason, modifiedAt],
	);
}

function insertAlias(db: Db, providerKey: string, logical: string, modifiedAt = BASE): void {
	db.run(
		"INSERT INTO model_aliases (provider_key, logical_model, deleted, modified_at) VALUES (?, ?, 0, ?) ON CONFLICT(provider_key) DO UPDATE SET logical_model = excluded.logical_model, modified_at = excluded.modified_at",
		[providerKey, logical, modifiedAt],
	);
}

function seedConverged(db: Db): void {
	insertRule(db, "claude-opus", ["hub:bedrock:main"]);
	insertDrain(db, "hub:copilot:main", "maintenance");
	insertAlias(db, "bedrock:anthropic.claude-opus", "claude-opus");
}

function value(db: Db, sql: string, param: string): unknown {
	const row = db.query(sql).get(param) as { v: unknown } | null;
	return row?.v ?? null;
}

describe("routing tables in the consistency exchange (#437)", () => {
	let cluster: WsTestCluster;
	let hubDb: Db;
	let spokeDb: Db;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `routing-${randomBytes(4).toString("hex")}`,
			// Keep real digest rebuilds and wire exchanges without disk commits for
			// each cold bucket. These cases do not reopen a DB or test durability.
			inMemoryDb: true,
		});
		hubDb = cluster.hub.db;
		spokeDb = cluster.spokes[0].db;
		await until("backfill idle", () => !internals(cluster.spokes[0].wsTransport).backfillRunning);
		for (const db of [hubDb, spokeDb]) {
			installRowHashInvalidationTriggers(db);
			seedConverged(db);
		}
	});

	afterEach(async () => {
		await cluster.cleanup();
	});

	async function runBackfill(): Promise<{
		result: { backfilled: number; requested: number; pulled: number; tables: number };
		frames: ConsistencyResponsePayload[];
	}> {
		const transport = cluster.spokes[0].wsTransport;
		const spoke = internals(transport);
		const frames: ConsistencyResponsePayload[] = [];
		const original = spoke.handleConsistencyResponse.bind(transport);
		spoke.handleConsistencyResponse = (payload) => {
			frames.push(structuredClone(payload));
			original(payload);
		};
		await until("backfill idle", () => !spoke.backfillRunning);
		spoke.lastBackfillAt = 0;
		try {
			const result = await transport.runBackfill({ trigger: "periodic" });
			return { result, frames };
		} finally {
			spoke.handleConsistencyResponse = original;
		}
	}

	/** Make the hub answer like a node whose CONSISTENCY_TABLES predates #437. */
	function hubSpeaksLegacyTableList(): void {
		const hubTransport = cluster.hub.wsTransport;
		const hub = internals(hubTransport);
		const original = hub.handleConsistencyRequest.bind(hubTransport);
		hub.handleConsistencyRequest = (peerSiteId, payload) => {
			const requested = Array.isArray(payload.tables) ? (payload.tables as string[]) : [];
			const tables = (requested.length > 0 ? requested : LEGACY_TABLES).filter((table) =>
				LEGACY_TABLES.includes(table as (typeof LEGACY_TABLES)[number]),
			);
			original(peerSiteId, { ...payload, tables });
		};
	}

	it("a converged cluster answers each routing table with a verified digest frame", async () => {
		const { result, frames } = await runBackfill();
		for (const table of ROUTING_TABLES) {
			const frame = frames.find((f) => f.table === table);
			expect(frame?.digest_match).toBe(true);
			expect(frame?.pks.length).toBe(0);
			expect(frame?.table_count).toBe(CONSISTENCY_TABLES.length);
		}
		expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0 });
	});

	it("backfill repairs drift on routing rules, route drains, and model aliases", async () => {
		// Spoke-only rows → pushed to the hub.
		insertRule(spokeDb, "spoke-model", ["spoke:ollama:local"]);
		insertDrain(spokeDb, "spoke:ollama:local", "spoke-drain");
		// Hub-only row → pulled to the spoke.
		insertAlias(hubDb, "copilot:gpt-6", "gpt-6");
		// Same PK, hub newer → pulled; same PK, spoke newer → pushed.
		insertRule(hubDb, "claude-opus", ["hub:copilot:main"], "2026-02-01T00:00:00.000Z");
		insertDrain(spokeDb, "hub:copilot:main", "spoke-newer", "2026-02-01T00:00:00.000Z");

		const { result, frames } = await runBackfill();
		const rowFrames = frames.filter((frame) => frame.digest_match !== true);
		expect(rowFrames.map((frame) => frame.table).sort()).toEqual([...ROUTING_TABLES].sort());
		expect(result.tables).toBe(3);
		expect(result.backfilled).toBe(3);
		expect(result.requested).toBe(2);

		await until("hub-newer routing rule pulled", () =>
			String(
				value(
					spokeDb,
					"SELECT route_order AS v FROM model_routing_rules WHERE logical_model = ?",
					"claude-opus",
				),
			).includes("hub:copilot:main"),
		);
		await until(
			"hub-only alias pulled",
			() =>
				value(
					spokeDb,
					"SELECT logical_model AS v FROM model_aliases WHERE provider_key = ?",
					"copilot:gpt-6",
				) === "gpt-6",
		);
		await until(
			"spoke-only rule pushed",
			() =>
				value(
					hubDb,
					"SELECT logical_model AS v FROM model_routing_rules WHERE logical_model = ?",
					"spoke-model",
				) === "spoke-model",
		);
		await until(
			"spoke-newer drain pushed",
			() =>
				value(
					hubDb,
					"SELECT reason AS v FROM route_drains WHERE route_id = ?",
					"hub:copilot:main",
				) === "spoke-newer",
		);
		await until(
			"spoke-only drain pushed",
			() =>
				value(
					hubDb,
					"SELECT reason AS v FROM route_drains WHERE route_id = ?",
					"spoke:ollama:local",
				) === "spoke-drain",
		);
	});

	it("a new spoke against an older hub skips the routing tables instead of flagging drift", async () => {
		hubSpeaksLegacyTableList();
		// Divergence the older hub cannot see: must not be pushed or pulled.
		insertRule(spokeDb, "spoke-model", ["spoke:ollama:local"]);
		insertAlias(hubDb, "copilot:gpt-6", "gpt-6");

		const { result, frames } = await runBackfill();
		expect(frames.length).toBe(LEGACY_TABLES.length);
		expect(
			frames.some((frame) => (ROUTING_TABLES as readonly string[]).includes(frame.table)),
		).toBe(false);
		expect(frames.every((frame) => frame.table_count === LEGACY_TABLES.length)).toBe(true);
		expect(frames.every((frame) => frame.digest_match === true)).toBe(true);
		expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0, tables: 0 });
		const pushed = spokeDb
			.query(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name IN ('model_routing_rules', 'route_drains', 'model_aliases')",
			)
			.get() as { n: number };
		expect(pushed.n).toBe(0);
	});

	it("an older spoke without routing-table digests gets their rows and reports no drift", async () => {
		const transport = cluster.spokes[0].wsTransport;
		const spoke = internals(transport);
		const original = spoke.computeLocalTableDigests.bind(transport);
		spoke.computeLocalTableDigests = (tables, includeV1) => {
			const local = original(tables, includeV1);
			for (const table of ROUTING_TABLES) {
				local.digests.delete(table);
				local.bucketDigests.delete(table);
			}
			return local;
		};

		const { result, frames } = await runBackfill();
		for (const table of ROUTING_TABLES) {
			const frame = frames.find((f) => f.table === table);
			expect(frame?.digest_match).not.toBe(true);
			expect(frame?.pks.length).toBe(1);
		}
		expect(frames.length).toBe(CONSISTENCY_TABLES.length);
		expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0, tables: 0 });
	});

	it("serves the v0.0.333 table prefix for an empty wire request", async () => {
		const transport = cluster.spokes[0].wsTransport;
		const tables = await transport.requestConsistency([]);
		const legacyCount = CONSISTENCY_TABLES.indexOf("api_usage") + 1;
		expect([...tables.keys()]).toEqual(CONSISTENCY_TABLES.slice(0, legacyCount));
	});

	it("merges an appended table in both directions without resurrecting a tombstone", async () => {
		const insertAgent = (db: Db, id: string, deleted: number, modifiedAt: string) =>
			db.run(
				"INSERT INTO agents (id, name, persona, created_at, modified_at, deleted) VALUES (?, ?, 'fixture', ?, ?, ?)",
				[id, id, BASE, modifiedAt, deleted],
			);
		insertAgent(hubDb, "deleted-on-hub", 1, "2026-02-01T00:00:00.000Z");
		insertAgent(spokeDb, "deleted-on-hub", 0, BASE);
		insertAgent(spokeDb, "offline-spoke-write", 0, BASE);

		const { result } = await runBackfill();
		expect(result).toMatchObject({ backfilled: 1, requested: 1 });
		await until(
			"spoke received tombstone",
			() => value(spokeDb, "SELECT deleted AS v FROM agents WHERE id = ?", "deleted-on-hub") === 1,
		);
		await until(
			"hub received spoke write",
			() =>
				value(hubDb, "SELECT deleted AS v FROM agents WHERE id = ?", "offline-spoke-write") === 0,
		);
		expect(value(hubDb, "SELECT deleted AS v FROM agents WHERE id = ?", "deleted-on-hub")).toBe(1);
	});

	it("backfill repairs a spoke stuck on a pending mcp_auth_challenges row the hub resolved", async () => {
		const insertChallenge = (db: Db, status: string, modifiedAt: string) =>
			db.run(
				`INSERT INTO mcp_auth_challenges (id, server_name, owning_site_id, server_url, scope_demand, granted_scopes, resource_metadata_hint, client_id, status, failure_reason, deleted, modified_at)
				 VALUES ('challenge-1', 'mcp-voting', 'hub-site', 'https://example.test/mcp', '[]', '[]', NULL, NULL, ?, NULL, 0, ?)`,
				[status, modifiedAt],
			);
		insertChallenge(spokeDb, "pending", BASE);
		insertChallenge(hubDb, "resolved", "2026-02-01T00:00:00.000Z");

		const { result, frames } = await runBackfill();
		const rowFrames = frames.filter((frame) => frame.digest_match !== true);
		expect(rowFrames.map((frame) => frame.table)).toEqual(["mcp_auth_challenges"]);
		expect(result).toMatchObject({ backfilled: 0, requested: 1 });

		await until(
			"hub-resolved challenge pulled",
			() =>
				value(
					spokeDb,
					"SELECT status AS v FROM mcp_auth_challenges WHERE id = ?",
					"challenge-1",
				) === "resolved",
		);
	});
});
