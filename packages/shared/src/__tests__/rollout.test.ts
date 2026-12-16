import { describe, expect, it } from "bun:test";
import {
	bareVersion,
	canaryOrder,
	compareSemver,
	computeRolloutView,
	evaluateRolloutStep,
	expandArtifactUrl,
	isDevVersion,
	isHostEligibleForRollout,
	isRolloutComplete,
	isRolloutHaltStale,
	parseHostSupervisor,
	parseRolloutRecord,
	type ReleaseTarget,
	type RolloutHost,
	releaseTargetSchema,
	serializeHostSupervisor,
	versionsMatch,
} from "../rollout";

const SET_AT = "2026-12-04T10:00:00.000Z";
const AFTER = "2026-12-04T10:05:00.000Z";
const BEFORE = "2026-12-04T09:00:00.000Z";

function target(overrides: Partial<ReleaseTarget> = {}): ReleaseTarget {
	return {
		version: "0.0.280",
		artifact_url_template: "https://example.test/{tag}/{asset}",
		sha256sums_url: "https://example.test/v0.0.280/SHA256SUMS",
		set_at: SET_AT,
		...overrides,
	};
}

const hosts: RolloutHost[] = [
	{ site_id: "site-c", host_name: "spoke-c", version: "0.0.279", online_at: BEFORE },
	{ site_id: "site-hub", host_name: "hub", version: "0.0.279", online_at: BEFORE },
	{ site_id: "site-a", host_name: "spoke-a", version: "0.0.279", online_at: BEFORE },
];

describe("canaryOrder", () => {
	it("orders spokes lexically by site_id, then the hub", () => {
		expect(canaryOrder(hosts, "site-hub").map((h) => h.site_id)).toEqual([
			"site-a",
			"site-c",
			"site-hub",
		]);
	});

	it("puts the hub first when hub_first", () => {
		expect(canaryOrder(hosts, "site-hub", true).map((h) => h.site_id)).toEqual([
			"site-hub",
			"site-a",
			"site-c",
		]);
	});

	it("orders every host as a spoke when the hub is unknown", () => {
		expect(canaryOrder(hosts, null).map((h) => h.site_id)).toEqual([
			"site-a",
			"site-c",
			"site-hub",
		]);
	});
});

describe("evaluateRolloutStep", () => {
	const base = {
		halt: null,
		statuses: [],
		hosts,
		hubSiteId: "site-hub",
		localVersion: "0.0.279",
	};
	const upgradedA = [
		{ site_id: "site-a", version: "0.0.280", state: "upgraded" as const, at: AFTER },
	];

	it("lets the first canary go and holds the rest", () => {
		expect(evaluateRolloutStep({ ...base, target: target(), siteId: "site-a" })).toEqual({
			eligible: true,
		});
		expect(evaluateRolloutStep({ ...base, target: target(), siteId: "site-c" })).toEqual({
			eligible: false,
			reason: "waiting",
			waitingOn: "site-a",
		});
	});

	it("requires a matching host version and a fresh acknowledgement, not a fresh boot", () => {
		const next = {
			...base,
			target: target(),
			siteId: "site-c",
			hosts: hosts.map((h) => (h.site_id === "site-a" ? { ...h, version: "v0.0.280" } : h)),
		};
		expect(evaluateRolloutStep({ ...next, statuses: upgradedA })).toEqual({ eligible: true });
		for (const input of [
			{ ...next, hosts, statuses: upgradedA },
			{ ...next, statuses: upgradedA.map((s) => ({ ...s, at: BEFORE })) },
			{ ...next, statuses: upgradedA.map((s) => ({ ...s, at: "invalid" })) },
		]) {
			expect(evaluateRolloutStep(input)).toEqual({
				eligible: false,
				reason: "waiting",
				waitingOn: "site-a",
			});
			expect(computeRolloutView(input).hosts[0]?.state).toBe("pending");
			expect(computeRolloutView(input).hosts[1]?.waitingOn).toBe("site-a");
		}
	});

	it("holds the next host while the prior host runs the target but has not reported upgraded", () => {
		const fresh = hosts.map((h) =>
			h.site_id === "site-a" ? { ...h, version: "0.0.280", online_at: AFTER } : h,
		);
		const waiting = { eligible: false, reason: "waiting", waitingOn: "site-a" };
		// New daemon booted, stability watch still running.
		for (const statuses of [
			[],
			[{ site_id: "site-a", version: "0.0.280", state: "upgrading" as const, at: AFTER }],
			[{ site_id: "site-a", version: "0.0.279", state: "upgraded" as const, at: AFTER }],
		]) {
			expect(
				evaluateRolloutStep({
					...base,
					statuses,
					hosts: fresh,
					target: target(),
					siteId: "site-c",
				}),
			).toEqual(waiting);
		}
	});

	it("refuses under a halt, without a target, and once upgraded", () => {
		const halt = {
			site_id: "site-a",
			host_name: "spoke-a",
			version: "0.0.280",
			error: "boom",
			halted_at: AFTER,
		};
		expect(evaluateRolloutStep({ ...base, halt, target: target(), siteId: "site-a" })).toEqual({
			eligible: false,
			reason: "halted",
		});
		expect(evaluateRolloutStep({ ...base, target: null, siteId: "site-a" }).eligible).toBe(false);
		expect(
			evaluateRolloutStep({ ...base, localVersion: "0.0.280", target: target(), siteId: "site-a" }),
		).toEqual({ eligible: false, reason: "already-upgraded" });
	});

	it("reports an unknown host", () => {
		expect(evaluateRolloutStep({ ...base, target: target(), siteId: "site-z" })).toEqual({
			eligible: false,
			reason: "unknown-host",
		});
	});

	it("gates spokes behind the hub under hub_first", () => {
		const t = target({ hub_first: true });
		expect(evaluateRolloutStep({ ...base, target: t, siteId: "site-a" })).toEqual({
			eligible: false,
			reason: "waiting",
			waitingOn: "site-hub",
		});
		expect(evaluateRolloutStep({ ...base, target: t, siteId: "site-hub" }).eligible).toBe(true);
	});

	it("skips dev builds and does not block later hosts on them", () => {
		const mixedHosts: RolloutHost[] = [
			{ site_id: "site-a", host_name: "spoke-a", version: "dev", online_at: BEFORE },
			{ site_id: "site-c", host_name: "spoke-c", version: "0.0.279", online_at: BEFORE },
			{ site_id: "site-hub", host_name: "hub", version: "0.0.279", online_at: BEFORE },
		];
		expect(
			evaluateRolloutStep({
				...base,
				hosts: mixedHosts,
				localVersion: "dev",
				target: target(),
				siteId: "site-a",
			}),
		).toEqual({ eligible: false, reason: "skipped" });
		expect(
			evaluateRolloutStep({ ...base, hosts: mixedHosts, target: target(), siteId: "site-c" }),
		).toEqual({ eligible: true });
	});

	it("does not start spokes when a hub-first target has no known hub row", () => {
		for (const hubSiteId of [null, "not-synced-yet"]) {
			const input = { ...base, hubSiteId, target: target({ hub_first: true }), siteId: "site-a" };
			expect(evaluateRolloutStep(input)).toEqual({
				eligible: false,
				reason: "waiting",
				...(hubSiteId !== null && { waitingOn: hubSiteId }),
			});
			expect(computeRolloutView(input).hosts[0]?.waitingOn).toBe(hubSiteId ?? undefined);
		}
	});

	it("trusts the running version over a stale dev row when evaluating the local host", () => {
		const staleDev = hosts.map((h) => (h.site_id === "site-a" ? { ...h, version: "dev" } : h));
		expect(
			evaluateRolloutStep({ ...base, hosts: staleDev, target: target(), siteId: "site-a" }),
		).toEqual({
			eligible: true,
		});
		expect(
			evaluateRolloutStep({ ...base, localVersion: "dev", target: target(), siteId: "site-a" }),
		).toEqual({
			eligible: false,
			reason: "skipped",
		});
	});

	it("does not skip a release host based on a dev opt-out", () => {
		const input = {
			...base,
			devMode: true,
			target: target(),
			statuses: upgradedA.map((s) => ({ ...s, state: "skipped" as const })),
		};
		expect(evaluateRolloutStep({ ...input, siteId: "site-c" })).toEqual({
			eligible: false,
			reason: "waiting",
			waitingOn: "site-a",
		});
		expect(computeRolloutView(input).hosts[0]?.state).toBe("pending");
	});

	it("skips all spokes and lets the hub upgrade immediately under hub_only", () => {
		const t = target({ hub_only: true });
		expect(evaluateRolloutStep({ ...base, target: t, siteId: "site-a" })).toEqual({
			eligible: false,
			reason: "skipped",
		});
		expect(evaluateRolloutStep({ ...base, target: t, siteId: "site-hub" })).toEqual({
			eligible: true,
		});
		expect(
			evaluateRolloutStep({ ...base, hubSiteId: null, target: t, siteId: "site-hub" }),
		).toEqual({ eligible: false, reason: "skipped" });
	});
});

describe("computeRolloutView", () => {
	it("marks upgraded, upgrading, halted, and pending hosts in canary order", () => {
		const view = computeRolloutView({
			target: target(),
			halt: {
				site_id: "site-c",
				host_name: "spoke-c",
				version: "0.0.280",
				error: "preflight failed",
				halted_at: AFTER,
			},
			statuses: [
				{ site_id: "site-a", version: "0.0.280", state: "upgraded", at: AFTER },
				{ site_id: "site-hub", version: "0.0.280", state: "upgrading", at: AFTER },
			],
			hosts: hosts.map((h) => (h.site_id === "site-a" ? { ...h, version: "0.0.280" } : h)),
			hubSiteId: "site-hub",
		});
		expect(view.hosts.map((h) => [h.site_id, h.state, h.is_hub])).toEqual([
			["site-a", "upgraded", false],
			["site-c", "halted", false],
			["site-hub", "upgrading", true],
		]);
		expect(view.hosts[1]?.error).toBe("preflight failed");
	});

	it("marks dev hosts and non-hub hosts on hub_only targets as skipped", () => {
		const devHosts: RolloutHost[] = [
			{ site_id: "site-a", host_name: "spoke-a", version: "dev", online_at: BEFORE },
			{ site_id: "site-c", host_name: "spoke-c", version: "0.0.279", online_at: BEFORE },
			{ site_id: "site-hub", host_name: "hub", version: "0.0.279", online_at: BEFORE },
		];
		const clusterView = computeRolloutView({
			target: target(),
			halt: null,
			statuses: [],
			hosts: devHosts,
			hubSiteId: "site-hub",
		});
		expect(clusterView.hosts.map((h) => [h.site_id, h.state])).toEqual([
			["site-a", "skipped"],
			["site-c", "pending"],
			["site-hub", "pending"],
		]);

		const hubOnlyView = computeRolloutView({
			target: target({ hub_only: true }),
			halt: null,
			statuses: [],
			hosts: devHosts,
			hubSiteId: "site-hub",
		});
		expect(hubOnlyView.hosts.map((h) => [h.site_id, h.state])).toEqual([
			["site-a", "skipped"],
			["site-c", "skipped"],
			["site-hub", "pending"],
		]);
	});

	it("ignores stale halts in both view and gate (upgraded host, version mismatch, predating set_at, or no target)", () => {
		const baseHalt = {
			site_id: "site-a",
			host_name: "spoke-a",
			version: "0.0.280",
			error: "timed out",
			halted_at: AFTER,
		};
		expect(isRolloutHaltStale(baseHalt, target(), [])).toBe(false);
		expect(isRolloutHaltStale(baseHalt, null, [])).toBe(true);
		expect(isRolloutHaltStale({ ...baseHalt, version: "0.0.279" }, target(), [])).toBe(true);
		expect(isRolloutHaltStale({ ...baseHalt, halted_at: BEFORE }, target(), [])).toBe(true);
		expect(
			isRolloutHaltStale(baseHalt, target(), [
				{ site_id: "site-a", version: "0.0.280", state: "upgraded", at: AFTER },
			]),
		).toBe(true);

		const upgradedHosts = hosts.map((h) =>
			h.site_id === "site-a" ? { ...h, version: "0.0.280", online_at: AFTER } : h,
		);
		const statuses = [
			{ site_id: "site-a", version: "0.0.280", state: "upgraded" as const, at: AFTER },
		];
		const view = computeRolloutView({
			target: target(),
			halt: baseHalt,
			statuses,
			hosts: upgradedHosts,
			hubSiteId: "site-hub",
		});
		expect(view.halt).toBeNull();
		expect(view.hosts.map((h) => [h.site_id, h.state])).toEqual([
			["site-a", "upgraded"],
			["site-c", "pending"],
			["site-hub", "pending"],
		]);
		expect(
			evaluateRolloutStep({
				target: target(),
				halt: baseHalt,
				statuses,
				hosts: upgradedHosts,
				hubSiteId: "site-hub",
				siteId: "site-c",
				localVersion: "0.0.279",
			}),
		).toEqual({ eligible: true });
	});

	it("reports each host's supervisor commit and whether it is stale (#754)", () => {
		const supervisor = (commit: string) =>
			JSON.stringify({
				pid: 42,
				startedAt: BEFORE,
				commit,
				capabilities: ["env-reread", "reexec"],
			});
		const view = computeRolloutView({
			target: null,
			halt: null,
			statuses: [],
			hosts: [
				{ ...hosts[2], commit_hash: "new", supervisor: supervisor("new") } as RolloutHost,
				{ ...hosts[0], commit_hash: "new", supervisor: supervisor("old") } as RolloutHost,
				{ ...hosts[1], commit_hash: "new", supervisor: null } as RolloutHost,
			],
			hubSiteId: "site-hub",
		});
		expect(
			view.hosts.map((h) => [
				h.site_id,
				h.supervisor_commit,
				h.supervisor_stale,
				h.supervisor_pid,
				h.supervisor_started_at,
			]),
		).toEqual([
			["site-a", "new", false, 42, BEFORE],
			["site-c", "old", true, 42, BEFORE],
			["site-hub", null, null, null, null],
		]);
		// A host that predates the column reports nothing rather than "fresh".
		const legacy = computeRolloutView({
			target: null,
			halt: null,
			statuses: [],
			hosts,
			hubSiteId: "site-hub",
		});
		expect(legacy.hosts[0]).toMatchObject({ supervisor_commit: null, supervisor_stale: null });
	});
});

describe("host supervisor advertisement (#754)", () => {
	it("round-trips and rejects malformed values", () => {
		const ad = { pid: 7, startedAt: BEFORE, commit: "abc", capabilities: ["env-reread"] };
		const raw = serializeHostSupervisor(ad);
		expect(raw).toBe(
			`{"pid":7,"startedAt":"${BEFORE}","commit":"abc","capabilities":["env-reread"]}`,
		);
		expect(parseHostSupervisor(raw)).toEqual(ad);
		expect(parseHostSupervisor(null)).toBeNull();
		expect(parseHostSupervisor("not json")).toBeNull();
		expect(parseHostSupervisor('{"pid":7}')).toBeNull();
		expect(
			parseHostSupervisor('{"pid":0,"startedAt":"t","commit":"c","capabilities":[]}'),
		).toBeNull();
		expect(
			parseHostSupervisor('{"pid":1,"startedAt":"t","commit":"c","capabilities":["a",2]}'),
		).toEqual({ pid: 1, startedAt: "t", commit: "c", capabilities: ["a"] });
	});
});

describe("records and helpers", () => {
	it("requires the signature URL and key together", () => {
		expect(
			releaseTargetSchema.safeParse(target({ sha256sums_sig_url: "https://x/sig" })).success,
		).toBe(false);
		expect(
			releaseTargetSchema.safeParse(
				target({ sha256sums_sig_url: "https://x/sig", signing_public_key: "AAAA" }),
			).success,
		).toBe(true);
	});

	it("rejects unknown keys and bad JSON", () => {
		expect(
			parseRolloutRecord(releaseTargetSchema, JSON.stringify({ ...target(), extra: 1 })),
		).toBeNull();
		expect(parseRolloutRecord(releaseTargetSchema, "{nope")).toBeNull();
		expect(parseRolloutRecord(releaseTargetSchema, null)).toBeNull();
		expect(parseRolloutRecord(releaseTargetSchema, JSON.stringify(target()))).toEqual(target());
	});

	it("normalizes versions and expands artifact templates", () => {
		expect(bareVersion("v0.0.280")).toBe("0.0.280");
		expect(bareVersion("dev")).toBe("dev");
		expect(versionsMatch("v0.0.280", "0.0.280")).toBe(true);
		expect(versionsMatch(null, "0.0.280")).toBe(false);
		expect(
			expandArtifactUrl("https://h/{tag}/{version}/{asset}", "0.0.280", "bound-linux-amd64"),
		).toBe("https://h/v0.0.280/0.0.280/bound-linux-amd64");
		expect(isDevVersion("dev")).toBe(true);
		expect(isDevVersion(" DEV ")).toBe(true);
		expect(isDevVersion("0.0.280")).toBe(false);
		expect(isDevVersion(null)).toBe(false);
		expect(compareSemver("0.0.280", "0.0.279")).toBe(1);
		expect(compareSemver("v0.0.280", "0.0.280")).toBe(0);
		expect(compareSemver("0.0.279", "0.1.0")).toBe(-1);
		expect(compareSemver("dev", "0.0.280")).toBeNull();
		expect(
			isHostEligibleForRollout({ site_id: "site-a", version: "dev" }, target(), "site-hub"),
		).toBe(false);
	});
});

describe("isRolloutComplete", () => {
	const done = hosts.map((h) => ({ ...h, version: "0.0.280" }));
	const upgradedAll = done.map((h) => ({
		site_id: h.site_id,
		version: "0.0.280",
		state: "upgraded" as const,
		at: AFTER,
	}));
	const base = { target: target(), halt: null, hubSiteId: "site-hub" };

	it("is complete once every host runs the target and acknowledged it", () => {
		expect(isRolloutComplete({ ...base, hosts: done, statuses: upgradedAll })).toBe(true);
		expect(isRolloutComplete({ ...base, target: null, hosts: done, statuses: upgradedAll })).toBe(
			false,
		);
	});

	it("is incomplete while the last host is under its stability watch or acknowledged too early", () => {
		for (const replace of [
			{ state: "upgrading" as const },
			{ at: BEFORE },
			{ version: "0.0.279" },
		]) {
			const statuses = upgradedAll.map((s) =>
				s.site_id === "site-hub" ? { ...s, ...replace } : s,
			);
			expect(isRolloutComplete({ ...base, hosts: done, statuses })).toBe(false);
		}
		const lagging = done.map((h) => (h.site_id === "site-hub" ? { ...h, version: "0.0.279" } : h));
		expect(isRolloutComplete({ ...base, hosts: lagging, statuses: upgradedAll })).toBe(false);
	});

	it("is incomplete under a live halt", () => {
		const halt = {
			site_id: "site-c",
			host_name: "spoke-c",
			version: "0.0.280",
			error: "boom",
			halted_at: AFTER,
		};
		const statuses = upgradedAll.map((s) =>
			s.site_id === "site-c" ? { ...s, state: "failed" as const } : s,
		);
		expect(isRolloutComplete({ ...base, halt, hosts: done, statuses })).toBe(false);
	});

	it("ignores skipped hosts but needs at least one participant", () => {
		const hubOnly = target({ hub_only: true });
		const hubDone = hosts.map((h) => (h.site_id === "site-hub" ? { ...h, version: "0.0.280" } : h));
		const hubStatus = upgradedAll.filter((s) => s.site_id === "site-hub");
		const input = { ...base, target: hubOnly, hosts: hubDone, statuses: hubStatus };
		expect(isRolloutComplete(input)).toBe(true);
		expect(isRolloutComplete({ ...input, hubSiteId: null })).toBe(false);
		expect(isRolloutComplete({ ...input, hosts: [] })).toBe(false);

		const devA = done.map((h) => (h.site_id === "site-a" ? { ...h, version: "dev" } : h));
		const withoutA = upgradedAll.filter((s) => s.site_id !== "site-a");
		expect(isRolloutComplete({ ...base, hosts: devA, statuses: withoutA })).toBe(true);
	});
});
