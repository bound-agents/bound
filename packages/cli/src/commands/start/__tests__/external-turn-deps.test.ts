/**
 * Piece 13 step 9 S5w: the host wiring a later external-turn caller (S5e tasks, S5f aux
 * runs, S5g message turns) reads. Nothing in production reads it yet.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	EXTERNAL_WAKE_MIN_VERSION,
	type ExternalWakeUnstartedProbe,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createExternalTurnDeps, type ExternalTurnForward } from "../external-turn-deps.js";
import { initServer } from "../server.js";

const SELF = "site-self";
const ROUTE = "site-route";
const HUB = "site-hub";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function freshDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	const now = new Date().toISOString();
	for (const [id, name] of [
		[SELF, "self"],
		[ROUTE, "route"],
		[HUB, "hub"],
	] as const) {
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, '9.9.9', '[]', 1, ?, ?, 0)",
			[id, name, now, now],
		);
	}
	return db;
}

function recordingForward(wake = "void") {
	const calls: Array<{ threadId: string; scope: unknown }> = [];
	const forward: ExternalTurnForward = async (threadId, _boundary, scope) => {
		calls.push({ threadId, scope });
		return [{ site_id: scope.targetSiteId, status: "answered", run_stopped: true, wake } as never];
	};
	return { calls, forward };
}

const TARGET = { threadId: "t1", routeSiteId: ROUTE, wakeId: "w1" };

const dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
});
function db(): Database {
	const d = freshDb();
	dbs.push(d);
	return d;
}

describe("createExternalTurnDeps", () => {
	it("before the forwarder is attached, a stop is unconfirmed and the probe has no answer, nothing forwarded", async () => {
		const deps = createExternalTurnDeps({ db: db(), siteId: SELF, hubSiteId: undefined });
		const run = deps.forRun({});
		expect(await run.requestStop(TARGET)).toBe(false);
		expect(await run.probe(TARGET)).toBeNull();
		expect(deps.unstartedProbe).toBeNull();
	});

	it("once attached, a stop and a probe go to the wake's route host only, with its wake_id", async () => {
		const deps = createExternalTurnDeps({ db: db(), siteId: SELF, hubSiteId: undefined });
		const { calls, forward } = recordingForward("running");
		deps.attachForwarder(forward);
		const run = deps.forRun({});
		expect(await run.requestStop(TARGET)).toBe(true);
		expect(await run.probe(TARGET)).toBe("running");
		expect(calls).toEqual([
			{ threadId: "t1", scope: { wakeId: "w1", targetSiteId: ROUTE } },
			{ threadId: "t1", scope: { wakeId: "w1", targetSiteId: ROUTE, onlyIfUnstarted: true } },
		]);
	});

	it("a second forwarder is refused: one forwarder per process", () => {
		const deps = createExternalTurnDeps({ db: db(), siteId: SELF, hubSiteId: undefined });
		deps.attachForwarder(recordingForward().forward);
		expect(() => deps.attachForwarder(recordingForward().forward)).toThrow();
	});

	it("after close, nothing is forwarded, nothing is admitted, and every run is released", async () => {
		const deps = createExternalTurnDeps({
			db: db(),
			siteId: SELF,
			hubSiteId: undefined,
			minVersion: "0.0.1",
		});
		const { calls, forward } = recordingForward();
		deps.attachForwarder(forward);
		const before = deps.forRun({});
		expect(before.releaseSignal.aborted).toBe(false);
		expect(deps.admits()).toBe(true);
		deps.close();
		deps.close();
		expect(before.releaseSignal.aborted).toBe(true);
		const after = deps.forRun({});
		expect(after.releaseSignal.aborted).toBe(true);
		expect(await before.requestStop(TARGET)).toBe(false);
		expect(await after.probe(TARGET)).toBeNull();
		expect(calls).toEqual([]);
		expect(deps.admits()).toBe(false);
	});

	it("each run gets its own route watch, and the caller's release and stop pass through", () => {
		const deps = createExternalTurnDeps({ db: db(), siteId: SELF, hubSiteId: undefined });
		const release = new AbortController();
		const stop = new AbortController();
		const a = deps.forRun({ releaseSignal: release.signal, stopSignal: stop.signal });
		const b = deps.forRun({});
		expect(a.routeWatch).not.toBe(b.routeWatch);
		expect(a.stopSignal).toBe(stop.signal);
		expect(b.stopSignal).toBeUndefined();
		expect(a.releaseSignal.aborted).toBe(false);
		release.abort();
		expect(a.releaseSignal.aborted).toBe(true);
		expect(b.releaseSignal.aborted).toBe(false);
	});

	it("the gate names the hub on a spoke and none on the hub itself or without one", () => {
		const d = db();
		expect(createExternalTurnDeps({ db: d, siteId: SELF, hubSiteId: HUB }).gate).toEqual({
			hubSiteId: HUB,
		});
		expect(createExternalTurnDeps({ db: d, siteId: HUB, hubSiteId: HUB }).gate).toEqual({
			hubSiteId: null,
		});
		expect(createExternalTurnDeps({ db: d, siteId: SELF, hubSiteId: undefined }).gate).toEqual({
			hubSiteId: null,
		});
	});

	it("with the shipped minimum (0.0.399) an attached holder admits, and the path needs both hosts at it", () => {
		expect(EXTERNAL_WAKE_MIN_VERSION).toBe("0.0.399");
		const d = db();
		const deps = createExternalTurnDeps({ db: d, siteId: SELF, hubSiteId: HUB });
		expect(deps.gate).toEqual({ hubSiteId: HUB });
		expect(deps.admits()).toBe(false);
		expect(deps.pathSupported(ROUTE)).toBe(false);
		deps.attachForwarder(recordingForward().forward);
		expect(deps.admits()).toBe(true);
		expect(deps.pathSupported(ROUTE)).toBe(true);
		d.run("UPDATE hosts SET version = '0.0.398' WHERE site_id = ?", [ROUTE]);
		expect(deps.pathSupported(ROUTE)).toBe(false);
		d.run("UPDATE hosts SET version = '0.0.399' WHERE site_id = ?", [ROUTE]);
		d.run("UPDATE hosts SET version = '0.0.398' WHERE site_id = ?", [HUB]);
		expect(deps.pathSupported(ROUTE)).toBe(false);
		d.run("UPDATE hosts SET version = '0.0.400' WHERE site_id = ?", [HUB]);
		expect(deps.pathSupported(ROUTE)).toBe(true);
	});

	it("an injected null minimum admits nothing and supports no path", () => {
		const deps = createExternalTurnDeps({
			db: db(),
			siteId: SELF,
			hubSiteId: HUB,
			minVersion: null,
		});
		deps.attachForwarder(recordingForward().forward);
		expect(deps.admits()).toBe(false);
		expect(deps.pathSupported(ROUTE)).toBe(false);
	});

	it("an injected minimum is carried on the gate", () => {
		const injected = createExternalTurnDeps({
			db: db(),
			siteId: SELF,
			hubSiteId: HUB,
			minVersion: "0.0.1",
		});
		expect(injected.pathSupported(ROUTE)).toBe(false);
		injected.attachForwarder(recordingForward().forward);
		expect(injected.pathSupported(ROUTE)).toBe(true);
		expect(injected.gate).toEqual({ hubSiteId: HUB, minVersion: "0.0.1" });
	});

	it("with an injected minimum, nothing is admitted before the forwarder is attached", () => {
		const deps = createExternalTurnDeps({
			db: db(),
			siteId: SELF,
			hubSiteId: undefined,
			minVersion: "0.0.1",
		});
		expect(deps.admits()).toBe(false);
		deps.attachForwarder(recordingForward().forward);
		expect(deps.admits()).toBe(true);
	});

	it("drain releases every run, past and future, admits nothing, never stops, and keeps stops working until close", async () => {
		const deps = createExternalTurnDeps({
			db: db(),
			siteId: SELF,
			hubSiteId: undefined,
			minVersion: "0.0.1",
		});
		const { calls, forward } = recordingForward("running");
		deps.attachForwarder(forward);
		const stop = new AbortController();
		const before = deps.forRun({ stopSignal: stop.signal });
		expect(deps.admits()).toBe(true);
		expect(deps.pathSupported(ROUTE)).toBe(true);
		deps.drain();
		deps.drain();
		expect(before.releaseSignal.aborted).toBe(true);
		expect(before.stopSignal?.aborted).toBe(false);
		expect(deps.forRun({}).releaseSignal.aborted).toBe(true);
		expect(deps.admits()).toBe(false);
		expect(deps.pathSupported(ROUTE)).toBe(false);
		expect(await before.requestStop(TARGET)).toBe(true);
		expect(await before.probe(TARGET)).toBe("running");
		expect(calls).toHaveLength(2);
		deps.close();
		expect(await before.requestStop(TARGET)).toBe(false);
		expect(calls).toHaveLength(2);
	});
});

describe("initServer builds the holder once and shares the sweep's probe", () => {
	let result: Awaited<ReturnType<typeof initServer>> | null = null;
	afterEach(async () => {
		result?.stopScanIntervals();
		result?.stopLeaderElections();
		result?.handleMessageTracker.stopWatchdog?.();
		await result?.webServer?.stop();
		result = null;
	});

	it("the sweep's probe is the holder's, and stopping the server closes the holder", async () => {
		const d = db();
		d.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [SELF]);
		const probes: Array<ExternalWakeUnstartedProbe | null> = [];
		const relayProcessor = {
			setAgentLoopFactory() {},
			setThreadExecutor() {},
			setWsRegistry() {},
			setPlatformMcpRegistry() {},
			setExternalWakeUnstartedProbe(probe: ExternalWakeUnstartedProbe | null) {
				probes.push(probe);
			},
		};
		result = await initServer({
			appContext: {
				db: d,
				config: {
					modelBackends: { backends: [], default: "m" },
					allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
				},
				optionalConfig: {},
				eventBus: new TypedEventEmitter(),
				logger,
				siteId: SELF,
				hostName: "self",
			},
			modelRouter: {
				getDefaultId: () => "m",
				getCacheTtl: () => undefined,
				getCacheWarmConfig: () => undefined,
				listBackends: () => [],
			},
			agentLoopFactory: () => ({ run: async () => ({}) }),
			hubSiteId: undefined,
			clusterFsObj: null,
			relayProcessor,
			oauthMcpBridge: null,
			getMcpAppAccessToken: null,
			ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
		} as never);
		const deps = result.externalTurnDeps;
		expect(deps).toBeDefined();
		expect(probes).toHaveLength(1);
		expect(probes[0]).not.toBeNull();
		expect(probes[0]).toBe(deps?.unstartedProbe ?? null);
		expect(deps?.admits()).toBe(true);
		const run = deps?.forRun({});
		expect(run?.releaseSignal.aborted).toBe(false);
		result.stopScanIntervals();
		expect(run?.releaseSignal.aborted).toBe(true);
	});

	it("stopping the server closes the holder even when the web server failed to start", async () => {
		const blocker = Bun.serve({ port: 0, hostname: "localhost", fetch: () => new Response("") });
		try {
			const d = db();
			d.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [SELF]);
			const probes: Array<ExternalWakeUnstartedProbe | null> = [];
			result = await initServer({
				appContext: {
					db: d,
					config: {
						modelBackends: { backends: [], default: "m" },
						allowlist: {
							default_web_user: "operator",
							users: { operator: { display_name: "Op" } },
						},
					},
					optionalConfig: {},
					eventBus: new TypedEventEmitter(),
					logger,
					siteId: SELF,
					hostName: "self",
				},
				modelRouter: {
					getDefaultId: () => "m",
					getCacheTtl: () => undefined,
					getCacheWarmConfig: () => undefined,
					listBackends: () => [],
				},
				agentLoopFactory: () => ({ run: async () => ({}) }),
				hubSiteId: undefined,
				clusterFsObj: null,
				relayProcessor: {
					setAgentLoopFactory() {},
					setThreadExecutor() {},
					setWsRegistry() {},
					setPlatformMcpRegistry() {},
					setExternalWakeUnstartedProbe(probe: ExternalWakeUnstartedProbe | null) {
						probes.push(probe);
					},
				},
				oauthMcpBridge: null,
				getMcpAppAccessToken: null,
				ports: {
					webPort: blocker.port,
					syncPort: 0,
					webHost: "localhost",
					syncHost: "localhost",
				},
			} as never);
			expect(probes).toEqual([]);
			const run = result.externalTurnDeps?.forRun({});
			expect(run?.releaseSignal.aborted).toBe(false);
			result.stopScanIntervals();
			expect(run?.releaseSignal.aborted).toBe(true);
		} finally {
			blocker.stop(true);
		}
	});
});
