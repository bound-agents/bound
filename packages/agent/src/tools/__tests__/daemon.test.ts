import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	applySchema,
	insertRow,
	loadRolloutView,
	setClusterDevMode,
	setRolloutTarget,
} from "@bound/core";
import { buildReleaseTarget, type DaemonControl, type DaemonControlResult } from "@bound/shared";
import type { ToolContext } from "../../types.js";
import { createDaemonTool } from "../daemon.js";

function ctxWith(daemonControl?: DaemonControl | null): ToolContext {
	return {
		db: {} as ToolContext["db"],
		siteId: "site",
		eventBus: { emit: () => {} } as unknown as ToolContext["eventBus"],
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		threadId: "thread-1",
		daemonControl,
	};
}

function fakeControl(results: Partial<Record<"restart" | "rollover", DaemonControlResult>> = {}) {
	const calls: string[] = [];
	const control: DaemonControl = {
		status: () => ({
			supervised: false,
			reason: "this daemon is not running under `bound supervise`",
			pid: 9,
			binary: "/bin/bound",
			lastRollover: null,
		}),
		restart: async () => {
			calls.push("restart");
			return results.restart ?? { ok: true, message: "Restart requested (daemon pid 9)." };
		},
		rollover: async (path) => {
			calls.push(`rollover:${path}`);
			return results.rollover ?? { ok: true, message: "Rollover to bound 1.0 started" };
		},
	};
	return { control, calls };
}

describe("daemon tool (#532)", () => {
	it("is a builtin named daemon with an action enum", () => {
		const tool = createDaemonTool(ctxWith());
		expect(tool.kind).toBe("builtin");
		expect(tool.toolDefinition.function.name).toBe("daemon");
		const params = tool.toolDefinition.function.parameters as {
			properties: { action: { enum: string[] } };
		};
		expect(params.properties.action.enum).toEqual([
			"status",
			"restart",
			"rollover",
			"rollout_status",
			"rollout_set",
			"rollout_resume",
			"rollout_clear",
		]);
	});

	it("reports unavailable when no daemon control is wired", async () => {
		const result = await createDaemonTool(ctxWith()).execute({ action: "restart" });
		expect(result).toContain("not available");
	});

	it("returns status as JSON", async () => {
		const { control } = fakeControl();
		const result = await createDaemonTool(ctxWith(control)).execute({ action: "status" });
		expect(JSON.parse(result as string)).toMatchObject({ supervised: false, pid: 9 });
	});

	it("passes restart and rollover through and surfaces refusals as errors", async () => {
		const { control, calls } = fakeControl();
		const tool = createDaemonTool(ctxWith(control));
		expect(await tool.execute({ action: "restart" })).toContain("Restart requested");
		expect(await tool.execute({ action: "rollover", path: "/repo/dist" })).toContain("started");
		expect(calls).toEqual(["restart", "rollover:/repo/dist"]);

		const refused = fakeControl({
			restart: { ok: false, kind: "refused", error: "restart refused: not supervised" },
		});
		expect(await createDaemonTool(ctxWith(refused.control)).execute({ action: "restart" })).toBe(
			"Error: restart refused: not supervised",
		);
	});

	it("requires a path for rollover and rejects unknown actions", async () => {
		const { control, calls } = fakeControl();
		const tool = createDaemonTool(ctxWith(control));
		expect(await tool.execute({ action: "rollover", path: null })).toContain("needs path");
		expect(await tool.execute({ action: "reboot" })).toContain("invalid parameters");
		expect(calls).toEqual([]);
	});

	it("passes the calling thread and its owner to rollover (#577)", async () => {
		const callers: unknown[] = [];
		const { control } = fakeControl();
		control.rollover = async (_path, caller) => {
			callers.push(caller);
			return { ok: true, message: "started" };
		};
		const db = new Database(":memory:");
		applySchema(db);
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, created_at, last_message_at, modified_at, deleted) VALUES ('thread-1', 'user-9', 'web', 'h', 0, 't', NULL, ?, ?, ?, 0)",
			[now, now, now],
		);
		await createDaemonTool({ ...ctxWith(control), db }).execute({
			action: "rollover",
			path: "/repo/dist",
		});
		// No thread row: the owner is unknown rather than an error.
		await createDaemonTool(ctxWith(control)).execute({ action: "rollover", path: "/repo/dist" });
		await createDaemonTool({ ...ctxWith(control), threadId: undefined }).execute({
			action: "rollover",
			path: "/repo/dist",
		});
		db.close();
		expect(callers).toEqual([
			{ threadId: "thread-1", userId: "user-9" },
			{ threadId: "thread-1", userId: null },
			undefined,
		]);
	});

	describe("rollout actions (#623)", () => {
		function dbCtx(): { ctx: ToolContext; db: Database } {
			const db = new Database(":memory:");
			applySchema(db);
			return { ctx: { ...ctxWith(), db, siteId: "site-a" }, db };
		}

		it("reports rollout status without daemon control", async () => {
			const { ctx, db } = dbCtx();
			const result = await createDaemonTool(ctx).execute({ action: "rollout_status" });
			expect(JSON.parse(result as string)).toMatchObject({ target: null, dev_mode: false });
			db.close();
		});

		it("shows a URL-configured hub first on a spoke, with the blocking site (#657)", async () => {
			using db = new Database(":memory:");
			applySchema(db);
			const now = new Date();
			const hubSiteId = "site-z";
			insertRow(
				db,
				"cluster_config",
				{
					key: "cluster_hub",
					value: "https://hub.example.test",
					modified_at: now.toISOString(),
				},
				"site-a",
			);
			for (const [site_id, host_name, version] of [
				[hubSiteId, "renamed-hub", "0.0.302"],
				["site-a", "release-spoke", "0.0.302"],
				["site-b", "dev-spoke", "dev"],
			]) {
				insertRow(
					db,
					"hosts",
					{ site_id, host_name, version, modified_at: now.toISOString() },
					"site-a",
				);
			}
			setRolloutTarget(
				db,
				buildReleaseTarget({ version: "0.0.303", hubFirst: true }, now),
				"site-a",
			);
			const result = await createDaemonTool({
				...ctxWith(),
				db,
				siteId: "site-a",
				topologyRole: "spoke",
				rolloutHubSiteId: hubSiteId,
			}).execute({ action: "rollout_status" });
			expect(JSON.parse(result as string).hosts).toMatchObject([
				{ site_id: hubSiteId, is_hub: true, state: "pending" },
				{ site_id: "site-a", is_hub: false, waitingOn: hubSiteId },
				{ site_id: "site-b", is_hub: false, state: "skipped" },
			]);
		});

		it("refuses mutations while cluster dev-mode is off", async () => {
			const { ctx, db } = dbCtx();
			const tool = createDaemonTool(ctx);
			for (const action of ["rollout_set", "rollout_resume", "rollout_clear"]) {
				expect(await tool.execute({ action, version: "0.0.300" })).toContain("dev-mode is off");
			}
			expect(loadRolloutView(db).target).toBeNull();
			db.close();
		});

		it("sets, resumes, and clears with dev-mode on", async () => {
			const { ctx, db } = dbCtx();
			setClusterDevMode(db, true, "site-a");
			const tool = createDaemonTool(ctx);
			expect(await tool.execute({ action: "rollout_set" })).toContain("needs version");
			expect(
				await tool.execute({ action: "rollout_set", version: "v0.0.300", hub_only: true }),
			).toContain("0.0.300 (hub only)");
			expect(loadRolloutView(db).target?.hub_only).toBe(true);
			expect(await tool.execute({ action: "rollout_resume" })).toContain("not halted");
			expect(await tool.execute({ action: "rollout_clear" })).toContain("cleared");
			expect(loadRolloutView(db).target).toBeNull();
			db.close();
		});
	});
});
