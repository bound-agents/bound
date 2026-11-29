import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ROUTING_DEFAULT_FALLBACK_MODELS_KEY, ROUTING_MODEL_ROLES_KEY } from "@bound/shared";
import type { NormalizeKeyFn } from "@bound/shared";
import { insertRow, softDelete } from "../../../change-log";
import { applyMetricsSchema } from "../../../metrics-schema";
import { applySchema } from "../../../schema";
import { analyzeModelReferences } from "../model-reference-health";

/**
 * `@bound/core` cannot import `@bound/llm`'s real `normalizeModelKey`, so the
 * dangling checker takes the normalizer injected and the test supplies a fake
 * reproducing the two observable rules the matcher leans on: canonicalize
 * version dots to dashes, and lowercase. The genuine normalizer is exercised
 * end-to-end in the agent/web suites that pass it.
 */
const fakeNormalize: NormalizeKeyFn = (_provider, id) => ({
	key: id.replace(/(\d)\.(\d)/g, "$1-$2").toLowerCase(),
});

const SITE_A = "site-aaaaaa";
const SITE_B = "site-bbbbbb";

function freshDb(): Database {
	const db = new Database(":memory:");
	db.run("PRAGMA journal_mode = WAL");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

/** Insert a hosts row advertising the given model entries (route_id + logical_model). */
function advertiseHost(
	db: Database,
	siteId: string,
	entries: Array<{ route_id: string; logical_model: string }>,
	opts: { deleted?: 0 | 1 } = {},
): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: `host-${siteId}`,
			version: "test",
			sync_url: null,
			mcp_servers: null,
			mcp_tools: null,
			models: JSON.stringify(entries.map((e) => ({ id: e.logical_model, ...e }))),
			online_at: "2026-01-01T00:00:00.000Z",
			platforms: null,
			mcp_tool_annotations: null,
			commit_hash: null,
			mcp_capabilities: null,
			work_spool_capable: 0,
			deleted: opts.deleted ?? 0,
			modified_at: "2026-01-01T00:00:00.000Z",
		},
		siteId,
	);
}

describe("analyzeModelReferences", () => {
	let db: Database;

	beforeEach(() => {
		db = freshDb();
	});

	afterEach(() => {
		db.close();
	});

	it("classifies a route_order entry pointing at a live route as active", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "opus",
				route_order: JSON.stringify(["site-a:bedrock:opus"]),
				fallback_policy: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		const stale = report.staleRouteOrderEntries.find((e) => e.routeId === "site-a:bedrock:opus");
		expect(stale).toBeUndefined();
		expect(report.staleRouteOrderEntries).toHaveLength(0);
	});

	it("marks a route_order entry whose RouteId is unadvertised as stale (dormant no-op)", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "opus",
				// Second route no longer advertised anywhere → stale dormant entry.
				route_order: JSON.stringify(["site-a:bedrock:opus", "site-b:anthropic:opus"]),
				fallback_policy: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.staleRouteOrderEntries).toEqual([
			{ logicalModel: "opus", routeId: "site-b:anthropic:opus" },
		]);
	});

	it("marks a route_drains entry for an unadvertised RouteId as stale", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"route_drains",
			{
				route_id: "site-b:anthropic:opus",
				drained_at: "2026-01-01T00:00:00.000Z",
				reason: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.staleRouteDrains).toEqual(["site-b:anthropic:opus"]);
	});

	it("does not mark a drain for a live route as stale", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"route_drains",
			{
				route_id: "site-a:bedrock:opus",
				drained_at: "2026-01-01T00:00:00.000Z",
				reason: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.staleRouteDrains).toHaveLength(0);
	});

	it("marks a model_aliases entry whose logical_model is advertised nowhere as stale", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"model_aliases",
			{
				provider_key: "anthropic:claude-decommissioned",
				logical_model: "sonnet-gone",
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.staleModelAliases).toEqual([
			{ providerKey: "anthropic:claude-decommissioned", logicalModel: "sonnet-gone" },
		]);
	});

	it("skips a model_aliases entry with a null logical_model (deliberately ungrouped)", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"model_aliases",
			{
				provider_key: "anthropic:claude-unknown",
				logical_model: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.staleModelAliases).toHaveLength(0);
	});

	it("marks a default_fallback_models entry for a decommissioned model as stale", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
				value: JSON.stringify(["opus", "sonnet-gone"]),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.staleFallbackModels).toEqual(["sonnet-gone"]);
	});

	it("raises a dangling cluster role when a role points at a decommissioned model", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: JSON.stringify({ default: "opus", heavy: "sonnet-gone" }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingRoles).toEqual([{ role: "heavy", logicalModel: "sonnet-gone" }]);
	});

	it("raises a dangling aux-agent reference and skips role-targeting + pin + retired agents", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: JSON.stringify({ default: "opus" }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);
		// Dangling: literal decommissioned model.
		insertAgent(db, "reviewer", "sonnet-gone");
		// Not dangling: targets a cluster role.
		insertAgent(db, "scout", "default");
		// Not dangling: live model.
		insertAgent(db, "builder", "opus");
		// Not dangling: a hard pin resolves to its RouteId's own logical model at
		// run time; a pin whose logical-model prefix is gone is still surfaced.
		insertAgent(db, "pinned-live", "opus@site-a:bedrock:opus");
		// Retired agents are excluded.
		const retiredId = insertAgent(db, "old", "sonnet-gone");
		softDelete(db, "agents", retiredId, SITE_A);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingAgents).toEqual([{ agentName: "reviewer", logicalModel: "sonnet-gone" }]);
	});

	it("raises a dangling scheduled-task reference and skips role-targeting + pin + finished + deleted tasks", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		// Dangling: a live (pending) task naming a decommissioned model literally.
		insertTask(db, "task-dangling", "pending", "sonnet-gone");
		// Dangling: a running task likewise counts (live status).
		insertTask(db, "task-running", "running", "sonnet-gone");
		// Not dangling: targets a cluster role.
		insertTask(db, "task-role", "pending", "default");
		// Not dangling: live model.
		insertTask(db, "task-live", "pending", "opus");
		// Not dangling: a hard pin's logical-model prefix is still live.
		insertTask(db, "task-pinned-live", "pending", "opus@site-a:bedrock:opus");
		// Dangling: pin whose logical-model prefix is gone is still surfaced.
		insertTask(db, "task-pinned-gone", "pending", "sonnet-gone@site-x:p:sonnet-gone");
		// Not surfaced: finished tasks never re-run.
		insertTask(db, "task-completed", "completed", "sonnet-gone");
		insertTask(db, "task-failed", "failed", "sonnet-gone");
		insertTask(db, "task-cancelled", "cancelled", "sonnet-gone");
		// Not surfaced: a soft-deleted task.
		const deletedId = insertTask(db, "task-deleted", "pending", "sonnet-gone");
		softDelete(db, "tasks", deletedId, SITE_A);

		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingTasks.map((t) => t.taskId).sort()).toEqual([
			"task-dangling",
			"task-pinned-gone",
			"task-running",
		]);
		for (const t of report.danglingTasks) {
			expect(t.logicalModel).toBe("sonnet-gone");
			expect(t.parked).toBe(false);
		}
	});

	it("keeps a parked task dangling while its model is dead and reports it resumable once re-advertised", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		const parkError = 'parked (model unresolvable cluster-wide): Unknown model "sonnet-gone"';
		insertTask(db, "task-parked", "failed", "sonnet-gone", parkError);
		// Ignored: parked for a different reason (deleted thread).
		insertTask(db, "task-thread-park", "failed", "sonnet-gone", "parked (thread deleted): gone");
		// Ignored: an ordinary failure.
		insertTask(db, "task-plain-fail", "failed", "sonnet-gone", "boom");
		// Ignored: role-targeted parked row.
		insertTask(db, "task-role-parked", "failed", "default", parkError);
		// Ignored: soft-deleted parked row.
		const deletedId = insertTask(db, "task-parked-deleted", "failed", "sonnet-gone", parkError);
		softDelete(db, "tasks", deletedId, SITE_A);

		const dead = analyzeModelReferences(db, fakeNormalize);
		expect(dead.danglingTasks).toEqual([
			{ taskId: "task-parked", logicalModel: "sonnet-gone", parked: true },
		]);
		expect(dead.resumableParkedTasks).toEqual([]);

		advertiseHost(db, SITE_B, [{ route_id: "site-b:p:sonnet-gone", logical_model: "sonnet-gone" }]);
		const back = analyzeModelReferences(db, fakeNormalize);
		expect(back.danglingTasks).toEqual([]);
		expect(back.resumableParkedTasks).toEqual([
			{ taskId: "task-parked", logicalModel: "sonnet-gone" },
		]);
	});

	it("treats a hint naming an advertised backend id as live when its logical model differs", () => {
		// Live hosts advertise `{ id: "opus-4.8", logical_model: "claude-opus-4-8" }`;
		// resolution accepts the id, so the checker must too.
		insertRow(
			db,
			"hosts",
			{
				site_id: SITE_A,
				host_name: "host-a",
				version: "test",
				sync_url: null,
				mcp_servers: null,
				mcp_tools: null,
				models: JSON.stringify([
					{
						id: "opus-4.8",
						logical_model: "claude-opus-4-8",
						route_id: "site-a:bedrock-mantle:opus-4.8",
					},
				]),
				online_at: "2026-01-01T00:00:00.000Z",
				platforms: null,
				mcp_tool_annotations: null,
				commit_hash: null,
				mcp_capabilities: null,
				work_spool_capable: 0,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);
		insertAgent(db, "by-id", "opus-4.8");
		insertAgent(db, "by-logical", "claude-opus-4-8");
		insertTask(db, "task-by-id", "pending", "opus-4.8");
		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingAgents).toEqual([]);
		expect(report.danglingTasks).toEqual([]);
	});

	it("skips retired agents even when their model is gone", () => {
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:opus", logical_model: "opus" }]);
		insertAgent(db, "retired-scout", "gpt-gone", { retiredAt: "2026-08-17T06:30:23.043Z" });
		insertAgent(db, "live-scout", "gpt-gone");
		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingAgents).toEqual([{ agentName: "live-scout", logicalModel: "gpt-gone" }]);
	});

	it("keeps a model transient (not decommissioned) while a stale host still advertises it", () => {
		// SITE_A offline but NOT evicted (deleted = 0) still advertises sonnet.
		advertiseHost(db, SITE_A, [{ route_id: "site-a:bedrock:sonnet", logical_model: "sonnet" }]);
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: JSON.stringify({ default: "sonnet" }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);

		// sonnet is still advertised by a (stale) non-deleted host → not dangling.
		expect(analyzeModelReferences(db, fakeNormalize).danglingRoles).toHaveLength(0);

		// Evict the host (soft-delete the row) → model now advertised nowhere → dangling.
		softDelete(db, "hosts", SITE_A, SITE_A);
		expect(analyzeModelReferences(db, fakeNormalize).danglingRoles).toEqual([
			{ role: "default", logicalModel: "sonnet" },
		]);
	});

	it("treats a model as advertised when any non-deleted host lists it (re-introduction)", () => {
		// Decommissioned: role points at a model advertised nowhere.
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: JSON.stringify({ default: "sonnet" }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);
		expect(analyzeModelReferences(db, fakeNormalize).danglingRoles).toHaveLength(1);

		// Re-advertise from a different host → no longer dangling.
		advertiseHost(db, SITE_B, [{ route_id: "site-b:anthropic:sonnet", logical_model: "sonnet" }]);
		expect(analyzeModelReferences(db, fakeNormalize).danglingRoles).toHaveLength(0);
	});

	it("tolerates malformed JSON in config rows and advertisements", () => {
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: "{not json",
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
				value: "[oops",
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);
		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingRoles).toHaveLength(0);
		expect(report.staleFallbackModels).toHaveLength(0);
	});

	it("keeps an old literal id live when a host advertises its normalized logical model", () => {
		// A self-configuring namespace advertises the expanded backend under its
		// normalized logical model; the old hand-written hint carries the raw id.
		// Both normalize to `gpt-5-6-sol`, so the hint resolves THROUGH the logical
		// model and must not be reported dangling.
		advertiseHost(db, SITE_A, [
			{ route_id: "site-a:bedrock:use1-openai.gpt-5.6-sol", logical_model: "gpt-5-6-sol" },
		]);
		insertAgent(db, "old-hint-agent", "gpt-5.6-sol");
		insertTask(db, "old-hint-task", "pending", "gpt-5.6-sol");
		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingAgents).toEqual([]);
		expect(report.danglingTasks).toEqual([]);
	});

	it("reports a hint matching no advertised logical model, literally or normalized, as dangling", () => {
		advertiseHost(db, SITE_A, [
			{ route_id: "site-a:bedrock:use1-openai.gpt-5.6-sol", logical_model: "gpt-5-6-sol" },
		]);
		insertAgent(db, "dead-hint-agent", "gpt-9.9-nova");
		insertTask(db, "dead-hint-task", "pending", "gpt-9.9-nova");
		const report = analyzeModelReferences(db, fakeNormalize);
		expect(report.danglingAgents).toEqual([
			{ agentName: "dead-hint-agent", logicalModel: "gpt-9.9-nova" },
		]);
		expect(report.danglingTasks).toEqual([
			{ taskId: "dead-hint-task", logicalModel: "gpt-9.9-nova", parked: false },
		]);
	});

	it("resolves a cluster role through the normalized logical model", () => {
		advertiseHost(db, SITE_A, [
			{ route_id: "site-a:bedrock:use1-openai.gpt-5.6-sol", logical_model: "gpt-5-6-sol" },
		]);
		insertRow(
			db,
			"cluster_config",
			{
				key: ROUTING_MODEL_ROLES_KEY,
				value: JSON.stringify({ default: "gpt-5.6-sol" }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			SITE_A,
		);
		expect(analyzeModelReferences(db, fakeNormalize).danglingRoles).toHaveLength(0);
	});
});

/** Insert an aux-agent row with a model_hint; returns the generated id. */
function insertAgent(
	db: Database,
	name: string,
	modelHint: string,
	opts: { retiredAt?: string } = {},
): string {
	const id = `agent-${name}`;
	insertRow(
		db,
		"agents",
		{
			id,
			name,
			persona: "test persona",
			tools: null,
			model_hint: modelHint,
			retired_at: opts.retiredAt ?? null,
			created_by_thread: null,
			created_at: "2026-01-01T00:00:00.000Z",
			deleted: 0,
			modified_at: "2026-01-01T00:00:00.000Z",
		},
		SITE_A,
	);
	return id;
}

/** Insert a scheduled task with a model_hint; returns the generated id. */
function insertTask(
	db: Database,
	id: string,
	status: string,
	modelHint: string,
	error: string | null = null,
): string {
	insertRow(
		db,
		"tasks",
		{
			id,
			type: "cron",
			status,
			trigger_spec: "{}",
			model_hint: modelHint,
			error,
			created_at: "2026-01-01T00:00:00.000Z",
			deleted: 0,
			modified_at: "2026-01-01T00:00:00.000Z",
		},
		SITE_A,
	);
	return id;
}
