import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, HOST_HEARTBEAT_INTERVAL } from "@bound/core";
import type { Logger, PlatformConnectorConfig } from "@bound/shared";
import { DEFAULT_FAILOVER_THRESHOLD_MS, platformsSchema } from "@bound/shared";
import {
	effectiveFailoverThresholdMs,
	MIN_FAILOVER_HEARTBEAT_MULTIPLE,
	PlatformLeaderElection,
} from "../leader-election.js";

// #659: staleness is judged from hosts.modified_at, which only advances once
// per host heartbeat. A threshold below the heartbeat interval let standbys
// take the seat from live leaders.

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	db.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function captureLogger() {
	const lines: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];
	const logger: Logger = {
		debug: () => {},
		info: (message, context) => lines.push({ level: "info", message, context }),
		warn: (message, context) => lines.push({ level: "warn", message, context }),
		error: () => {},
		isLevelEnabled: () => true,
	};
	return { logger, lines };
}

function heartbeat(siteId: string): number {
	const at = new Date();
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at) VALUES (?, ?, ?) ON CONFLICT(site_id) DO UPDATE SET modified_at = excluded.modified_at",
		[siteId, siteId, at.toISOString()],
	);
	return at.getTime();
}

/**
 * Tracks the worst event-loop stall while running. Promotion latency is the
 * staleness threshold plus at most one poll interval; a stalled loop (shared
 * CI runners) delays the poll tick by however long the stall lasts, which the
 * election cannot control. Subtracting the observed stall keeps the bound on
 * the election's own cadence.
 */
function lagProbe(tickMs = 5) {
	let last = performance.now();
	let maxLag = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		maxLag = Math.max(maxLag, now - last - tickMs);
		last = now;
	}, tickMs);
	return {
		stop(): number {
			clearInterval(timer);
			return maxLag;
		},
	};
}

function trackingConnector(platform: string) {
	const state = { connects: 0, disconnects: 0, connectedAt: [] as number[] };
	return {
		state,
		connector: {
			platform,
			connect: async () => {
				state.connects++;
				state.connectedAt.push(Date.now());
			},
			disconnect: async () => {
				state.disconnects++;
			},
		},
	};
}

describe("effectiveFailoverThresholdMs", () => {
	it("raises thresholds at or below the host heartbeat interval", () => {
		const floor = Math.ceil(HOST_HEARTBEAT_INTERVAL * MIN_FAILOVER_HEARTBEAT_MULTIPLE);
		expect(floor).toBeGreaterThan(HOST_HEARTBEAT_INTERVAL);
		expect(effectiveFailoverThresholdMs(30_000)).toBe(floor);
		expect(effectiveFailoverThresholdMs(HOST_HEARTBEAT_INTERVAL)).toBe(floor);
		expect(effectiveFailoverThresholdMs(floor + 1)).toBe(floor + 1);
	});

	it("scales with an injected heartbeat interval", () => {
		expect(effectiveFailoverThresholdMs(5, 40)).toBe(100);
		expect(effectiveFailoverThresholdMs(50, 0)).toBe(50);
	});

	it("schema default already clears the heartbeat floor", () => {
		const parsed = platformsSchema.parse({ connectors: [{ platform: "discord" }] });
		expect(parsed.connectors[0]?.failover_threshold_ms).toBe(DEFAULT_FAILOVER_THRESHOLD_MS);
		expect(effectiveFailoverThresholdMs(DEFAULT_FAILOVER_THRESHOLD_MS)).toBe(
			DEFAULT_FAILOVER_THRESHOLD_MS,
		);
	});

	it("warns once at construction when the configured value is raised", () => {
		const { logger, lines } = captureLogger();
		const election = new PlatformLeaderElection(
			{ platform: "rss" },
			{ platform: "rss", allowed_users: [], failover_threshold_ms: 30_000 },
			db,
			"site-a",
			undefined,
			logger,
		);
		expect(election.failoverThresholdMs).toBe(effectiveFailoverThresholdMs(30_000));
		expect(lines).toEqual([
			{
				level: "warn",
				message: "Platform failover threshold raised to cover the host heartbeat",
				context: {
					platform: "rss",
					configured_ms: 30_000,
					effective_ms: effectiveFailoverThresholdMs(30_000),
					host_heartbeat_interval_ms: HOST_HEARTBEAT_INTERVAL,
				},
			},
		]);
	});
});

describe("two healthy hosts with a threshold shorter than the heartbeat", () => {
	// Scaled-down mirror of production: heartbeat 40ms (vs 120s) and a
	// configured threshold of a quarter heartbeat (vs 30s).
	const heartbeatMs = 40;
	const config: PlatformConnectorConfig = {
		platform: "rss",
		allowed_users: [],
		failover_threshold_ms: heartbeatMs / 4,
	};
	const options = { hostHeartbeatIntervalMs: heartbeatMs };

	it("keeps exactly one leader with no transitions across 30 heartbeats", async () => {
		const a = trackingConnector("rss");
		const b = trackingConnector("rss");
		heartbeat("site-a");
		heartbeat("site-b");
		const beats = setInterval(() => {
			heartbeat("site-a");
			heartbeat("site-b");
		}, heartbeatMs);
		const leaderA = new PlatformLeaderElection(
			a.connector,
			config,
			db,
			"site-a",
			undefined,
			undefined,
			options,
		);
		const leaderB = new PlatformLeaderElection(
			b.connector,
			config,
			db,
			"site-b",
			undefined,
			undefined,
			options,
		);
		try {
			await leaderA.start();
			await leaderB.start();
			// Heartbeats land at most one interval apart, so before the floor
			// the standby promoted inside the first heartbeat gap.
			await sleep(heartbeatMs * 30);
			expect(leaderA.isLeader()).toBe(true);
			expect(leaderB.isLeader()).toBe(false);
			expect(a.state).toMatchObject({ connects: 1, disconnects: 0 });
			expect(b.state).toMatchObject({ connects: 0, disconnects: 0 });
		} finally {
			clearInterval(beats);
			leaderA.stop();
			leaderB.stop();
		}
	});

	it("still fails over within 2x the effective threshold when the leader goes dark", async () => {
		const a = trackingConnector("rss");
		const b = trackingConnector("rss");
		const { logger, lines } = captureLogger();
		heartbeat("site-a");
		heartbeat("site-b");
		let aAlive = true;
		const beats = setInterval(() => {
			if (aAlive) heartbeat("site-a");
			heartbeat("site-b");
		}, heartbeatMs);
		const leaderA = new PlatformLeaderElection(
			a.connector,
			config,
			db,
			"site-a",
			undefined,
			logger,
			options,
		);
		const leaderB = new PlatformLeaderElection(
			b.connector,
			config,
			db,
			"site-b",
			undefined,
			undefined,
			options,
		);
		const threshold = leaderB.failoverThresholdMs;
		try {
			await leaderA.start();
			await leaderB.start();
			await sleep(heartbeatMs * 3);
			// Anchor to the exact modified_at written: staleness is judged from it.
			const lastBeat = heartbeat("site-a");
			aAlive = false;
			const probe = lagProbe();
			await sleep(threshold * 2 + heartbeatMs);
			const stallMs = probe.stop();
			expect(leaderB.isLeader()).toBe(true);
			expect(b.state.connects).toBe(1);
			const promotedAfter = (b.state.connectedAt[0] ?? Number.POSITIVE_INFINITY) - lastBeat;
			expect(promotedAfter).toBeGreaterThan(threshold);
			expect(promotedAfter - stallMs).toBeLessThan(threshold * 2);

			// The deposed host's ownership watch logs the rival it lost to.
			await sleep(threshold);
			expect(leaderA.isLeader()).toBe(false);
			expect(lines).toContainEqual({
				level: "info",
				message: "Platform leadership lost to rival",
				context: { platform: "rss", site_id: "site-a", rival_site_id: "site-b" },
			});
		} finally {
			clearInterval(beats);
			leaderA.stop();
			leaderB.stop();
		}
	});
});
