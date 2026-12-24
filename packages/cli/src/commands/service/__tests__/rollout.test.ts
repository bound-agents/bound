import type { Database } from "bun:sqlite";
import { Database as SqliteDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applySchema,
	haltRollout,
	insertRow,
	listAdvisoriesByType,
	loadRolloutView,
	ROLLOUT_HALT_ADVISORY_TYPE,
	readRolloutSnapshot,
	setRolloutTarget,
	updateRow,
} from "@bound/core";
import type { ReleaseTarget, RolloutTrust } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	createRolloutLauncher,
	pollAutoRolloutOnce,
	type RolloutReconcilerDeps,
	readOutcomeFile,
	reconcileRolloutOnce,
	rolloutHookEnv,
	rolloutHookSpawnArgs,
	rolloutIntervalMs,
	rolloutOutcomePath,
	startAutoRolloutPoller,
	startRolloutReconciler,
	upgradeArgv,
} from "../rollout";
import type { UpgradeOutcome } from "../upgrade";

const OLD = "0.0.279";
const NEW = "0.0.280";
const SET_AT = "2026-12-04T10:00:00.000Z";

function target(overrides: Partial<ReleaseTarget> = {}): ReleaseTarget {
	return {
		version: NEW,
		artifact_url_template: "https://example.test/{tag}/{asset}",
		sha256sums_url: "https://example.test/v0.0.280/SHA256SUMS",
		set_at: SET_AT,
		...overrides,
	};
}

/**
 * A three-host cluster over one converged replica: each host is its own
 * reconciler (own site id, own running version, own outcome slot). A
 * "successful" launch plays the new daemon booting: it re-registers the host
 * row with the target version and a fresh online_at, as bootstrap does. The
 * detached upgrade's stability verdict lands separately: immediately when
 * `autoSettle`, otherwise when the test calls `settle`. A failed verdict rolls
 * the host back to the old version before writing the outcome.
 */
interface SimHost {
	siteId: string;
	hostName: string;
	deps: RolloutReconcilerDeps;
	launches: string[];
	outcome: UpgradeOutcome | null;
	failNext: string | null;
	autoSettle: boolean;
	settle: (ok: boolean, error?: string) => void;
}

function createCluster(db: Database, clock: { ms: number }) {
	const hosts = new Map<string, SimHost>();
	const add = (siteId: string, hostName: string) => {
		insertRow(
			db,
			"hosts",
			{
				site_id: siteId,
				host_name: hostName,
				version: OLD,
				commit_hash: null,
				sync_url: null,
				mcp_servers: null,
				mcp_tools: null,
				mcp_tool_annotations: null,
				mcp_capabilities: null,
				work_spool_capable: 1,
				models: null,
				online_at: "2026-12-04T09:00:00.000Z",
				modified_at: "2026-12-04T09:00:00.000Z",
				platforms: null,
				deleted: 0,
			},
			siteId,
		);
		const host: SimHost = {
			siteId,
			hostName,
			launches: [],
			outcome: null,
			failNext: null,
			autoSettle: true,
			settle: (ok, error) => {
				const version = host.launches.at(-1) ?? NEW;
				if (!ok) {
					// The stability watch saw the new daemon die: roll back to the
					// old binary, whose daemon re-registers the old version.
					clock.ms += 1_000;
					host.deps.localVersion = OLD;
					updateRow(
						db,
						"hosts",
						siteId,
						{ version: OLD, online_at: new Date(clock.ms).toISOString() },
						siteId,
					);
				}
				host.outcome = {
					version,
					ok,
					error: ok ? null : (error ?? "upgrade failed"),
					finished_at: new Date(clock.ms).toISOString(),
				};
			},
			deps: undefined as unknown as RolloutReconcilerDeps,
		};
		host.deps = {
			db,
			siteId,
			hostName,
			localVersion: OLD,
			now: () => new Date(clock.ms),
			launch: async (t) => {
				host.launches.push(t.version);
				if (host.failNext !== null) {
					// Preflight fails before the swap: the old daemon keeps running
					// and the detached upgrade leaves a failed outcome behind.
					host.outcome = {
						version: t.version,
						ok: false,
						error: host.failNext,
						finished_at: new Date(clock.ms).toISOString(),
					};
					host.failNext = null;
					return;
				}
				// The new daemon boots and re-registers its host row.
				clock.ms += 1_000;
				host.deps.localVersion = t.version;
				updateRow(
					db,
					"hosts",
					siteId,
					{ version: t.version, online_at: new Date(clock.ms).toISOString() },
					siteId,
				);
				if (host.autoSettle) host.settle(true);
			},
			readOutcome: () => host.outcome,
			clearOutcome: () => {
				host.outcome = null;
			},
		};
		hosts.set(siteId, host);
		return host;
	};
	return { hosts, add };
}

function freshDb(): Database {
	const db = new SqliteDatabase(":memory:");
	applySchema(db);
	return db;
}

describe("staged rollout across a three-host cluster", () => {
	let db: Database;
	let clock: { ms: number };
	let cluster: ReturnType<typeof createCluster>;
	let spokeA: SimHost;
	let spokeB: SimHost;
	let hub: SimHost;

	beforeEach(() => {
		db = freshDb();
		clock = { ms: Date.parse(SET_AT) + 60_000 };
		cluster = createCluster(db, clock);
		spokeA = cluster.add("site-a", "spoke-a");
		spokeB = cluster.add("site-b", "spoke-b");
		hub = cluster.add("site-hub", "hub");
		insertRow(
			db,
			"cluster_config",
			{ key: "cluster_hub", value: "hub", modified_at: SET_AT, deleted: 0 },
			"site-hub",
		);
	});

	const tickAll = async () => {
		const out: Record<string, string> = {};
		for (const h of [hub, spokeB, spokeA]) {
			out[h.siteId] = (await reconcileRolloutOnce(h.deps)).action;
		}
		return out;
	};

	it("idles without a target", async () => {
		expect(await tickAll()).toEqual({ "site-hub": "idle", "site-b": "idle", "site-a": "idle" });
	});

	it("upgrades the spokes in site_id order, then the hub, each waiting on the prior host", async () => {
		setRolloutTarget(db, target(), "site-hub");

		// Pass 1: only spoke-a is first in order.
		expect(await reconcileRolloutOnce(hub.deps)).toEqual({
			action: "waiting",
			waitingOn: "site-a",
		});
		expect(await reconcileRolloutOnce(spokeB.deps)).toEqual({
			action: "waiting",
			waitingOn: "site-a",
		});
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect(spokeA.launches).toEqual([NEW]);
		expect(spokeB.launches).toEqual([]);
		expect(hub.launches).toEqual([]);

		// Pass 2: spoke-a reports upgraded; spoke-b goes; the hub still waits.
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("upgraded");
		expect(await reconcileRolloutOnce(hub.deps)).toEqual({
			action: "waiting",
			waitingOn: "site-b",
		});
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("launched");

		// Pass 3: spoke-b reads its ok outcome; only then does the hub go.
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("waiting");
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect(readRolloutSnapshot(db).target).not.toBeNull();
		// The hub reads its ok outcome: the last in-scope host finished, so the
		// target retires without an operator clear (#670).
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		const done = readRolloutSnapshot(db);
		expect(done.target).toBeNull();
		expect(done.halt).toBeNull();
		expect(done.statuses).toEqual([]);
		expect(loadRolloutView(db).target).toBeNull();
		expect(await tickAll()).toEqual({ "site-hub": "idle", "site-b": "idle", "site-a": "idle" });
		expect(hub.launches).toEqual([NEW]);
		expect(listAdvisoriesByType(db, ROLLOUT_HALT_ADVISORY_TYPE)).toEqual([]);
	});

	it("halts on a preflight failure on the second host, leaves the third untouched, files one advisory", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeB.failNext = "preflight of the new binary exited 1:\nschema migration refused";

		for (let pass = 0; pass < 6; pass++) await tickAll();

		expect(spokeA.deps.localVersion).toBe(NEW);
		expect(spokeB.launches).toEqual([NEW]);
		expect(spokeB.deps.localVersion).toBe(OLD);
		expect(hub.launches).toEqual([]);
		expect(hub.deps.localVersion).toBe(OLD);

		const view = loadRolloutView(db);
		expect(view.target).not.toBeNull();
		expect(view.halt?.site_id).toBe("site-b");
		expect(view.halt?.error).toContain("schema migration refused");
		expect(view.hosts.map((h) => [h.site_id, h.state])).toEqual([
			["site-a", "upgraded"],
			["site-b", "halted"],
			["site-hub", "pending"],
		]);
		const advisories = listAdvisoriesByType(db, ROLLOUT_HALT_ADVISORY_TYPE);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]?.title).toBe("Rollout to 0.0.280 halted: spoke-b failed to upgrade");
		expect(await reconcileRolloutOnce(hub.deps)).toEqual({ action: "halted" });

		// Re-setting the target resumes from the first unfinished host.
		setRolloutTarget(db, target({ set_at: new Date(clock.ms).toISOString() }), "site-hub");
		for (let pass = 0; pass < 4; pass++) await tickAll();
		expect(spokeB.deps.localVersion).toBe(NEW);
		expect(hub.deps.localVersion).toBe(NEW);
	});

	it("upgrades the hub first under hub_first", async () => {
		setRolloutTarget(db, target({ hub_first: true }), "site-hub");
		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({
			action: "waiting",
			waitingOn: "site-hub",
		});
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		// The hub runs the target but has not read its outcome yet.
		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({
			action: "waiting",
			waitingOn: "site-hub",
		});
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("upgraded");
		expect(await reconcileRolloutOnce(spokeB.deps)).toEqual({ action: "launched", version: NEW });
	});

	it("expands a same-version hub-only rollout without rebooting the already-current hub (#657)", async () => {
		setRolloutTarget(db, target({ hub_only: true }), hub.siteId);
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		const boot = readRolloutSnapshot(db).hosts.find(
			(host) => host.site_id === hub.siteId,
		)?.online_at;
		clock.ms += 60_000;
		setRolloutTarget(
			db,
			target({ hub_first: true, set_at: new Date(clock.ms).toISOString() }),
			hub.siteId,
		);
		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({
			action: "waiting",
			waitingOn: hub.siteId,
		});
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect(hub.launches).toEqual([NEW]);
		expect(
			readRolloutSnapshot(db).hosts.find((host) => host.site_id === hub.siteId)?.online_at,
		).toBe(boot);
	});

	it("preserves a pending stability watch when expanding a same-version target", async () => {
		hub.autoSettle = false;
		setRolloutTarget(db, target({ hub_only: true }), hub.siteId);
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		clock.ms += 1000;
		setRolloutTarget(
			db,
			target({ hub_first: true, set_at: new Date(clock.ms).toISOString() }),
			hub.siteId,
		);
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgrading");
		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({
			action: "waiting",
			waitingOn: hub.siteId,
		});
		hub.settle(true);
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
	});

	it("holds the next host through the prior host's stability watch, then halts when it rolls back", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.autoSettle = false;
		spokeA.deps.attemptTimeoutMs = 10 * 60_000;

		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		// spoke-a's new daemon is up on the target, hosts row and all, but the
		// detached upgrade is still watching it.
		expect(spokeA.deps.localVersion).toBe(NEW);
		for (let pass = 0; pass < 3; pass++) {
			clock.ms += 60_000;
			expect(await tickAll()).toEqual({
				"site-hub": "waiting",
				"site-b": "waiting",
				"site-a": "upgrading",
			});
		}
		expect(loadRolloutView(db).hosts[0]?.state).toBe("upgrading");
		expect(spokeB.launches).toEqual([]);

		spokeA.settle(false, "bound exited 1 within 10s of the restart; rolled back");
		for (let pass = 0; pass < 3; pass++) await tickAll();

		expect(spokeA.deps.localVersion).toBe(OLD);
		expect(spokeB.launches).toEqual([]);
		expect(hub.launches).toEqual([]);
		const view = loadRolloutView(db);
		expect(view.halt?.site_id).toBe("site-a");
		expect(view.halt?.error).toContain("rolled back");
		expect(loadRolloutView(db).target).not.toBeNull();
		expect(await reconcileRolloutOnce(spokeB.deps)).toEqual({ action: "halted" });
	});

	it("releases the next host only once the prior host reads an ok outcome", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.autoSettle = false;
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("waiting");
		spokeA.settle(true);
		// The outcome exists, but spoke-b waits until spoke-a's reconciler records it.
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("waiting");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("launched");
	});

	it("halts when the new daemon's upgrade never reports an outcome", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.autoSettle = false;
		spokeA.deps.attemptTimeoutMs = 60_000;
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("upgrading");
		clock.ms += 61_000;
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("failed");
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("halted");
		expect(spokeB.launches).toEqual([]);
	});

	it("records a host that already ran the target without an attempt as upgraded", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.deps.localVersion = NEW;
		updateRow(
			db,
			"hosts",
			"site-a",
			{ version: NEW, online_at: new Date(clock.ms).toISOString() },
			"site-a",
		);
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("upgraded");
		expect(spokeA.launches).toEqual([]);
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("launched");
	});

	it("halts when the launch itself throws (a failing rollout hook)", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.deps.launch = async () => {
			throw new Error("BOUND_ROLLOUT_HOOK exited 2:\ndocker pull failed");
		};
		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({
			action: "failed",
			error: "BOUND_ROLLOUT_HOOK exited 2:\ndocker pull failed",
		});
		expect(loadRolloutView(db).halt?.host_name).toBe("spoke-a");
	});

	it("keeps an in-flight attempt, then halts when it outlives the attempt timeout", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.deps.launch = async () => {};
		spokeA.deps.attemptTimeoutMs = 60_000;
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("upgrading");
		expect(loadRolloutView(db).hosts[0]?.state).toBe("upgrading");
		clock.ms += 61_000;
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("failed");
		expect(listAdvisoriesByType(db, ROLLOUT_HALT_ADVISORY_TYPE)).toHaveLength(1);
	});

	it("drops a stale outcome for another version", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.outcome = { version: "0.0.100", ok: false, error: "old", finished_at: SET_AT };
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect(loadRolloutView(db).halt).toBeNull();
	});

	it("auto-clears a halt once the halted host itself reaches the target version and unblocks later hosts", async () => {
		setRolloutTarget(db, target(), "site-hub");
		spokeA.failNext = "healthcheck timed out";
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(spokeA.deps)).action).toBe("failed");
		expect(readRolloutSnapshot(db).halt?.site_id).toBe("site-a");
		// Another host must stay halted while spoke-a has not recovered.
		expect(await reconcileRolloutOnce(spokeB.deps)).toEqual({ action: "halted" });
		expect(readRolloutSnapshot(db).halt?.site_id).toBe("site-a");

		// Operator recovers spoke-a onto the target version with an ok outcome.
		clock.ms += 5_000;
		spokeA.deps.localVersion = NEW;
		updateRow(
			db,
			"hosts",
			"site-a",
			{ version: NEW, online_at: new Date(clock.ms).toISOString() },
			"site-a",
		);
		spokeA.outcome = {
			version: NEW,
			ok: true,
			error: null,
			finished_at: new Date(clock.ms).toISOString(),
		};

		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({ action: "upgraded" });
		expect(readRolloutSnapshot(db).halt).toBeNull();
		expect(loadRolloutView(db).hosts.find((h) => h.site_id === "site-a")?.state).toBe("upgraded");
		expect(await reconcileRolloutOnce(spokeB.deps)).toEqual({ action: "launched", version: NEW });
		expect(readRolloutSnapshot(db).target).not.toBeNull();
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		expect(readRolloutSnapshot(db).target).toBeNull();
	});

	it("auto-clears a stale halt left over from a different version or an earlier target", async () => {
		setRolloutTarget(db, target({ set_at: new Date(clock.ms + 60_000).toISOString() }), "site-hub");
		// Simulate an out-of-order sync write delivering a halt from an older version/attempt.
		haltRollout(
			db,
			{
				site_id: "site-a",
				host_name: "spoke-a",
				version: "0.0.279",
				error: "old failure",
				halted_at: new Date(clock.ms).toISOString(),
			},
			"site-a",
		);
		expect(readRolloutSnapshot(db).halt).not.toBeNull();
		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({ action: "launched", version: NEW });
		expect(readRolloutSnapshot(db).halt).toBeNull();
	});

	it("skips dev spokes without blocking release spokes or the hub", async () => {
		spokeA.deps.localVersion = "dev";
		updateRow(db, "hosts", "site-a", { version: "dev" }, "site-a");
		setRolloutTarget(db, target(), "site-hub");

		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({ action: "skipped" });
		expect(spokeA.launches).toEqual([]);
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(spokeB.deps)).action).toBe("upgraded");
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect(readRolloutSnapshot(db).target).not.toBeNull();
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		// The dev spoke recorded `skipped` and does not hold the rollout open.
		expect(readRolloutSnapshot(db).target).toBeNull();
		expect(spokeA.launches).toEqual([]);
	});

	it("skips all spokes and upgrades only the hub on a hub_only target", async () => {
		setRolloutTarget(db, target({ hub_only: true }), "site-hub");

		expect(await reconcileRolloutOnce(spokeA.deps)).toEqual({ action: "skipped" });
		expect(await reconcileRolloutOnce(spokeB.deps)).toEqual({ action: "skipped" });
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		expect(spokeA.launches).toEqual([]);
		expect(spokeB.launches).toEqual([]);
		expect(hub.launches).toEqual([NEW]);
		// Only the hub is in scope, so its completion retires the target.
		expect(readRolloutSnapshot(db).target).toBeNull();
	});

	it("keeps a target whose last host booted the target but is still under its stability watch", async () => {
		setRolloutTarget(db, target({ hub_only: true }), "site-hub");
		hub.autoSettle = false;
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect(hub.deps.localVersion).toBe(NEW);
		for (let pass = 0; pass < 3; pass++) {
			clock.ms += 60_000;
			expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgrading");
			expect(readRolloutSnapshot(db).target).not.toBeNull();
		}
		hub.settle(true);
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("upgraded");
		expect(readRolloutSnapshot(db).target).toBeNull();
	});

	it("does not retire a replacement target set while the last host was launching", async () => {
		setRolloutTarget(db, target({ hub_only: true }), "site-hub");
		const replaced = new Date(clock.ms + 30_000).toISOString();
		const launch = hub.deps.launch;
		hub.deps.launch = async (t) => {
			await launch(t);
			// An operator re-sets the same version for the whole cluster mid-pass.
			setRolloutTarget(db, target({ set_at: replaced }), "site-hub");
		};
		expect((await reconcileRolloutOnce(hub.deps)).action).toBe("launched");
		expect(readRolloutSnapshot(db).target?.set_at).toBe(replaced);
	});
});

describe("auto-rollout poller", () => {
	let db: Database;
	beforeEach(() => {
		db = freshDb();
	});

	const baseConfig = {
		enabled: true,
		scope: "hub" as const,
		repo: "bound-agents/bound",
		interval_ms: 60_000,
		hub_first: false,
	};

	const releaseResponse = (tag: string, assets: string[] = ["SHA256SUMS"], extra = {}) =>
		new Response(
			JSON.stringify({
				tag_name: tag,
				draft: false,
				prerelease: false,
				assets: assets.map((name) => ({ name })),
				...extra,
			}),
			{ status: 200, headers: { etag: `"etag-${tag}"` } },
		);

	it("targets a newer release with SHA256SUMS and skips when already up-to-date or targeted", async () => {
		const seenHeaders: Array<HeadersInit | undefined> = [];
		const etagState: { etag?: string } = {};
		const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			seenHeaders.push(init?.headers);
			return releaseResponse("v0.0.299");
		}) as unknown as typeof fetch;

		const first = await pollAutoRolloutOnce(
			{
				db,
				siteId: "site-hub",
				localVersion: "0.0.298",
				config: baseConfig,
				now: () => new Date(SET_AT),
				fetch: fakeFetch,
			},
			etagState,
		);
		expect(first).toEqual({ action: "targeted", version: "0.0.299" });
		expect(etagState.etag).toBe('"etag-v0.0.299"');
		const view = loadRolloutView(db, "site-hub");
		expect(view.target?.version).toBe("0.0.299");
		expect(view.target?.hub_only).toBe(true);

		const second = await pollAutoRolloutOnce(
			{
				db,
				siteId: "site-hub",
				localVersion: "0.0.298",
				config: baseConfig,
				now: () => new Date(SET_AT),
				fetch: fakeFetch,
			},
			etagState,
		);
		expect(second).toEqual({ action: "already-targeted", latest: "0.0.299" });
		expect((seenHeaders[1] as Record<string, string>)["If-None-Match"]).toBe('"etag-v0.0.299"');

		const upToDate = await pollAutoRolloutOnce({
			db,
			siteId: "site-hub",
			localVersion: "0.0.299",
			config: baseConfig,
			now: () => new Date(SET_AT),
			fetch: fakeFetch,
		});
		expect(upToDate).toEqual({ action: "up-to-date", latest: "0.0.299" });
	});

	it("logs and leaves rollout state unchanged until the hub explicitly trusts the fork", async () => {
		const prefix = "https://github.com/example/bound-fork/releases/download/";
		const logged: Array<{ message: string; meta?: Record<string, unknown> }> = [];
		let trust: RolloutTrust | undefined;
		const etagState: { etag?: string } = {};
		const poll = () =>
			pollAutoRolloutOnce(
				{
					db,
					siteId: "site-hub",
					localVersion: "0.0.298",
					config: { ...baseConfig, repo: "example/bound-fork", scope: "cluster" },
					getTrust: () => trust,
					now: () => new Date(SET_AT),
					fetch: (async (_url: string, init?: RequestInit) =>
						new Headers(init?.headers).has("If-None-Match")
							? new Response(null, { status: 304 })
							: releaseResponse("v0.0.299")) as unknown as typeof fetch,
					log: (message, meta) => logged.push({ message, meta }),
				},
				etagState,
			);

		const before = readRolloutSnapshot(db);
		expect(await poll()).toEqual({ action: "skipped", reason: "untrusted-target" });
		expect(readRolloutSnapshot(db)).toEqual(before);
		expect(logged).toEqual([
			{
				message: "[rollout] Auto-rollout refused to set an untrusted target",
				meta: {
					version: "0.0.299",
					repo: "example/bound-fork",
					error: expect.stringContaining("service.rollout.trusted_url_prefixes"),
				},
			},
		]);

		trust = { trusted_url_prefixes: [prefix], allow_downgrade: false };
		expect(await poll()).toEqual({ action: "targeted", version: "0.0.299" });
		expect(readRolloutSnapshot(db).target?.sha256sums_url).toBe(`${prefix}v0.0.299/SHA256SUMS`);
	});

	it("skips dev builds, 304 responses, prereleases, and incomplete releases without SHA256SUMS", async () => {
		const devRes = await pollAutoRolloutOnce({
			db,
			siteId: "site-hub",
			localVersion: "dev",
			config: baseConfig,
			now: () => new Date(SET_AT),
		});
		expect(devRes).toEqual({ action: "skipped", reason: "dev-build" });

		const notMod = await pollAutoRolloutOnce({
			db,
			siteId: "site-hub",
			localVersion: "0.0.298",
			config: baseConfig,
			now: () => new Date(SET_AT),
			fetch: (async () => new Response(null, { status: 304 })) as unknown as typeof fetch,
		});
		expect(notMod).toEqual({ action: "skipped", reason: "not-modified" });

		const pre = await pollAutoRolloutOnce({
			db,
			siteId: "site-hub",
			localVersion: "0.0.298",
			config: baseConfig,
			now: () => new Date(SET_AT),
			fetch: (async () =>
				releaseResponse("v0.0.299", ["SHA256SUMS"], {
					prerelease: true,
				})) as unknown as typeof fetch,
		});
		expect(pre).toEqual({ action: "skipped", reason: "prerelease" });

		const incomplete = await pollAutoRolloutOnce({
			db,
			siteId: "site-hub",
			localVersion: "0.0.298",
			config: baseConfig,
			now: () => new Date(SET_AT),
			fetch: (async () => releaseResponse("v0.0.299", [])) as unknown as typeof fetch,
		});
		expect(incomplete).toEqual({ action: "skipped", reason: "incomplete-assets" });
	});

	it("startAutoRolloutPoller runs one tick at a time and stops cleanly", async () => {
		const handle = startAutoRolloutPoller({
			db,
			siteId: "site-hub",
			localVersion: "0.0.298",
			config: { ...baseConfig, scope: "cluster", hub_first: true },
			now: () => new Date(SET_AT),
			fetch: (async () => releaseResponse("v0.0.299")) as unknown as typeof fetch,
		});
		expect(await handle.tick()).toEqual({ action: "targeted", version: "0.0.299" });
		const targetRow = loadRolloutView(db, "site-hub").target;
		expect(targetRow?.hub_only).toBeUndefined();
		expect(targetRow?.hub_first).toBe(true);
		handle.stop();
		expect(await handle.tick()).toBeNull();
	});
});

describe("rollout helpers", () => {
	it("builds the upgrade argv, with the host-decided signature only", () => {
		const signed = target({
			sha256sums_sig_url: "https://example.test/SHA256SUMS.sig",
			signing_public_key: "AAAA",
		});
		expect(
			upgradeArgv(signed, "/srv/bound/config", "/srv/bound/data/out.json", {
				url: "https://example.test/SHA256SUMS.sig",
				publicKey: "AAAA",
			}),
		).toEqual([
			"service",
			"upgrade",
			"--config-dir",
			"/srv/bound/config",
			"--version",
			NEW,
			"--artifact-url-template",
			"https://example.test/{tag}/{asset}",
			"--sha256sums-url",
			"https://example.test/v0.0.280/SHA256SUMS",
			"--outcome-file",
			"/srv/bound/data/out.json",
			"--sha256sums-sig-url",
			"https://example.test/SHA256SUMS.sig",
			"--signing-public-key",
			"AAAA",
		]);
		// A target's own key never reaches the argv without the host's trust decision.
		expect(upgradeArgv(signed, "/c", "/o")).not.toContain("--signing-public-key");
		expect(upgradeArgv(target(), "/c", "/o")).not.toContain("--signing-public-key");
	});

	it("hands the hook the target in its environment", () => {
		expect(rolloutHookEnv(target({ version: "v0.0.280" }), "/o.json")).toEqual({
			BOUND_ROLLOUT_VERSION: "0.0.280",
			BOUND_ROLLOUT_TAG: "v0.0.280",
			BOUND_ROLLOUT_ARTIFACT_URL_TEMPLATE: "https://example.test/{tag}/{asset}",
			BOUND_ROLLOUT_SHA256SUMS_URL: "https://example.test/v0.0.280/SHA256SUMS",
			BOUND_ROLLOUT_SHA256SUMS_SIG_URL: "",
			BOUND_ROLLOUT_SIGNING_PUBLIC_KEY: "",
			BOUND_ROLLOUT_OUTCOME_FILE: "/o.json",
		});
	});

	it("reads outcome files and the interval override", () => {
		const dir = mkdtempSync(join(tmpdir(), "rollout-outcome-"));
		try {
			const path = rolloutOutcomePath(dir);
			expect(readOutcomeFile(path)).toBeNull();
			writeFileSync(path, "not json");
			expect(readOutcomeFile(path)?.malformed).toBe(true);
			writeFileSync(path, JSON.stringify({ version: NEW, ok: false, error: "x" }));
			expect(readOutcomeFile(path)).toEqual({
				version: NEW,
				ok: false,
				error: "x",
				finished_at: "",
			});
		} finally {
			cleanupTmpDirSync(dir);
		}
		expect(rolloutIntervalMs({})).toBe(60_000);
		expect(rolloutIntervalMs({ BOUND_ROLLOUT_INTERVAL_MS: "5000" })).toBe(5000);
		expect(rolloutIntervalMs({ BOUND_ROLLOUT_INTERVAL_MS: "-1" })).toBe(60_000);
	});

	it("runs one pass at a time and stops cleanly", async () => {
		const db = freshDb();
		const handle = startRolloutReconciler(
			{
				db,
				siteId: "site-a",
				hostName: "a",
				localVersion: OLD,
				now: () => new Date(),
				launch: async () => {},
				readOutcome: () => null,
				clearOutcome: () => {},
			},
			60_000,
		);
		expect(await handle.tick()).toEqual({ action: "idle" });
		handle.stop();
		expect(await handle.tick()).toBeNull();

		// When a reconciler pass throws, it logs the error and returns null without stopping future passes.
		const logged: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
		const broken = startRolloutReconciler(
			{
				db: new SqliteDatabase(":memory:"), // schema not applied -> query throws
				siteId: "site-a",
				hostName: "a",
				localVersion: OLD,
				now: () => new Date(),
				launch: async () => {},
				readOutcome: () => null,
				clearOutcome: () => {},
				log: (msg, meta) => logged.push({ msg, meta }),
			},
			60_000,
		);
		expect(await broken.tick()).toBeNull();
		expect(logged).toHaveLength(1);
		expect(logged[0]?.msg).toContain("Reconciler pass failed");
		broken.stop();
	});

	it("createRolloutLauncher runs BOUND_ROLLOUT_HOOK, surfaces failures, and refuses source runs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rollout-launcher-"));
		const trust = { trusted_url_prefixes: ["https://example.test/"], allow_downgrade: false };
		let currentTrust: typeof trust | undefined;
		try {
			const markerFile = join(dir, "hook-ran.txt");
			const okHook =
				process.platform === "win32"
					? `echo %BOUND_ROLLOUT_VERSION%> "${markerFile}"`
					: `printf "%s" "$BOUND_ROLLOUT_VERSION" > "${markerFile}"`;
			const launcher = createRolloutLauncher({
				configDir: dir,
				dataDir: dir,
				execPath: "/usr/local/bin/bound",
				main: "/$bunfs/root/bound",
				env: { ...process.env, BOUND_ROLLOUT_HOOK: okHook },
				platform: process.platform,
				localVersion: OLD,
				getTrust: () => currentTrust,
			});
			await expect(launcher(target())).rejects.toThrow("untrusted artifact location");
			expect(await Bun.file(markerFile).exists()).toBe(false);
			currentTrust = trust;
			await launcher(target());
			expect((await Bun.file(markerFile).text()).trim()).toBe(NEW);

			const failLauncher = createRolloutLauncher({
				configDir: dir,
				dataDir: dir,
				execPath: "/usr/local/bin/bound",
				main: "/$bunfs/root/bound",
				env: {
					...process.env,
					BOUND_ROLLOUT_HOOK:
						process.platform === "win32"
							? "echo hook-failed 1>&2 & exit /b 2"
							: "echo hook-failed >&2; exit 2",
				},
				platform: process.platform,
				localVersion: OLD,
				getTrust: () => trust,
			});
			await expect(failLauncher(target())).rejects.toThrow("BOUND_ROLLOUT_HOOK exited 2");

			const sourceLauncher = createRolloutLauncher({
				configDir: dir,
				dataDir: dir,
				execPath: process.execPath,
				main: join(dir, "bound.ts"),
				env: {},
				platform: process.platform,
				localVersion: OLD,
				getTrust: () => trust,
			});
			await expect(sourceLauncher(target())).rejects.toThrow("runs bound from source");
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("createRolloutLauncher refuses an untrusted target before the hook or upgrade runs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rollout-trust-"));
		try {
			const markerFile = join(dir, "hook-ran.txt");
			const hook =
				process.platform === "win32" ? `echo ran> "${markerFile}"` : `printf ran > "${markerFile}"`;
			const launch = (trust?: RolloutTrust) =>
				createRolloutLauncher({
					configDir: dir,
					dataDir: dir,
					execPath: "/usr/local/bin/bound",
					main: "/$bunfs/root/bound",
					env: { ...process.env, BOUND_ROLLOUT_HOOK: hook },
					platform: process.platform,
					localVersion: OLD,
					getTrust: () => trust,
				});
			// Default trust: only the official GitHub release.
			await expect(launch()(target())).rejects.toThrow("untrusted artifact location");
			// A downgrade below the running version.
			const official = {
				version: "0.0.278",
				artifact_url_template:
					"https://github.com/bound-agents/bound/releases/download/{tag}/{asset}",
				sha256sums_url:
					"https://github.com/bound-agents/bound/releases/download/v0.0.278/SHA256SUMS",
				set_at: SET_AT,
			};
			await expect(launch()(official)).rejects.toThrow("older than this host");
			// A target-supplied signing key the host does not hold.
			await expect(
				launch({ trusted_url_prefixes: ["https://example.test/"], allow_downgrade: false })(
					target({
						sha256sums_sig_url: "https://example.test/SHA256SUMS.sig",
						signing_public_key: "AAAA",
					}),
				),
			).rejects.toThrow("signing key");
			expect(await Bun.file(markerFile).exists()).toBe(false);

			// The host key is enforced and handed to the hook even when the target names none.
			const envFile = join(dir, "hook-env.txt");
			const envHook =
				process.platform === "win32"
					? `echo %BOUND_ROLLOUT_SIGNING_PUBLIC_KEY% %BOUND_ROLLOUT_SHA256SUMS_SIG_URL%> "${envFile}"`
					: `printf "%s %s" "$BOUND_ROLLOUT_SIGNING_PUBLIC_KEY" "$BOUND_ROLLOUT_SHA256SUMS_SIG_URL" > "${envFile}"`;
			await createRolloutLauncher({
				configDir: dir,
				dataDir: dir,
				execPath: "/usr/local/bin/bound",
				main: "/$bunfs/root/bound",
				env: { ...process.env, BOUND_ROLLOUT_HOOK: envHook },
				platform: process.platform,
				localVersion: OLD,
				getTrust: () => ({
					trusted_url_prefixes: [],
					signing_public_key: "HOSTKEY",
					allow_downgrade: false,
				}),
			})({
				...official,
				version: NEW,
				sha256sums_url: official.sha256sums_url.replace("0.0.278", NEW),
			});
			expect((await Bun.file(envFile).text()).trim()).toBe(
				`HOSTKEY https://github.com/bound-agents/bound/releases/download/v${NEW}/SHA256SUMS.sig`,
			);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("rolloutHookSpawnArgs hands cmd.exe the hook verbatim inside one outer quote pair", () => {
		// Regression: Bun's default Windows quoting rewrote inner quotes as \" and cmd.exe
		// failed with "The filename, directory name, or volume label syntax is incorrect".
		const hook = 'echo %BOUND_ROLLOUT_VERSION%> "C:\\Temp dir\\hook-ran.txt"';
		expect(rolloutHookSpawnArgs("win32", hook)).toEqual({
			cmd: ["cmd.exe", "/d", "/s", "/c", `"${hook}"`],
			windowsVerbatimArguments: true,
		});
		expect(rolloutHookSpawnArgs("linux", hook)).toEqual({
			cmd: ["/bin/sh", "-c", hook],
			windowsVerbatimArguments: false,
		});
	});
});
