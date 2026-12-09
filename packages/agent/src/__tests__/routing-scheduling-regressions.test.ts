import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, insertRow, listPendingRateLimitParkTasksForThread } from "@bound/core";
import { DEFAULT_BACKEND_CAPABILITIES, LLMError, ModelRouter, makeRouteId } from "@bound/llm";
import { ROUTING_DEFAULT_EFFORT_KEY, ROUTING_MODEL_EFFORTS_KEY, type Task } from "@bound/shared";
import { resolveRuntimeEffort } from "../effort-resolution";
import { removeEdges, traverseGraph, upsertEdge } from "../graph-queries";
import { resolveModel } from "../model-resolution";
import {
	decideRateLimitPark,
	describeRateLimitTerminal,
	scheduleRateLimitResume,
} from "../rate-limit-park";
import { canRunHere, computeNextRunAt } from "../task-resolution";

const site = "local";
const backend = {
	async *chat() {
		yield { type: "text", content: "ok" } as const;
	},
	capabilities: () => ({ ...DEFAULT_BACKEND_CAPABILITIES, max_context: 100_000 }),
};

function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

it("prefers an explicitly ranked remote route over a healthy local route", () => {
	using db = fixture();
	const at = new Date().toISOString();
	const remote = makeRouteId("peer", "bedrock", "model");
	insertRow(
		db,
		"hosts",
		{
			site_id: "peer",
			host_name: "peer",
			models: JSON.stringify([
				{ id: "model", route_id: remote, capabilities: { max_context: 100_000 } },
			]),
			online_at: at,
			modified_at: at,
			deleted: 0,
		},
		site,
	);
	insertRow(
		db,
		"model_routing_rules",
		{ logical_model: "model", route_order: JSON.stringify([remote]), modified_at: at, deleted: 0 },
		site,
	);
	const router = new ModelRouter(new Map([["model", backend]]), "model");
	expect(resolveModel("model", router, db, site)).toMatchObject({
		kind: "remote",
		hosts: [{ routeId: remote }],
	});
});

it("can use another local route for the same model when the first is drained", () => {
	using db = fixture();
	const at = new Date().toISOString();
	const route = makeRouteId(site, "bedrock", "a");
	const router = new ModelRouter(
		new Map([
			["a", backend],
			["b", backend],
		]),
		"a",
		undefined,
		new Map(
			["a", "b"].map((id) => [id, { id, provider: "bedrock", model: id, logicalModel: "common" }]),
		),
		undefined,
		() => Date.now(),
		new Map([["a", { routeId: route, reasoningOrigin: `${site}:bedrock` }]]),
	);
	insertRow(
		db,
		"route_drains",
		{ route_id: route, drained_at: at, modified_at: at, deleted: 0 },
		site,
	);
	expect(resolveModel("common", router, db, site)).toMatchObject({ kind: "local", modelId: "b" });
});

it("does not use an inherited property as effort and accepts an own __proto__ key", () => {
	using db = fixture();
	const at = new Date().toISOString();
	const router = new ModelRouter(
		new Map([["backend", backend]]),
		"backend",
		undefined,
		new Map([
			[
				"backend",
				{ id: "backend", provider: "bedrock", model: "backend", logicalModel: "__proto__" },
			],
		]),
	);
	insertRow(
		db,
		"cluster_config",
		{ key: ROUTING_DEFAULT_EFFORT_KEY, value: '"low"', modified_at: at, deleted: 0 },
		site,
	);
	expect(resolveRuntimeEffort(db, router, "backend")).toBe("low");
	insertRow(
		db,
		"cluster_config",
		{ key: ROUTING_MODEL_EFFORTS_KEY, value: '{"__proto__":"high"}', modified_at: at, deleted: 0 },
		site,
	);
	expect(resolveRuntimeEffort(db, router, "backend")).toBe("high");
});

it("does not mistake a slash-separated portion of a key for an already visited vertex", () => {
	using db = fixture();
	const at = new Date().toISOString();
	for (const key of ["a/b", "b"])
		insertRow(
			db,
			"semantic_memory",
			{ id: key, key, value: key, created_at: at, modified_at: at, deleted: 0 },
			site,
		);
	upsertEdge(db, "a/b", "b", "related_to", 1, site);
	expect(traverseGraph(db, "a/b", 1).map((item) => item.key)).toEqual(["b"]);
});

it("treats pipe-containing source and target keys as separate fields", () => {
	using db = fixture();
	const left = upsertEdge(db, "a|b", "c", "related_to", 1, site);
	const right = upsertEdge(db, "a", "b|c", "related_to", 2, site);
	expect(left).not.toBe(right);
	expect(removeEdges(db, "a", "b|c", "related_to", site)).toBe(1);
	expect(removeEdges(db, "a|b", "c", "related_to", site)).toBe(1);
});

it("rejects an extra slash in a cron step", () => {
	expect(() => computeNextRunAt("*/1/ * * * *")).toThrow();
});

it("matches literal dots and brackets in host globs", () => {
	using db = new Database(":memory:");
	const task = { depends_on: null, requires: '{"host":"a.b*"}' } as Task;
	expect(canRunHere(db, task, "axb", site)).toBe(false);
	expect(canRunHere(db, { ...task, requires: '{"host":"[*"}' }, "x", site)).toBe(false);
});

it("preserves the prior pending park when inserting its replacement fails", () => {
	using db = fixture();
	const params = {
		threadId: "thread",
		model: "model",
		modelHint: null,
		routeId: null,
		resetsAt: 1_800_000_000_000,
		attempt: 1,
	};
	const { taskId } = scheduleRateLimitResume(db, site, params);
	db.run(
		"CREATE TEMP TRIGGER reject_resume BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'test insert failure'); END",
	);
	expect(() => scheduleRateLimitResume(db, site, params)).toThrow("test insert failure");
	expect(
		listPendingRateLimitParkTasksForThread(db, params.threadId).map((task) => task.id),
	).toEqual([taskId]);
});

it("can describe a usage limit whose reset is outside the Date range", () => {
	const err = new LLMError("limit", "test", 429, undefined, undefined, 8.64e15 + 1);
	const decision = decideRateLimitPark(err, 1_800_000_000_000);
	expect(decision).toEqual({ kind: "terminal", reason: "unknown_reset" });
	if (decision?.kind === "terminal")
		expect(describeRateLimitTerminal(decision, "model")).toContain("did not report a reset time");
});
