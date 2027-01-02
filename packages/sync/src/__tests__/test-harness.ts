import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDurableWorkSchema, setChangelogEventBus, setDurableWorkEventBus } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair, type HostKeypair } from "../crypto.js";
import { KeyManager } from "../key-manager.js";
import { WsSyncClient } from "../ws-client.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport, type WsTransportConfig } from "../ws-transport.js";
import { addRecoveryFixtureSchema } from "./recovery-fixture.js";
import { waitFor } from "./wait-helpers.js";

/** A host keypair held in memory only: its key files are removed before this returns. */
export async function createTestKeypair(): Promise<HostKeypair> {
	const dir = mkdtempSync(join(tmpdir(), "bound-test-keypair-"));
	try {
		return await ensureKeypair(dir);
	} finally {
		await cleanupTmpDir(dir);
	}
}

interface TestInstance {
	db: Database;
	siteId: string;
	cleanup: () => Promise<void>;
}

export function createSyncTestSchema(
	db: Database,
	createBeforeMessages?: (db: Database) => void,
): void {
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA foreign_keys = ON");
	addRecoveryFixtureSchema(db);

	db.run(`
		CREATE TABLE change_log (
			hlc TEXT PRIMARY KEY,
			table_name TEXT NOT NULL,
			row_id TEXT NOT NULL,
			site_id TEXT NOT NULL,
			timestamp TEXT NOT NULL,
			row_data TEXT NOT NULL
		)
	`);

	db.run(`
		CREATE TABLE sync_state (
			peer_site_id TEXT PRIMARY KEY,
			last_received TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
			last_sent TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
			last_confirmed TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
			sync_errors INTEGER DEFAULT 0,
			last_sync_at TEXT
		)
	`);

	db.run(`
		CREATE TABLE semantic_memory (
			id TEXT PRIMARY KEY,
			key TEXT NOT NULL,
			value TEXT NOT NULL,
			source TEXT,
			created_at TEXT NOT NULL,
			modified_at TEXT NOT NULL,
			last_accessed_at TEXT,
			tier TEXT DEFAULT 'default',
			deleted INTEGER DEFAULT 0
		)
	`);

	db.run(`
		CREATE TABLE tasks (
			id TEXT PRIMARY KEY,
			type TEXT NOT NULL,
			status TEXT NOT NULL,
			trigger_spec TEXT NOT NULL,
			payload TEXT,
			created_at TEXT NOT NULL,
			created_by TEXT,
			thread_id TEXT,
			claimed_by TEXT,
			claimed_at TEXT,
			lease_id TEXT,
			next_run_at TEXT,
			last_run_at TEXT,
			run_count INTEGER DEFAULT 0,
			max_runs INTEGER,
			requires TEXT,
			model_hint TEXT,
			no_history INTEGER DEFAULT 0,
			inject_mode TEXT DEFAULT 'results',
			depends_on TEXT,
			require_success INTEGER DEFAULT 0,
			alert_threshold INTEGER DEFAULT 3,
			consecutive_failures INTEGER DEFAULT 0,
			event_depth INTEGER DEFAULT 0,
			no_quiescence INTEGER DEFAULT 0,
			heartbeat_at TEXT,
			result TEXT,
			error TEXT,
			modified_at TEXT NOT NULL,
			deleted INTEGER DEFAULT 0,
			settings_modified_at TEXT,
			run_epoch INTEGER,
			run_gen INTEGER,
			run_gen_key TEXT,
			run_modified_at TEXT,
			external_wake TEXT
		) STRICT
	`);

	createBeforeMessages?.(db);

	db.run(`
		CREATE TABLE messages (
			id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			role TEXT NOT NULL,
			content TEXT NOT NULL,
			model_id TEXT,
			tool_name TEXT,
			exit_code INTEGER,
			metadata TEXT,
			created_at TEXT NOT NULL,
			modified_at TEXT,
			host_origin TEXT NOT NULL,
			deleted INTEGER DEFAULT 0
		) STRICT
	`);
}

// Schema for all synced tables
const FULL_SCHEMA = `
	CREATE TABLE users (
		id TEXT PRIMARY KEY,
		display_name TEXT NOT NULL,
		platform_ids TEXT,
		first_seen_at TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE threads (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL,
		interface TEXT NOT NULL,
		host_origin TEXT NOT NULL,
		color INTEGER NOT NULL,
		title TEXT NOT NULL,
		summary TEXT,
		summary_through TEXT,
		summary_model_id TEXT,
		extracted_through TEXT,
		summary_coverage TEXT,
		created_at TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		last_message_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE messages (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL,
		role TEXT NOT NULL,
		content TEXT NOT NULL,
		model_id TEXT,
		tool_name TEXT,
		exit_code INTEGER,
		metadata TEXT,
		created_at TEXT NOT NULL,
		modified_at TEXT,
		host_origin TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE message_edits (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		message_id TEXT NOT NULL UNIQUE,
		thread_id TEXT NOT NULL,
		created_at TEXT NOT NULL
	);

	CREATE TABLE semantic_memory (
		id TEXT PRIMARY KEY,
		key TEXT NOT NULL,
		value TEXT NOT NULL,
		source TEXT NOT NULL,
		created_at TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		last_accessed_at TEXT NOT NULL,
		tier TEXT DEFAULT 'default',
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE tasks (
		id TEXT PRIMARY KEY,
		type TEXT NOT NULL,
		status TEXT NOT NULL,
		trigger_spec TEXT,
		payload TEXT,
		thread_id TEXT,
		claimed_by TEXT,
		claimed_at TEXT,
		lease_id TEXT,
		next_run_at TEXT,
		last_run_at TEXT,
		run_count INTEGER NOT NULL DEFAULT 0,
		max_runs INTEGER,
		requires TEXT,
		model_hint TEXT,
		no_history INTEGER NOT NULL DEFAULT 0,
		inject_mode TEXT NOT NULL,
		depends_on TEXT,
		require_success INTEGER NOT NULL DEFAULT 0,
		alert_threshold INTEGER NOT NULL DEFAULT 0,
		consecutive_failures INTEGER NOT NULL DEFAULT 0,
		event_depth INTEGER NOT NULL DEFAULT 0,
		no_quiescence INTEGER NOT NULL DEFAULT 0,
		heartbeat_at TEXT,
		result TEXT,
		error TEXT,
		created_at TEXT NOT NULL,
		created_by TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0,
		settings_modified_at TEXT,
		run_epoch INTEGER,
		run_gen INTEGER,
		run_gen_key TEXT,
		run_modified_at TEXT,
		external_wake TEXT
	);

	CREATE TABLE files (
		id TEXT PRIMARY KEY,
		path TEXT NOT NULL,
		content TEXT NOT NULL,
		is_binary INTEGER NOT NULL DEFAULT 0,
		size_bytes INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL,
		host_origin TEXT NOT NULL
	);

	CREATE TABLE hosts (
		site_id TEXT PRIMARY KEY,
		host_name TEXT NOT NULL,
		version TEXT NOT NULL,
		sync_url TEXT,
		mcp_servers TEXT,
		mcp_tools TEXT,
		models TEXT,
		online_at TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		platforms TEXT,
		work_spool_capable INTEGER NOT NULL DEFAULT 0,
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE skills (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		description TEXT NOT NULL,
		skill_root TEXT NOT NULL,
		content_hash TEXT,
		allowed_tools TEXT,
		compatibility TEXT,
		metadata_json TEXT,
		activated_at TEXT,
		created_by_thread TEXT,
		activation_count INTEGER DEFAULT 0,
		last_activated_at TEXT,
		modified_at TEXT NOT NULL,
		deleted INTEGER DEFAULT 0
	);

	CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_name ON skills(name) WHERE deleted = 0;

	CREATE TABLE memory_edges (
		id          TEXT PRIMARY KEY,
		source_key  TEXT NOT NULL,
		target_key  TEXT NOT NULL,
		relation    TEXT NOT NULL,
		weight      REAL DEFAULT 1.0,
		context     TEXT,
		created_at  TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted     INTEGER DEFAULT 0
	);

	CREATE UNIQUE INDEX idx_edges_triple
		ON memory_edges(source_key, target_key, relation) WHERE deleted = 0;
	CREATE INDEX idx_edges_source ON memory_edges(source_key) WHERE deleted = 0;
	CREATE INDEX idx_edges_target ON memory_edges(target_key) WHERE deleted = 0;

	CREATE TRIGGER IF NOT EXISTS memory_edges_canonical_relation_insert
	BEFORE INSERT ON memory_edges
	FOR EACH ROW WHEN NEW.relation NOT IN ('related_to','informs','supports','extends','complements','contrasts-with','competes-with','cites','summarizes','synthesizes')
	BEGIN SELECT RAISE(ABORT, 'Invalid relation. Must be one of: related_to, informs, supports, extends, complements, contrasts-with, competes-with, cites, summarizes, synthesizes. Use context column for bespoke phrasing.'); END;

	CREATE TRIGGER IF NOT EXISTS memory_edges_canonical_relation_update
	BEFORE UPDATE OF relation ON memory_edges
	FOR EACH ROW WHEN NEW.relation NOT IN ('related_to','informs','supports','extends','complements','contrasts-with','competes-with','cites','summarizes','synthesizes')
	BEGIN SELECT RAISE(ABORT, 'Invalid relation. Must be one of: related_to, informs, supports, extends, complements, contrasts-with, competes-with, cites, summarizes, synthesizes. Use context column for bespoke phrasing.'); END;


	CREATE TABLE cluster_config (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE advisories (
		id TEXT PRIMARY KEY,
		type TEXT NOT NULL,
		status TEXT NOT NULL,
		title TEXT NOT NULL,
		detail TEXT NOT NULL,
		action TEXT NOT NULL,
		impact TEXT NOT NULL,
		evidence TEXT NOT NULL,
		proposed_at TEXT NOT NULL,
		defer_until TEXT,
		resolved_at TEXT,
		created_by TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE turns (
		id TEXT PRIMARY KEY,
		thread_id TEXT,
		task_id TEXT,
		dag_root_id TEXT,
		model_id TEXT NOT NULL,
		tokens_in INTEGER NOT NULL,
		tokens_out INTEGER NOT NULL,
		tokens_cache_write INTEGER,
		tokens_cache_read INTEGER,
		cost_usd REAL,
		relay_target TEXT,
		relay_latency_ms INTEGER,
		context_debug TEXT,
		status TEXT,
		host_origin TEXT,
		modified_at TEXT,
		created_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	) STRICT;

	CREATE TABLE api_usage (
		id TEXT PRIMARY KEY,
		endpoint TEXT NOT NULL,
		source TEXT NOT NULL,
		model_id TEXT NOT NULL,
		route_id TEXT,
		host_origin TEXT,
		relay_target TEXT,
		relay_latency_ms INTEGER,
		tokens_in INTEGER NOT NULL,
		tokens_out INTEGER NOT NULL,
		tokens_cache_read INTEGER,
		tokens_cache_write INTEGER,
		cost_usd REAL,
		cost_breakdown TEXT,
		status TEXT NOT NULL,
		created_at TEXT NOT NULL,
		modified_at TEXT NOT NULL,
		deleted INTEGER NOT NULL DEFAULT 0
	) STRICT;

	CREATE TABLE daily_summary (
		date TEXT PRIMARY KEY,
		total_tokens_in INTEGER DEFAULT 0,
		total_tokens_out INTEGER DEFAULT 0,
		total_cost_usd REAL DEFAULT 0,
		turn_count INTEGER DEFAULT 0
	) STRICT;

	CREATE INDEX IF NOT EXISTS idx_turns_thread
	ON turns(thread_id, created_at DESC);

	CREATE TABLE change_log (
		hlc TEXT PRIMARY KEY,
		table_name TEXT NOT NULL,
		row_id TEXT NOT NULL,
		site_id TEXT NOT NULL,
		timestamp TEXT NOT NULL,
		row_data TEXT NOT NULL
	);

	CREATE TABLE sync_state (
		peer_site_id TEXT PRIMARY KEY,
		last_received TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
		last_sent TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
		last_confirmed TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
		last_sync_at TEXT,
		sync_errors INTEGER NOT NULL DEFAULT 0
	);

	CREATE TABLE relay_outbox (
		id TEXT PRIMARY KEY,
		source_site_id TEXT,
		target_site_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		ref_id TEXT,
		idempotency_key TEXT,
		stream_id TEXT,
		payload TEXT NOT NULL,
		created_at TEXT NOT NULL,
		expires_at TEXT NOT NULL,
		delivered INTEGER DEFAULT 0,
		trace_context TEXT
	);

	CREATE TABLE relay_inbox (
		id TEXT PRIMARY KEY,
		source_site_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		ref_id TEXT,
		idempotency_key TEXT,
		stream_id TEXT,
		payload TEXT NOT NULL,
		expires_at TEXT NOT NULL,
		received_at TEXT NOT NULL,
		processed INTEGER DEFAULT 0,
		trace_context TEXT
	);

	CREATE TABLE relay_cycles (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		direction TEXT NOT NULL,
		peer_site_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		delivery_method TEXT NOT NULL,
		latency_ms INTEGER,
		expired INTEGER NOT NULL DEFAULT 0,
		success INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL,
		stream_id TEXT
	);

	CREATE TABLE model_routing_rules (
		logical_model   TEXT PRIMARY KEY,
		route_order     TEXT,
		fallback_policy TEXT,
		deleted         INTEGER NOT NULL DEFAULT 0,
		modified_at     TEXT NOT NULL
	) STRICT;

	CREATE TABLE route_drains (
		route_id    TEXT PRIMARY KEY,
		drained_at  TEXT NOT NULL,
		reason      TEXT,
		deleted     INTEGER NOT NULL DEFAULT 0,
		modified_at TEXT NOT NULL
	) STRICT;

	CREATE TABLE model_aliases (
		provider_key  TEXT PRIMARY KEY,
		logical_model TEXT,
		deleted       INTEGER NOT NULL DEFAULT 0,
		modified_at   TEXT NOT NULL
	) STRICT;

	CREATE TABLE credentials (
		id                 TEXT PRIMARY KEY,
		kind               TEXT NOT NULL,
		scope_type         TEXT NOT NULL,
		scope_id           TEXT NOT NULL,
		ciphertext         TEXT NOT NULL,
		nonce              TEXT NOT NULL,
		key_id             TEXT NOT NULL,
		generation         INTEGER NOT NULL DEFAULT 1,
		updated_by         TEXT NOT NULL,
		refresh_owner      TEXT,
		expires_at         TEXT,
		status             TEXT NOT NULL DEFAULT 'active',
		last_refreshed_at  TEXT,
		last_error         TEXT,
		created_at         TEXT NOT NULL,
		modified_at        TEXT NOT NULL,
		deleted            INTEGER NOT NULL DEFAULT 0
	) STRICT;

	CREATE TABLE mcp_auth_challenges (
		id                     TEXT PRIMARY KEY,
		server_name            TEXT NOT NULL,
		owning_site_id         TEXT NOT NULL,
		server_url             TEXT NOT NULL,
		scope_demand           TEXT NOT NULL,
		granted_scopes         TEXT NOT NULL,
		resource_metadata_hint TEXT,
		client_id              TEXT,
		status                 TEXT NOT NULL,
		failure_reason         TEXT,
		deleted                INTEGER NOT NULL DEFAULT 0,
		modified_at            TEXT NOT NULL
	) STRICT;

	CREATE TABLE agents (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, persona TEXT NOT NULL, tools TEXT,
		model_hint TEXT, retired_at TEXT, created_by_thread TEXT, created_at TEXT NOT NULL,
		modified_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
	) STRICT;
	CREATE TABLE connector_handles (id TEXT PRIMARY KEY, modified_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0) STRICT;
	CREATE TABLE webhooks (id TEXT PRIMARY KEY, modified_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0) STRICT;
	CREATE TABLE rss_feeds (id TEXT PRIMARY KEY, modified_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0) STRICT;
	CREATE TABLE checks (id TEXT PRIMARY KEY, modified_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0) STRICT;
	CREATE TABLE client_sessions (id TEXT PRIMARY KEY, modified_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0) STRICT;
`;

export interface WsTestCluster {
	hub: TestInstance & {
		server: ReturnType<typeof Bun.serve>;
		wsTransport: WsTransport;
		connectionManager: WsConnectionManager;
		eventBus: TypedEventEmitter;
	};
	spokes: Array<
		TestInstance & {
			wsTransport: WsTransport;
			wsClient: WsSyncClient;
			eventBus: TypedEventEmitter;
		}
	>;
	cleanup: () => Promise<void>;
}

/**
 * Create a multi-node WS test cluster with a hub and N spokes.
 *
 * All nodes share a single TypedEventEmitter so that module-level writes
 * (changelog:written, durable_work:written) reach every WsTransport. Each
 * WsTransport queries its own DB on drain, so non-owning transports find no
 * entries and are effectively no-ops.
 *
 * The cluster is seeded to mirror the two membership facts the durable relay
 * path depends on in production (see the seeding block below): a
 * `work_spool_capable = 1` hosts row per member on every node, and a spoke
 * `sync_state` row naming the hub. Without them `shouldRouteRelayDurable`
 * treats peers as unreachable and `routeRelayRequest` returns `path: "error"`.
 *
 * NOTE: Because setChangelogEventBus / setDurableWorkEventBus are module-level
 * singletons, this function overwrites them. Tests using this cluster must not
 * rely on separate per-instance event buses for changelog or durable-work writes.
 */
export async function createWsTestCluster(config: {
	spokeCount: number;
	basePort: number;
	testRunId: string;
	/** Optional per-node transport overrides (index 0 = hub, 1..N = spokes). */
	transportOverrides?: Array<Partial<WsTransportConfig> | undefined>;
	/** Keep each DB in memory when the test never reopens it or tests disk behavior. */
	inMemoryDb?: boolean;
	/** Use a fixture-specific schema instead of the sync harness schema. */
	initializeDb?: (db: Database) => void;
}): Promise<WsTestCluster> {
	const { spokeCount, basePort, testRunId } = config;
	const totalNodes = 1 + spokeCount; // hub + spokes

	// One shared event bus for all nodes (see NOTE above)
	const sharedBus = new TypedEventEmitter();

	// Wire the module-level changelog bus so insertRow() pushes to sharedBus.
	// Wire the durable-work spool push path so a peer-targeted durable_work row
	// fires `durable_work:written`, which the WsTransport listener turns into a
	// SPOOL_TRANSFER toward the target. Post-N+1 the active relay path rides the
	// durable spool (not relay_outbox), so without this a peer-targeted request
	// row strands `pending` and never reaches the target's relay lane.
	setDurableWorkEventBus(sharedBus);
	// Wire the durable-work push path too: insertDurableWork emits
	// `durable_work:written`, which the WsTransport listener turns into a
	// SPOOL_TRANSFER toward the target peer. Without this, peer-targeted durable
	// rows strand `pending` on the writer and never reach the target's relay lane
	// (post-N+1 there is no legacy relay_outbox carrier for active relay traffic).

	// Generate keypairs for all nodes: index 0 = hub, 1..N = spokes
	const keypairs = await Promise.all(
		Array.from({ length: totalNodes }, (_, i) =>
			ensureKeypair(join(tmpdir(), `bound-ws-cluster-${testRunId}-${i}`)),
		),
	);

	// Build shared keyring
	const keyring = {
		hosts: Object.fromEntries(
			await Promise.all(
				keypairs.map(async (kp, i) => [
					kp.siteId,
					{
						public_keys: { "ml-dsa-87": encodeKeyringPublicKey(kp) },
						url: `http://localhost:${basePort + i}`,
					},
				]),
			),
		),
	};

	const dbFile = (node: string) => join(tmpdir(), `bound-ws-cluster-${testRunId}-${node}.db`);
	const createDb = (node: string): Database => {
		const db = new Database(config.inMemoryDb ? ":memory:" : dbFile(node));
		if (!config.inMemoryDb) db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA foreign_keys = ON");
		if (config.initializeDb) config.initializeDb(db);
		else {
			db.exec(FULL_SCHEMA);
			applyDurableWorkSchema(db);
		}
		addRecoveryFixtureSchema(db);
		return db;
	};

	// ── Hub ──────────────────────────────────────────────────────────────────

	const hubKeypair = keypairs[0];
	const hubSiteId = hubKeypair.siteId;

	const hubDb = createDb("hub");

	const hubKeyManager = new KeyManager(
		{ publicKey: hubKeypair.publicKey, privateKey: hubKeypair.privateKey },
		hubSiteId,
	);
	await hubKeyManager.init(keyring);

	const hubTransport = new WsTransport({
		db: hubDb,
		siteId: hubSiteId,
		eventBus: sharedBus,
		isHub: true,
		...config.transportOverrides?.[0],
	});
	hubTransport.start();

	const connectionManager = new WsConnectionManager();

	const wsHandlers = createWsHandlers({
		connectionManager,
		keyManager: hubKeyManager,
		wsTransport: hubTransport,
	});

	// Bind to an OS-assigned ephemeral port (port: 0) rather than the caller's
	// basePort. A caller-chosen port races other clusters created in the same
	// run and — especially on Windows, where a just-closed listener lingers in
	// TIME_WAIT — intermittently throws EADDRINUSE in beforeEach. The hostname
	// matters: macOS can give a wildcard bind a port another process already holds
	// on a loopback address, and the spokes would then reach that process (#999).
	// Spokes dial 127.0.0.1:hubServer.port below; the keyring `url` field is never
	// actually dialed in this WS topology (spokes connect via the explicit hubUrl).
	const hubServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (req, server) => {
			const url = new URL(req.url);
			if (url.pathname === "/sync/ws") {
				return (await wsHandlers.handleUpgrade(req, server)) ?? new Response("upgraded");
			}
			return new Response("not found", { status: 404 });
		},
		websocket: wsHandlers.websocket,
	});

	// The actual bound port (OS-assigned because we passed port: 0). Spokes must
	// dial THIS, not the caller's basePort hint.
	const actualHubPort = hubServer.port;

	// ── Spokes ───────────────────────────────────────────────────────────────

	const spokeNodes: WsTestCluster["spokes"] = [];

	for (let i = 0; i < spokeCount; i++) {
		const spokeKeypair = keypairs[1 + i];
		const spokeSiteId = spokeKeypair.siteId;
		const spokeDb = createDb(`spoke-${i}`);

		const spokeKeyManager = new KeyManager(
			{ publicKey: spokeKeypair.publicKey, privateKey: spokeKeypair.privateKey },
			spokeSiteId,
		);
		await spokeKeyManager.init(keyring);

		const spokeTransport = new WsTransport({
			db: spokeDb,
			siteId: spokeSiteId,
			eventBus: sharedBus,
			isHub: false,
			...config.transportOverrides?.[1 + i],
		});
		spokeTransport.start();

		const wsClient = new WsSyncClient({
			hubUrl: `http://127.0.0.1:${actualHubPort}`,
			privateKey: spokeKeypair.privateKey,
			siteId: spokeSiteId,
			keyManager: spokeKeyManager,
			hubSiteId,
			wsTransport: spokeTransport,
		});

		await wsClient.connect();

		spokeNodes.push({
			db: spokeDb,
			siteId: spokeSiteId,
			wsTransport: spokeTransport,
			wsClient,
			eventBus: sharedBus,
			cleanup: async () => {
				spokeDb.close();
			},
		});
	}

	// Wait until every spoke↔hub link is registered on both transports.
	// `connect()` resolves once the socket opens; the handshake that calls
	// `WsTransport.addPeer` lands later, and a fixed sleep lost that race on
	// slow runners (#678: "Not connected to hub" from the first backfill).
	await waitFor({
		description: "every spoke and the hub to register each other as peers",
		observe: () =>
			spokeNodes
				.map((spoke, index) => ({
					spoke: index,
					siteId: spoke.siteId,
					spokeHasHub: spoke.wsTransport.hasPeer(hubSiteId),
					hubHasSpoke: hubTransport.hasPeer(spoke.siteId),
				}))
				.filter((link) => !link.spokeHasHub || !link.hubHasSpoke),
		isReady: (unconnected) => unconnected.length === 0,
		timeoutMs: 10_000,
		intervalMs: 5,
	});

	// ── Cluster membership seeding ────────────────────────────────────────────
	//
	// Production seeds two things the durable relay path depends on, which this
	// harness must mirror or the active relay lane cannot route:
	//
	//   1. A `hosts` row per cluster member with `work_spool_capable = 1`. In
	//      production every node registers itself capable at startup
	//      (`bootstrap.ts` host registration) and the row syncs to peers.
	//      `shouldRouteRelayDurable` / `sendDurableWorkToPeer` /
	//      `drainDurableWorkSpool` all gate on this bit
	//      (`findHostWorkSpoolCapabilityById`): a peer that does not advertise it
	//      is treated as unreachable for relay, and post-N+1 there is no legacy
	//      `relay_outbox` fallback — `routeRelayRequest` returns `path: "error"`
	//      and the request never leaves the requester.
	//
	//   2. A `sync_state` row on each spoke naming the hub as its peer. In
	//      production the WS handshake seeds this (`seedNewPeer` /
	//      `initPeerCursor`). `resolveHubSiteId` reads it (`getPeerSiteId`) to find
	//      the hub hop, which `shouldRouteRelayDurable` requires on a spoke routing
	//      to a non-hub target (the spoke→hub→peer buffer hop).
	//
	// Seed the whole membership mesh into every node's DB so any node can route to
	// any other. These are local-only test fixtures (no cross-host correctness
	// invariant), so raw writes are appropriate — the same category as the raw
	// schema `db.exec` above.
	const seedNow = new Date().toISOString();
	const allMembers: Array<{ db: Database; siteId: string }> = [
		{ db: hubDb, siteId: hubSiteId },
		...spokeNodes.map((s) => ({ db: s.db, siteId: s.siteId })),
	];
	for (const owner of allMembers) {
		for (const member of allMembers) {
			owner.db.run(
				`INSERT OR IGNORE INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable, deleted)
				 VALUES (?, ?, ?, ?, ?, 1, 0)`,
				[member.siteId, `node-${member.siteId.slice(0, 8)}`, "1.0", seedNow, seedNow],
			);
		}
	}
	// Each spoke peers with exactly the hub (production: one sync_state row names
	// the hub). resolveHubSiteId gates on topologyRole === "spoke" then reads this.
	for (const spoke of spokeNodes) {
		spoke.db.run("INSERT OR IGNORE INTO sync_state (peer_site_id) VALUES (?)", [hubSiteId]);
	}

	// ── Cleanup ───────────────────────────────────────────────────────────────

	const cleanup = async (): Promise<void> => {
		// Stop spoke clients first
		for (const spoke of spokeNodes) {
			spoke.wsClient.close();
		}

		// Allow connections to close
		await new Promise((r) => setTimeout(r, 50));

		// Stop transports
		for (const spoke of spokeNodes) {
			spoke.wsTransport.stop();
			spoke.db.close();
		}

		hubTransport.stop();
		hubServer.stop(true);
		hubDb.close();

		// Reset module-level buses so they don't bleed into other tests
		setChangelogEventBus(null);

		// Clean up keypair files
		for (let i = 0; i < totalNodes; i++) {
			const dir = join(tmpdir(), `bound-ws-cluster-${testRunId}-${i}`);
			if (existsSync(dir)) {
				await cleanupTmpDir(dir);
			}
		}

		if (!config.inMemoryDb) {
			await cleanupTmpDir(dbFile("hub"));
			for (let i = 0; i < spokeCount; i++) await cleanupTmpDir(dbFile(`spoke-${i}`));
		}
	};

	return {
		hub: {
			db: hubDb,
			siteId: hubSiteId,
			server: hubServer,
			wsTransport: hubTransport,
			connectionManager,
			eventBus: sharedBus,
			cleanup: async () => {
				hubTransport.stop();
				hubServer.stop(true);
				hubDb.close();
			},
		},
		spokes: spokeNodes,
		cleanup,
	};
}
