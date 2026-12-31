import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { applySchema } from "@bound/core";
import type { PlatformConnectorConfig } from "@bound/shared";
import { PlatformLeaderElection, reconcileElections } from "../leader-election.js";

// Bounded drain, guarded candidacy and overlapping reconciles (antigravity
// spec R-ET59 to R-ET61).
const config: PlatformConnectorConfig = {
	platform: "svc",
	failover_threshold_ms: 60,
	allowed_users: [],
};
const KEY = "platform_leader:svc";

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	try {
		db.close();
	} catch {
		// already closed
	}
});

function seat(): { value: string; deleted: number } | null {
	return db
		.query<{ value: string; deleted: number }, [string]>(
			"SELECT value, deleted FROM cluster_config WHERE key = ?",
		)
		.get(KEY);
}

function setSeat(siteId: string): void {
	db.run(
		"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value, deleted = 0",
		[KEY, siteId, new Date().toISOString()],
	);
}

function setHost(siteId: string, ageMs: number): void {
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at) VALUES (?, ?, ?) ON CONFLICT(site_id) DO UPDATE SET modified_at = excluded.modified_at",
		[siteId, siteId, new Date(Date.now() - ageMs).toISOString()],
	);
}

function changeLog(): number {
	return (
		db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = ?",
			)
			.get(KEY)?.n ?? 0
	);
}

function captureLogger() {
	const warns: string[] = [];
	return { warns, logger: { warn: (msg: string) => warns.push(msg), info: () => {} } };
}

interface Opts {
	candidate?: () => boolean;
	drain?: () => Promise<void>;
	connect?: () => Promise<void>;
	drainTimeoutMs?: number;
	logger?: { warn: (msg: string) => void; info: () => void };
	site?: string;
}

function election(events: string[], opts: Opts = {}) {
	return new PlatformLeaderElection(
		{
			platform: "svc",
			connect: async () => {
				events.push("connect");
				await opts.connect?.();
			},
			disconnect: async () => {
				events.push("disconnect");
			},
			drain: opts.drain,
			afterLeadershipEnded: async (reason) => {
				events.push(`ended:${reason}`);
			},
		},
		config,
		db,
		opts.site ?? "site-a",
		undefined,
		opts.logger,
		{
			hostHeartbeatIntervalMs: 0,
			isCandidate: opts.candidate,
			drainTimeoutMs: opts.drainTimeoutMs,
		},
	);
}

const never = () => new Promise<void>(() => {});

describe("bounded drain", () => {
	it("a drain that never settles still disconnects a deposed leader after the limit", async () => {
		const events: string[] = [];
		const { warns, logger } = captureLogger();
		const timers = spyOn(globalThis, "setInterval");
		const e = election(events, { drain: never, drainTimeoutMs: 20, logger });
		try {
			await e.start();
			const [watch] = timers.mock.calls[0];
			setSeat("rival");
			await watch();
			expect(events).toEqual(["connect", "disconnect", "ended:lost"]);
			expect(warns).toContain("Platform leader drain timed out; stopping the service");
		} finally {
			e.stop();
			timers.mockRestore();
		}
	});

	it("a drain that never settles still lets a non-candidate clear its seat", async () => {
		const events: string[] = [];
		let candidate = true;
		const e = election(events, { drain: never, drainTimeoutMs: 20, candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			await e.reconcileCandidacy();
			expect(events).toEqual(["connect", "disconnect", "ended:relinquished"]);
			expect(seat()).toEqual({ value: "site-a", deleted: 1 });
		} finally {
			e.stop();
		}
	});

	it("stop() during a drain disconnects the service and writes nothing afterwards", async () => {
		const events: string[] = [];
		let candidate = true;
		const work = Promise.withResolvers<void>();
		const e = election(events, { drain: () => work.promise, candidate: () => candidate });
		await e.start();
		candidate = false;
		const reconciled = e.reconcileCandidacy();
		await Bun.sleep(5);
		const logged = changeLog();
		e.stop();
		await Bun.sleep(5);
		expect(events).toEqual(["connect", "disconnect"]);
		work.resolve();
		await reconciled;
		await Bun.sleep(5);
		expect(events).toEqual(["connect", "disconnect"]);
		expect(seat()).toEqual({ value: "site-a", deleted: 0 });
		expect(changeLog()).toBe(logged);
	});

	it("a drain that settles after stop() and a restart leaves the newer run alone", async () => {
		const events: string[] = [];
		let candidate = true;
		const work = Promise.withResolvers<void>();
		const e = election(events, { drain: () => work.promise, candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			const reconciled = e.reconcileCandidacy();
			await Bun.sleep(5);
			e.stop();
			candidate = true;
			await e.start();
			expect(events).toEqual(["connect", "disconnect", "connect"]);
			const logged = changeLog();
			work.resolve();
			await reconciled;
			await Bun.sleep(5);
			expect(events).toEqual(["connect", "disconnect", "connect"]);
			expect(e.isLeader()).toBe(true);
			expect(seat()).toEqual({ value: "site-a", deleted: 0 });
			expect(changeLog()).toBe(logged);
		} finally {
			e.stop();
		}
	});

	it("stop() at shutdown keeps the seat", async () => {
		const events: string[] = [];
		const e = election(events);
		await e.start();
		e.stop();
		await Bun.sleep(5);
		expect(events).toEqual(["connect", "disconnect"]);
		expect(seat()).toEqual({ value: "site-a", deleted: 0 });
	});

	it("overlapping reconciles end leadership once", async () => {
		const events: string[] = [];
		let candidate = true;
		const work = Promise.withResolvers<void>();
		const e = election(events, { drain: () => work.promise, candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			const first = e.reconcileCandidacy();
			const second = e.reconcileCandidacy();
			await Bun.sleep(5);
			work.resolve();
			await Promise.all([first, second]);
			expect(events).toEqual(["connect", "disconnect", "ended:relinquished"]);
			expect(changeLog()).toBe(2);
		} finally {
			e.stop();
		}
	});

	it("a reconcile queued behind a drain applies the latest candidacy", async () => {
		const events: string[] = [];
		let candidate = true;
		const work = Promise.withResolvers<void>();
		const e = election(events, { drain: () => work.promise, candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			const first = e.reconcileCandidacy();
			await Bun.sleep(5);
			candidate = true;
			const second = e.reconcileCandidacy();
			work.resolve();
			await Promise.all([first, second]);
			expect(e.isLeader()).toBe(true);
			expect(seat()).toEqual({ value: "site-a", deleted: 0 });
			expect(events).toEqual(["connect", "disconnect", "ended:relinquished", "connect"]);
		} finally {
			e.stop();
		}
	});

	it("a rival that claims the seat during a relinquish drain keeps it", async () => {
		const events: string[] = [];
		let candidate = true;
		const work = Promise.withResolvers<void>();
		const e = election(events, { drain: () => work.promise, candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			const reconciled = e.reconcileCandidacy();
			await Bun.sleep(5);
			setSeat("rival");
			work.resolve();
			await reconciled;
			expect(seat()).toEqual({ value: "rival", deleted: 0 });
			// Only the original claim was replicated: no tombstone of the rival's seat.
			expect(changeLog()).toBe(1);
		} finally {
			e.stop();
		}
	});
});

describe("candidacy guards", () => {
	it("a standby that stops being a candidate without a reconcile never promotes", async () => {
		const events: string[] = [];
		let candidate = true;
		setSeat("rival");
		setHost("rival", -60_000);
		const e = election(events, { candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			setHost("rival", 60_000);
			await Bun.sleep(150);
			expect(e.isLeader()).toBe(false);
			expect(seat()?.value).toBe("rival");
			expect(events).toEqual([]);
		} finally {
			e.stop();
		}
	});

	it("a deposed leader that is no longer a candidate does not re-enter standby", async () => {
		const events: string[] = [];
		let candidate = true;
		const timers = spyOn(globalThis, "setInterval");
		const e = election(events, { candidate: () => candidate });
		try {
			await e.start();
			const [watch] = timers.mock.calls[0];
			candidate = false;
			setSeat("rival");
			await watch();
			// Only the ownership watch was ever started: no staleness poll.
			expect(timers.mock.calls.length).toBe(1);
		} finally {
			e.stop();
			timers.mockRestore();
		}
	});

	it("a non-candidate standby clears a seat that names it while it is not serving", async () => {
		const events: string[] = [];
		let candidate = true;
		setSeat("rival");
		setHost("rival", -60_000);
		const e = election(events, { candidate: () => candidate });
		try {
			await e.start();
			candidate = false;
			setSeat("site-a");
			await e.reconcileCandidacy();
			expect(seat()).toEqual({ value: "site-a", deleted: 1 });
			expect(events).toEqual(["ended:relinquished"]);
		} finally {
			e.stop();
		}
	});

	it("a reconcile during a takeover waits for it instead of claiming again", async () => {
		const events: string[] = [];
		const login = Promise.withResolvers<void>();
		setSeat("rival");
		setHost("rival", 60_000);
		const e = election(events, { connect: () => login.promise });
		try {
			await e.start();
			for (let i = 0; i < 50 && !events.includes("connect"); i++) await Bun.sleep(10);
			expect(events).toEqual(["connect"]);
			const reconciled = e.reconcileCandidacy();
			await Bun.sleep(5);
			login.resolve();
			await reconciled;
			expect(e.isLeader()).toBe(true);
			expect(events).toEqual(["connect"]);
		} finally {
			e.stop();
		}
	});

	it("a reconcile during a takeover by a host that stopped being a candidate gives the seat up", async () => {
		const events: string[] = [];
		let candidate = true;
		const login = Promise.withResolvers<void>();
		setSeat("rival");
		setHost("rival", 60_000);
		const e = election(events, { connect: () => login.promise, candidate: () => candidate });
		try {
			await e.start();
			for (let i = 0; i < 50 && !events.includes("connect"); i++) await Bun.sleep(10);
			candidate = false;
			const reconciled = e.reconcileCandidacy();
			await Bun.sleep(5);
			login.resolve();
			await reconciled;
			expect(e.isLeader()).toBe(false);
			expect(events).toEqual(["connect", "disconnect", "ended:relinquished"]);
			expect(seat()).toEqual({ value: "site-a", deleted: 1 });
		} finally {
			e.stop();
		}
	});
});

describe("reconcileElections", () => {
	it("runs every election at once and logs each failure", async () => {
		const { warns, logger } = captureLogger();
		let fastDone = false;
		const all = reconcileElections(
			[
				{ connector: { platform: "slow" }, reconcileCandidacy: never },
				{
					connector: { platform: "fast" },
					reconcileCandidacy: async () => {
						fastDone = true;
					},
				},
				{
					connector: { platform: "bad" },
					reconcileCandidacy: async () => {
						throw new Error("boom");
					},
				},
			],
			logger,
		);
		await Bun.sleep(5);
		expect(fastDone).toBe(true);
		expect(warns).toEqual(["Platform leadership candidacy reconcile failed"]);
		void all;
	});
});
