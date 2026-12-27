import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applySchema,
	insertRow,
	loadRolloutView,
	readRolloutSnapshot,
	recordRolloutStatus,
	setClusterDevMode,
	setRolloutTarget,
} from "@bound/core";
import type { ReleaseTarget } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	type RolloutOutcome,
	type RolloutReconcilerDeps,
	readOutcomeFile,
	reconcileRolloutOnce,
	resolveDevRolloutParticipation,
} from "../rollout";

const NEW = "0.0.280";
const SET_AT = "2026-12-04T10:00:00.000Z";
const NOW = Date.parse(SET_AT) + 60_000;

function target(): ReleaseTarget {
	return {
		version: NEW,
		artifact_url_template: "https://example.test/{tag}/{asset}",
		sha256sums_url: "https://example.test/SHA256SUMS",
		set_at: SET_AT,
	};
}

function addHost(db: Database, siteId: string, version: string): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: siteId,
			version,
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
}

type TestDeps = RolloutReconcilerDeps & { launches: string[]; outcome: RolloutOutcome | null };

function deps(
	db: Database,
	siteId: string,
	localVersion: string,
	overrides: Partial<RolloutReconcilerDeps> = {},
): TestDeps {
	const d: TestDeps = {
		db,
		siteId,
		hostName: siteId,
		localVersion,
		now: () => new Date(NOW),
		launches: [],
		outcome: null,
		launch: async (t) => {
			d.launches.push(t.version);
		},
		readOutcome: () => d.outcome,
		clearOutcome: () => {
			d.outcome = null;
		},
		...overrides,
	};
	return d;
}

function freshDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

describe("readOutcomeFile (#621)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
	});

	const write = (text: string): string => {
		const dir = mkdtempSync(join(tmpdir(), "bound-outcome-"));
		dirs.push(dir);
		const path = join(dir, "rollout-outcome.json");
		writeFileSync(path, text);
		return path;
	};

	it("returns null for a missing or empty file", () => {
		expect(readOutcomeFile(join(tmpdir(), "bound-no-such-outcome.json"))).toBeNull();
		expect(readOutcomeFile(write("  \n"))).toBeNull();
	});

	it("logs and returns a malformed failure for invalid JSON", () => {
		const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
		const path = write('{"version":"0.0.280","ok":false,"error":"\u001b[31mboom"}');
		const outcome = readOutcomeFile(path, (message, meta) => warnings.push({ message, meta }));
		expect(outcome?.malformed).toBe(true);
		expect(outcome?.ok).toBe(false);
		expect(outcome?.error).toContain(path);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.meta?.path).toBe(path);
		expect(typeof warnings[0]?.meta?.error).toBe("string");
	});

	it("treats JSON missing version/ok as malformed", () => {
		expect(readOutcomeFile(write('{"ok":"yes"}'))?.malformed).toBe(true);
		expect(readOutcomeFile(write("null"))?.malformed).toBe(true);
	});

	it("parses a valid outcome", () => {
		expect(readOutcomeFile(write('{"version":"0.0.280","ok":true}'))).toEqual({
			version: "0.0.280",
			ok: true,
			error: null,
			finished_at: "",
		});
	});

	it("keeps the replaced and skipped binary lists (#808)", () => {
		const text = JSON.stringify({
			version: "0.0.329",
			ok: true,
			error: null,
			finished_at: "t",
			replaced: ["C:\\data\\bin\\bound.exe", 7],
			skipped: [{ path: "C:\\u\\boundless.exe", reason: "not writable" }, { path: 1 }],
		});
		expect(readOutcomeFile(write(text))).toEqual({
			version: "0.0.329",
			ok: true,
			error: null,
			finished_at: "t",
			replaced: ["C:\\data\\bin\\bound.exe"],
			skipped: [{ path: "C:\\u\\boundless.exe", reason: "not writable" }],
		});
	});
});

describe("reconciler with a malformed outcome (#621)", () => {
	it("halts an in-flight attempt and clears the file instead of waiting out the timeout", async () => {
		const db = freshDb();
		addHost(db, "site-a", "0.0.279");
		setRolloutTarget(db, target(), "site-a");
		recordRolloutStatus(
			db,
			{
				site_id: "site-a",
				version: NEW,
				state: "upgrading",
				at: new Date(NOW - 1000).toISOString(),
			},
			"site-a",
		);
		const d = deps(db, "site-a", "0.0.279");
		d.outcome = {
			version: "",
			ok: false,
			error: "malformed rollout outcome file x: Unexpected token",
			finished_at: "",
			malformed: true,
		};
		const tick = await reconcileRolloutOnce(d);
		expect(tick.action).toBe("failed");
		expect(d.outcome).toBeNull();
		const halt = readRolloutSnapshot(db).halt;
		expect(halt?.site_id).toBe("site-a");
		expect(halt?.error).toContain("malformed");
		db.close();
	});

	it("clears a malformed file with no attempt in flight without halting", async () => {
		const db = freshDb();
		addHost(db, "site-a", "0.0.279");
		const d = deps(db, "site-a", "0.0.279");
		d.outcome = { version: "", ok: false, error: "bad", finished_at: "", malformed: true };
		expect((await reconcileRolloutOnce(d)).action).toBe("idle");
		expect(d.outcome).toBeNull();
		expect(readRolloutSnapshot(db).halt).toBeNull();
		db.close();
	});
});

describe("cluster dev-mode rollouts (#623)", () => {
	it("classifies from-source, hooked, supervised, and unsupervised dev daemons", () => {
		expect(resolveDevRolloutParticipation({ scriptPath: "/repo/bound.ts", env: {} })).toBe(
			"from-source",
		);
		expect(
			resolveDevRolloutParticipation({
				scriptPath: "/repo/bound.ts",
				env: { BOUND_SUPERVISED: "1", BOUND_ROLLOUT_HOOK: "x" },
			}),
		).toBe("from-source");
		expect(
			resolveDevRolloutParticipation({ scriptPath: null, env: { BOUND_ROLLOUT_HOOK: "x" } }),
		).toBe("eligible");
		expect(
			resolveDevRolloutParticipation({ scriptPath: null, env: { BOUND_SUPERVISED: "1" } }),
		).toBe("eligible");
		expect(resolveDevRolloutParticipation({ scriptPath: null, env: {} })).toBe("unsupervised");
	});

	it("skips dev builds while dev-mode is off", async () => {
		const db = freshDb();
		addHost(db, "site-a", "dev");
		setRolloutTarget(db, target(), "site-a");
		const d = deps(db, "site-a", "dev", { devParticipation: "eligible" });
		expect((await reconcileRolloutOnce(d)).action).toBe("skipped");
		expect(d.launches).toEqual([]);
		db.close();
	});

	it("launches a compiled, supervised dev build when dev-mode is on", async () => {
		const db = freshDb();
		addHost(db, "site-a", "dev");
		setClusterDevMode(db, true, "site-a");
		setRolloutTarget(db, target(), "site-a");
		const d = deps(db, "site-a", "dev", { devParticipation: "eligible" });
		expect(await reconcileRolloutOnce(d)).toEqual({ action: "launched", version: NEW });
		expect(d.launches).toEqual([NEW]);
		db.close();
	});

	it("records a from-source dev host as skipped so later hosts do not wait on it", async () => {
		const db = freshDb();
		addHost(db, "site-a", "dev");
		addHost(db, "site-b", "0.0.279");
		setClusterDevMode(db, true, "site-a");
		setRolloutTarget(db, target(), "site-a");

		const source = deps(db, "site-a", "dev", { devParticipation: "from-source" });
		const release = deps(db, "site-b", "0.0.279");
		// Before site-a reports, site-b waits on it.
		expect(await reconcileRolloutOnce(release)).toEqual({ action: "waiting", waitingOn: "site-a" });
		expect((await reconcileRolloutOnce(source)).action).toBe("skipped");
		expect(source.launches).toEqual([]);
		expect(await reconcileRolloutOnce(release)).toEqual({ action: "launched", version: NEW });

		const view = loadRolloutView(db);
		expect(view.dev_mode).toBe(true);
		expect(view.hosts.find((h) => h.site_id === "site-a")?.state).toBe("skipped");
		db.close();
	});

	it("defaults an unclassified dev daemon to from-source", async () => {
		const db = freshDb();
		addHost(db, "site-a", "dev");
		setClusterDevMode(db, true, "site-a");
		setRolloutTarget(db, target(), "site-a");
		const d = deps(db, "site-a", "dev");
		expect((await reconcileRolloutOnce(d)).action).toBe("skipped");
		expect(readRolloutSnapshot(db).statuses[0]?.state).toBe("skipped");
		db.close();
	});
});
