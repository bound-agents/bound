import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { applySchema, setChangelogEventBus } from "@bound/core";
import { type Logger, type PlatformConnectorConfig, TypedEventEmitter } from "@bound/shared";
import { PlatformLeaderElection } from "../leader-election.js";

// These tests use millisecond thresholds; drop the host-heartbeat floor (#659)
// so the configured threshold applies verbatim.
const noHeartbeatFloor = { hostHeartbeatIntervalMs: 0 };

// Mock connector for testing
class MockConnector {
	readonly platform = "discord";
	readonly delivery = "broadcast" as const;
	connectCallCount = 0;
	disconnectCallCount = 0;
	disconnectError: Error | null = null;

	async connect(_hostBaseUrl?: string): Promise<void> {
		this.connectCallCount++;
	}

	async disconnect(): Promise<void> {
		this.disconnectCallCount++;
		if (this.disconnectError) {
			throw this.disconnectError;
		}
	}

	async deliver(): Promise<void> {
		// no-op for testing
	}
}

let db: Database;
let mockConnector: MockConnector;

const createCapturingLogger = () => {
	const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: (message, context) => warnings.push({ message, context }),
		error: () => {},
		isLevelEnabled: () => true,
	};
	return { logger, warnings };
};

beforeEach(() => {
	// In-memory: these tests pass `db` directly and never reopen it from a path.
	// A file-backed DB per test cost seconds per test on Windows (NTFS + Defender + WAL).
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);

	mockConnector = new MockConnector();

	// Initialize cluster_hub for getHubSiteId() calls
	db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES (?, ?, ?)", [
		"cluster_hub",
		"hub-site-id",
		new Date().toISOString(),
	]);
});

/** Runs due election timers on fake time, then lets their async callbacks settle. */
async function advance(ms: number) {
	jest.advanceTimersByTime(ms);
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
	jest.useRealTimers();
	try {
		db.close();
	} catch {
		// Already closed
	}
});

describe("PlatformLeaderElection", () => {
	describe("AC5.1: Claims leadership when no leader exists", () => {
		it("should claim leadership and call connect() when cluster_config has no leader entry", async () => {
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			const siteId = "site-1";
			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				siteId,
				"https://localhost:3000",
				undefined,
				noHeartbeatFloor,
			);

			await election.start();

			expect(election.isLeader()).toBe(true);
			expect(mockConnector.connectCallCount).toBe(1);

			// Verify cluster_config was written
			const leaderRow = db
				.query<{ value: string }, [string]>(
					"SELECT value FROM cluster_config WHERE key = ? LIMIT 1",
				)
				.get("platform_leader:discord");
			expect(leaderRow?.value).toBe(siteId);

			election.stop();
		});

		it("emits changelog:written for the claim so peers receive it without waiting for backfill (#659)", async () => {
			const bus = new TypedEventEmitter();
			const events: Array<{ hlc: string; tableName: string; siteId: string }> = [];
			bus.on("changelog:written", (event) => events.push(event));
			setChangelogEventBus(bus);
			try {
				const election = new PlatformLeaderElection(
					mockConnector,
					{ platform: "discord", failover_threshold_ms: 50, allowed_users: [] },
					db,
					"site-1",
					undefined,
					undefined,
					noHeartbeatFloor,
				);
				await election.start();
				election.stop();

				const claim = events.find((event) => event.tableName === "cluster_config");
				expect(claim?.siteId).toBe("site-1");
				const entry = db
					.query<{ row_id: string }, [string]>("SELECT row_id FROM change_log WHERE hlc = ?")
					.get(claim?.hlc ?? "");
				expect(entry?.row_id).toBe("platform_leader:discord");
			} finally {
				setChangelogEventBus(null);
			}
		});
	});

	describe("AC5.2: Enters standby when another host is already leader", () => {
		it("should not call connect() when another host is leader", async () => {
			const otherSiteId = "other-site";
			const now = new Date().toISOString();

			// Pre-insert leader entry for other host
			db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES (?, ?, ?)", [
				"platform_leader:discord",
				otherSiteId,
				now,
			]);

			// Insert hosts row for other site (needed for staleness check)
			db.run(
				"INSERT INTO hosts (site_id, host_name, sync_url, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[otherSiteId, "other-host", "https://other:3000", now, 0],
			);

			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			const siteId = "site-1";
			db.run(
				"INSERT INTO hosts (site_id, host_name, sync_url, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[siteId, "host-1", "https://localhost:3000", now, 0],
			);

			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				siteId,
				undefined,
				undefined,
				noHeartbeatFloor,
			);

			await election.start();

			expect(election.isLeader()).toBe(false);
			expect(mockConnector.connectCallCount).toBe(0);

			election.stop();
		});
	});

	describe("AC5.3: Standby promotes when leader's modified_at is stale", () => {
		it("should promote to leader when leader is stale", async () => {
			jest.useFakeTimers();
			const otherSiteId = "stale-leader";
			const selfSiteId = "site-1";
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			// Pre-insert stale leader
			const now = new Date().toISOString();
			db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES (?, ?, ?)", [
				"platform_leader:discord",
				otherSiteId,
				now,
			]);

			// Insert stale host row (10 minutes old)
			const staleTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, sync_url, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[otherSiteId, "stale-host", "https://stale:3000", staleTime, 0],
			);

			// Insert self host row
			db.run(
				"INSERT INTO hosts (site_id, host_name, sync_url, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[selfSiteId, "my-host", "https://localhost:3000", now, 0],
			);

			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				selfSiteId,
				undefined,
				undefined,
				noHeartbeatFloor,
			);

			await election.start();

			// Should initially be standby
			expect(election.isLeader()).toBe(false);
			expect(mockConnector.connectCallCount).toBe(0);

			// Wait for failover check to run (failover_threshold_ms + buffer)
			await advance(200);

			// Should have promoted to leader
			expect(election.isLeader()).toBe(true);
			expect(mockConnector.connectCallCount).toBe(1);

			election.stop();
		});
	});

	describe("Leader demotion when the seat is taken", () => {
		it("should demote, disconnect, and later re-promote through standby", async () => {
			jest.useFakeTimers();
			const selfSiteId = "site-1";
			const usurperSiteId = "usurper-site";
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			const now = new Date().toISOString();
			// Usurper's heartbeat is pinned slightly in the future so it stays
			// "fresh" through the demotion window — with a 50ms threshold, a
			// once-stamped row would go stale mid-test and the demoted host
			// would legitimately re-promote before we can assert standby.
			const usurperFresh = new Date(Date.now() + 60_000).toISOString();
			db.run(
				"INSERT INTO hosts (site_id, host_name, sync_url, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[selfSiteId, "my-host", "https://localhost:3000", now, 0],
			);
			db.run(
				"INSERT INTO hosts (site_id, host_name, sync_url, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[usurperSiteId, "usurper-host", "https://usurper:3000", usurperFresh, 0],
			);

			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				selfSiteId,
				undefined,
				undefined,
				noHeartbeatFloor,
			);
			await election.start();
			expect(election.isLeader()).toBe(true);
			expect(mockConnector.connectCallCount).toBe(1);

			// Simulate the LWW takeover a returning sleeper observes: while this
			// host was dark, another site claimed the seat and sync delivered it.
			db.run("UPDATE cluster_config SET value = ?, modified_at = ? WHERE key = ?", [
				usurperSiteId,
				new Date().toISOString(),
				"platform_leader:discord",
			]);

			// Ownership watch (threshold/3 ≈ 16ms) should notice and step down.
			await advance(100);
			expect(election.isLeader()).toBe(false);
			expect(mockConnector.disconnectCallCount).toBe(1);
			// Usurper's host record is fresh — must stay in standby, not reclaim.
			expect(mockConnector.connectCallCount).toBe(1);

			// Now the usurper goes stale — the demoted host re-promotes through
			// the normal standby staleness path, closing the failover cycle.
			const staleTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
			db.run("UPDATE hosts SET modified_at = ? WHERE site_id = ?", [staleTime, usurperSiteId]);

			await advance(200);
			expect(election.isLeader()).toBe(true);
			expect(mockConnector.connectCallCount).toBe(2);

			election.stop();
		});
	});

	// AC5.4 (hosts.modified_at heartbeat) is now handled by startHostHeartbeat() in @bound/core.
	// See packages/core/src/__tests__/host-heartbeat.test.ts for coverage.

	describe("stop() cleanup", () => {
		it("should clear timers and call disconnect() on stop", async () => {
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			const siteId = "site-1";
			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				siteId,
				undefined,
				undefined,
				noHeartbeatFloor,
			);

			await election.start();
			expect(mockConnector.connectCallCount).toBe(1);

			election.stop();

			expect(mockConnector.disconnectCallCount).toBe(1);
			expect(election.isLeader()).toBe(false);
		});

		it("logs a structured warning when shutdown disconnect fails", async () => {
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};
			mockConnector.disconnectError = new Error("Disconnect failed");
			const { logger, warnings } = createCapturingLogger();
			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				"site-1",
				undefined,
				logger,
				noHeartbeatFloor,
			);

			await election.start();
			election.stop();
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(warnings).toContainEqual({
				message: "Platform leader connector disconnect failed",
				context: {
					platform: "discord",
					site_id: "site-1",
					reason: "shutdown",
					error: "Disconnect failed",
				},
			});
		});

		it("should handle disconnect errors gracefully", async () => {
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			mockConnector.disconnectError = new Error("Disconnect failed");

			const siteId = "site-1";
			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				siteId,
				undefined,
				undefined,
				noHeartbeatFloor,
			);

			await election.start();
			expect(mockConnector.connectCallCount).toBe(1);

			// Should not throw
			expect(() => election.stop()).not.toThrow();

			expect(mockConnector.disconnectCallCount).toBe(1);
		});
	});

	describe("idempotency", () => {
		it("should handle being called as leader multiple times", async () => {
			const config: PlatformConnectorConfig = {
				platform: "discord",
				failover_threshold_ms: 50,
				allowed_users: [],
			};

			const siteId = "site-1";
			const election = new PlatformLeaderElection(
				mockConnector,
				config,
				db,
				siteId,
				undefined,
				undefined,
				noHeartbeatFloor,
			);

			await election.start();
			expect(mockConnector.connectCallCount).toBe(1);
			expect(election.isLeader()).toBe(true);

			await election.start();
			expect(mockConnector.connectCallCount).toBe(1);

			// The idempotent start leaves the original claim in place.
			const leaderKey = "platform_leader:discord";
			const leaderRow = db
				.query<{ value: string }, [string]>(
					"SELECT value FROM cluster_config WHERE key = ? LIMIT 1",
				)
				.get(leaderKey);
			expect(leaderRow?.value).toBe(siteId);

			election.stop();
		});
	});
});
