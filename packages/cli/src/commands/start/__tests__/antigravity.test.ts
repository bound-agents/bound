/**
 * Antigravity host wiring (2026-12-29-antigravity-external-turns.md R-ET57,
 * R-ET61, R-ET67–R-ET69). Nothing here is wired into a live host yet.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import type { AgyLoginGuestHost } from "@bound/agent";
import {
	ANTIGRAVITY_LOGIN_CREDENTIAL_ID,
	applySchema,
	EXTERNAL_WAKE_MIN_VERSION,
	findCredentialById,
	sealAntigravityLogin,
} from "@bound/core";
import type { UnkernelExecResult } from "@bound/sandbox";
import { createLogger, DEFAULT_FAILOVER_THRESHOLD_MS, TypedEventEmitter } from "@bound/shared";
import { type AntigravityServiceDeps, initAntigravityService } from "../antigravity";

const SITE = "site-a";
const KEY = { keyId: `vk_${"a".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const vaultKeyRing = {
	getKey: (id: string) => (id === KEY.keyId ? KEY.key : null),
	activeSealingKey: () => KEY,
};
const ok = (stdout = ""): UnkernelExecResult => ({
	stdout,
	stderr: "",
	exitCode: 0,
	timedOut: false,
	aborted: false,
});

let stops: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const stop of stops) await stop();
	stops = [];
});

function setup(overrides: Partial<AntigravityServiceDeps> = {}) {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at, work_spool_capable, credentials_capable, task_row_keys_capable) VALUES (?, 'a', ?, 1, 1, 1)",
		[SITE, new Date().toISOString()],
	);
	const eventBus = new TypedEventEmitter();
	const calls: string[] = [];
	const guest: AgyLoginGuestHost = {
		layerPaths: (runId) => ({ upper: `/data/agy-layers/${runId}/upper` }) as never,
		exec: async (command) => {
			calls.push(command.split("\n")[0] ?? command);
			return ok();
		},
		startHarness: async () => {
			throw new Error("not in this test");
		},
		endNamespace: async () => {},
		stopAll: async () => {
			calls.push("stopAll");
		},
	};
	const elections: { platform: string; candidate: boolean; threshold: number }[] = [];
	const deps: AntigravityServiceDeps = {
		appContext: { db, siteId: SITE, eventBus, logger: createLogger("@bound/cli", "test") },
		guest,
		vaultKeyRing,
		isCandidate: () => true,
		waitForOpenTurns: async () => {},
		openPrompts: () => 0,
		restartGuest: async () => {},
		readUsage: async () => "{}",
		models: () => [],
		quotaInUse: () => false,
		reportRateLimited: () => {},
		verifyBinary: async () => {
			calls.push("verify");
			return { available: true };
		},
		...overrides,
	};
	const result = initAntigravityService({
		...deps,
		createElection:
			"createElection" in overrides
				? overrides.createElection
				: (service, config, options) => {
						elections.push({
							platform: service.platform,
							candidate: options.isCandidate?.() ?? true,
							threshold: config.failover_threshold_ms,
						});
						return {
							start: async () => {},
							stop: () => {},
							isLeader: () => false,
							failoverThresholdMs: config.failover_threshold_ms,
						};
					},
	});
	stops.push(() => result.stop());
	return { db, eventBus, calls, elections, result };
}

describe("initAntigravityService", () => {
	it("opens the external-wake gate at 0.0.399, the first release with every route-host piece", () => {
		expect(EXTERNAL_WAKE_MIN_VERSION).toBe("0.0.399");
	});

	it("joins the `antigravity` election with the default threshold and the given candidacy (R-ET57)", async () => {
		let candidate = false;
		const s = setup({ isCandidate: () => candidate });
		await s.result.start();
		expect(s.elections).toEqual([
			{ platform: "antigravity", candidate: false, threshold: DEFAULT_FAILOVER_THRESHOLD_MS },
		]);
		candidate = true;
	});

	it("names the leader from the election seat", async () => {
		const s = setup();
		await s.result.start();
		const deps = s.result.oauthDeps;
		expect(deps.siteId).toBe(SITE);
		expect(deps.leaderSiteId()).toBeNull();
		s.db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('platform_leader:antigravity', 'site-b', ?, 0)",
			[new Date().toISOString()],
		);
		expect(deps.leaderSiteId()).toBe("site-b");
	});

	it("reads the sealed login and signs out by tombstoning it and sweeping (R-ET69)", async () => {
		const s = setup();
		await s.result.start();
		expect(s.result.oauthDeps.isSignedIn()).toBe(false);
		sealAntigravityLogin(s.db, SITE, "bundle", KEY);
		expect(s.result.oauthDeps.isSignedIn()).toBe(true);
		s.calls.length = 0;
		await s.result.oauthDeps.signOut();
		expect(findCredentialById(s.db, ANTIGRAVITY_LOGIN_CREDENTIAL_ID)?.deleted).toBe(1);
		expect(s.result.oauthDeps.isSignedIn()).toBe(false);
		expect(s.calls[0]).toBe("stopAll");
		expect(s.calls.some((c) => c.includes("/data/agy-layers"))).toBe(true);
	});

	it("sweeps on a tombstone that arrives by sync, even as a non-candidate (R-ET69)", async () => {
		const s = setup({ isCandidate: () => false });
		sealAntigravityLogin(s.db, "peer", "bundle", KEY);
		await s.result.start();
		s.calls.length = 0;
		s.db.run("UPDATE credentials SET deleted = 1 WHERE id = ?", [ANTIGRAVITY_LOGIN_CREDENTIAL_ID]);
		s.eventBus.emit("changelog:written", { hlc: "h", tableName: "credentials", siteId: "peer" });
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(s.calls[0]).toBe("stopAll");
	});

	it("with the real election, a sole candidate claims the seat, checks the binary, and stop() clears its work", async () => {
		const s = setup({ createElection: undefined });
		await s.result.start();
		expect(s.result.oauthDeps.leaderSiteId()).toBe(SITE);
		expect(s.calls).toContain("verify");
		expect(s.result.service.isLeader).toBe(true);
		await s.result.stop();
		expect(s.result.service.isLeader).toBe(false);
		expect(s.calls).toContain("stopAll");
	});
});
