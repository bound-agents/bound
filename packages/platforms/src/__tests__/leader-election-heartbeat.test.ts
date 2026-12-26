import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test";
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

describe("two hosts with a configured threshold shorter than the heartbeat", () => {
	// Production cadence on fake time, so a slow runner cannot delay a heartbeat.
	const config: PlatformConnectorConfig = {
		platform: "rss",
		allowed_users: [],
		failover_threshold_ms: 30_000,
	};
	const threshold = effectiveFailoverThresholdMs(config.failover_threshold_ms);
	const pollMs = threshold / 3;
	const stepMs = 10_000;

	beforeEach(() => {
		jest.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	/** Advances in small steps, letting async timer callbacks settle after each. */
	async function advance(ms: number, afterStep?: () => void) {
		for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
			jest.advanceTimersByTime(stepMs);
			for (let i = 0; i < 10; i++) await Promise.resolve();
			afterStep?.();
		}
	}

	/** The clock moves on but no timer runs: a suspended host or blocked event loop. */
	function stall(ms: number) {
		setSystemTime(new Date(Date.now() + ms));
	}

	async function startPair() {
		const a = trackingConnector("rss");
		const b = trackingConnector("rss");
		const { logger, lines } = captureLogger();
		const alive = { a: true };
		const beat = () => {
			if (alive.a) heartbeat("site-a");
			heartbeat("site-b");
		};
		beat();
		const beats = setInterval(beat, HOST_HEARTBEAT_INTERVAL);
		const leaderA = new PlatformLeaderElection(
			a.connector,
			config,
			db,
			"site-a",
			undefined,
			logger,
		);
		const leaderB = new PlatformLeaderElection(b.connector, config, db, "site-b");
		await leaderA.start();
		await leaderB.start();
		return {
			a: a.state,
			b: b.state,
			alive,
			lines,
			leaderA,
			leaderB,
			expectOnlyALeads() {
				expect([leaderA.isLeader(), leaderB.isLeader()]).toEqual([true, false]);
				expect(a.state).toMatchObject({ connects: 1, disconnects: 0 });
				expect(b.state).toMatchObject({ connects: 0, disconnects: 0 });
			},
			stop() {
				clearInterval(beats);
				leaderA.stop();
				leaderB.stop();
			},
		};
	}

	it("keeps exactly one leader with no transitions across 30 heartbeats", async () => {
		const pair = await startPair();
		try {
			await advance(HOST_HEARTBEAT_INTERVAL * 30, pair.expectOnlyALeads);
		} finally {
			pair.stop();
		}
	});

	it("does not take the seat from a live leader when the standby itself was stalled", async () => {
		const pair = await startPair();
		try {
			// 60s in, the standby's next poll (100s) is due before the next
			// heartbeat (120s), so it reads the row before it is refreshed.
			await advance(60_000);
			stall(threshold * 2);
			await advance(HOST_HEARTBEAT_INTERVAL * 5, pair.expectOnlyALeads);
		} finally {
			pair.stop();
		}
	});

	it("fails over one poll later when the leader went dark during the standby's stall", async () => {
		const pair = await startPair();
		try {
			await advance(60_000);
			pair.alive.a = false;
			stall(threshold * 2);
			const resumedAt = Date.now();
			await advance(pollMs * 2);
			expect(pair.leaderB.isLeader()).toBe(true);
			expect(pair.b.connects).toBe(1);
			// First poll 40s after resuming, then one more poll interval.
			expect((pair.b.connectedAt[0] ?? 0) - resumedAt).toBe(40_000 + pollMs);
		} finally {
			pair.stop();
		}
	});

	it("still fails over within one poll of the effective threshold when the leader goes dark", async () => {
		const pair = await startPair();
		try {
			await advance(HOST_HEARTBEAT_INTERVAL * 3);
			const lastBeat = heartbeat("site-a");
			pair.alive.a = false;
			await advance(threshold + pollMs);
			expect(pair.leaderB.isLeader()).toBe(true);
			expect(pair.b.connects).toBe(1);
			const promotedAfter = (pair.b.connectedAt[0] ?? Number.POSITIVE_INFINITY) - lastBeat;
			expect(promotedAfter).toBeGreaterThan(threshold);
			expect(promotedAfter).toBeLessThanOrEqual(threshold + pollMs);

			// The deposed host's ownership watch logs the rival it lost to.
			await advance(pollMs);
			expect(pair.leaderA.isLeader()).toBe(false);
			expect(pair.a.disconnects).toBe(1);
			expect(pair.lines).toContainEqual({
				level: "info",
				message: "Platform leadership lost to rival",
				context: { platform: "rss", site_id: "site-a", rival_site_id: "site-b" },
			});
		} finally {
			pair.stop();
		}
	});
});

describe("a standby check that runs late", () => {
	const config: PlatformConnectorConfig = {
		platform: "rss",
		allowed_users: [],
		failover_threshold_ms: DEFAULT_FAILOVER_THRESHOLD_MS,
	};
	const pollMs = effectiveFailoverThresholdMs(config.failover_threshold_ms) / 3;

	beforeEach(() => {
		jest.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	/** Runs the next check `lateByMs` after it was due, then lets it settle. */
	async function runCheck(lateByMs = 0) {
		setSystemTime(new Date(Date.now() + lateByMs));
		jest.advanceTimersByTime(pollMs);
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	/** A standby for a seat held by `site-a`, whose heartbeat is already stale. */
	async function startStandby({ leaderHasHostRow = true } = {}) {
		if (leaderHasHostRow) {
			heartbeat("site-a");
			setSystemTime(new Date(Date.now() + pollMs * 10));
		}
		db.run("INSERT INTO cluster_config (key, value, modified_at) VALUES (?, ?, ?)", [
			"platform_leader:rss",
			"site-a",
			new Date().toISOString(),
		]);
		const { logger, lines } = captureLogger();
		const standby = new PlatformLeaderElection(
			trackingConnector("rss").connector,
			config,
			db,
			"site-b",
			undefined,
			logger,
		);
		await standby.start();
		return { standby, lines };
	}

	function deferral(sinceLastCheckMs: number) {
		return {
			level: "info",
			message: "Platform failover deferred after a late standby check",
			context: {
				platform: "rss",
				site_id: "site-b",
				leader_site_id: "site-a",
				since_last_check_ms: sinceLastCheckMs,
			},
		};
	}

	it("logs each consecutive deferral and promotes at the next on-time check", async () => {
		const { standby, lines } = await startStandby();
		try {
			for (let i = 0; i < 3; i++) await runCheck(pollMs);
			expect(standby.isLeader()).toBe(false);
			expect(lines).toEqual([deferral(pollMs * 2), deferral(pollMs * 2), deferral(pollMs * 2)]);

			await runCheck();
			expect(standby.isLeader()).toBe(true);
		} finally {
			standby.stop();
		}
	});

	it("treats a gap of exactly 1.5 intervals as on time", async () => {
		const { standby, lines } = await startStandby();
		try {
			await runCheck(pollMs / 2);
			expect(standby.isLeader()).toBe(true);
			expect(lines).toEqual([]);
		} finally {
			standby.stop();
		}
	});

	it("defers a gap just over 1.5 intervals", async () => {
		const { standby, lines } = await startStandby();
		try {
			await runCheck(pollMs / 2 + 1);
			expect(standby.isLeader()).toBe(false);
			expect(lines).toEqual([deferral(pollMs * 1.5 + 1)]);
		} finally {
			standby.stop();
		}
	});

	it("still promotes when the leader has no host row", async () => {
		const { standby, lines } = await startStandby({ leaderHasHostRow: false });
		try {
			await runCheck(pollMs);
			expect(standby.isLeader()).toBe(true);
			expect(lines).toEqual([]);
		} finally {
			standby.stop();
		}
	});
});
