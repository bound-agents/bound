import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema, recordTurn } from "@bound/core";
import {
	type BackendConfig,
	type ChatParams,
	type LLMBackend,
	ModelRouter,
	type StreamChunk,
	turnModeExcludes,
} from "@bound/llm";
import { hostModelsSchema, type Logger, TypedEventEmitter } from "@bound/shared";
import { markAgentLoop } from "../agent-loop-utils";
import { resolveModel } from "../model-resolution";
import { RelayProcessor } from "../relay-processor";
import { findAnyRemoteModel, findEligibleHostsByModel } from "../relay-router";
import { remoteInferenceError } from "../relay-stream$";
import { waitFor } from "./helpers";

// Issue #1086 (R-ET1, R-ET2, R-ET6, R-ET20, R-ET21). No provider is external
// yet, so these tests give a fake backend `turnMode: "external"` directly.

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function chatBackend(seen: ChatParams[] = []): LLMBackend {
	return {
		chat: async function* (params) {
			seen.push(params);
			yield { type: "text", content: "hi" } as StreamChunk;
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			max_context: 100_000,
		}),
		fallbackSupport: () => ({
			server_side_auto: false,
			publishes_allowed_targets: false,
			supports_fallback_credit: false,
		}),
	};
}

function router(
	entries: Array<{ id: string; turnMode?: BackendConfig["turnMode"]; logicalModel?: string }>,
	seen: ChatParams[] = [],
): ModelRouter {
	return new ModelRouter(
		new Map(entries.map((e) => [e.id, chatBackend(seen)])),
		entries[0]?.id ?? "",
		undefined,
		new Map(
			entries.map((e) => [
				e.id,
				{
					id: e.id,
					provider: "test",
					model: e.id,
					logicalModel: e.logicalModel,
					...(e.turnMode ? { turnMode: e.turnMode } : {}),
				},
			]),
		),
		undefined,
		Date.now,
		new Map(
			entries.map((e) => [e.id, { routeId: `local-site:test:${e.id}`, reasoningOrigin: e.id }]),
		),
	);
}

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	db.close();
});

function insertHost(siteId: string, models: unknown[]): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
		[siteId, `host-${siteId}`, JSON.stringify(models), now, now],
	);
}

const CAPS = { streaming: true, tool_use: true, system_prompt: true, max_context: 100_000 };

describe("turn mode on a backend (R-ET1)", () => {
	it("defaults to native when the config sets none, and for unknown ids", () => {
		const r = router([{ id: "plain" }, { id: "ext", turnMode: "external" }]);
		expect(r.getTurnMode("plain")).toBe("native");
		expect(r.getTurnMode("ext")).toBe("external");
		expect(r.getTurnMode("missing")).toBe("native");
	});
});

describe("eligibility of an external route (R-ET20)", () => {
	it("listEligible drops an external route for caller-run tools and decisions only", () => {
		const r = router([{ id: "native" }, { id: "ext", turnMode: "external" }]);
		expect(r.listEligible().map((b) => b.id)).toEqual(["native", "ext"]);
		expect(r.listEligible({ tool_use: true }).map((b) => b.id)).toEqual(["native"]);
		expect(r.listEligible({ modality: "decision" }).map((b) => b.id)).toEqual([]);
	});

	it("resolution keeps the external mode of the local route it picks", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel("ext", r, db, "local-site", {});
		expect(res.kind).toBe("local");
		if (res.kind === "local") expect(res.turnMode).toBe("external");
	});

	it("a native local resolution carries no turn mode (unchanged shape)", () => {
		const r = router([{ id: "plain" }]);
		const res = resolveModel("plain", r, db, "local-site", { tool_use: true });
		expect(res.kind).toBe("local");
		if (res.kind === "local") expect(res.turnMode).toBeUndefined();
	});

	it("resolution skips a local external route for a tool-running caller and uses a native sibling", () => {
		const r = router([
			{ id: "a-ext", turnMode: "external", logicalModel: "shared" },
			{ id: "b-native", logicalModel: "shared" },
		]);
		const res = resolveModel("shared", r, db, "local-site", { tool_use: true });
		expect(res.kind).toBe("local");
		if (res.kind === "local") {
			expect(res.modelId).toBe("b-native");
			expect(res.turnMode).toBeUndefined();
		}
	});

	it("a pin on an external route fails for a tool-running caller", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel(
			"ext",
			r,
			db,
			"local-site",
			{ tool_use: true },
			{
				pin: { routeId: "local-site:test:ext" },
			},
		);
		expect(res.kind).toBe("error");
		if (res.kind === "error") expect(res.reason).toBe("capability-mismatch");
	});
});

describe("advertised turn mode (R-ET2)", () => {
	it("an advertisement without turn_mode reads as native, as from an older host", () => {
		insertHost("old", [{ id: "m", route_id: "old:test:m", capabilities: CAPS }]);
		const res = findEligibleHostsByModel(db, "m", "local-site", { tool_use: true });
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.hosts[0]?.turnMode).toBeUndefined();
	});

	it("a remote external route serves a plain request and the resolution keeps its mode", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		const plain = findEligibleHostsByModel(db, "m", "local-site", {});
		expect(plain.ok && plain.hosts[0]?.turnMode).toBe("external");
		const res = resolveModel("m", router([]), db, "local-site", {});
		expect(res.kind).toBe("remote");
		if (res.kind === "remote") expect(res.turnMode).toBe("external");
	});

	it("a remote external route is not eligible for caller-run tools or decisions", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		expect(findEligibleHostsByModel(db, "m", "local-site", { tool_use: true }).ok).toBe(false);
		expect(findEligibleHostsByModel(db, "m", "local-site", { modality: "decision" }).ok).toBe(
			false,
		);
		expect(findAnyRemoteModel(db, "local-site", { tool_use: true }).ok).toBe(false);
		const any = findAnyRemoteModel(db, "local-site", {});
		expect(any.ok && any.hosts[0]?.turnMode).toBe("external");
	});

	it("a host with no models of its own keeps the mode of the remote route it picks", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		const res = resolveModel(undefined, router([]), db, "local-site", {});
		expect(res.kind).toBe("remote");
		if (res.kind === "remote") expect(res.turnMode).toBe("external");
	});

	it("a remote resolution holds only hosts of the picked route's mode", () => {
		insertHost("ext", [
			{ id: "m", route_id: "ext:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		insertHost("nat", [{ id: "m", route_id: "nat:test:m", capabilities: CAPS }]);
		const res = resolveModel("m", router([]), db, "local-site", {});
		expect(res.kind).toBe("remote");
		if (res.kind === "remote") {
			expect(res.turnMode).toBe("external");
			expect(res.hosts.map((h) => h.site_id)).toEqual(["ext"]);
		}
	});

	it("the advertisement schema accepts turn_mode, and an unknown value decodes as absent", () => {
		const parsed = hostModelsSchema.parse([
			{ id: "a", turn_mode: "external" },
			{ id: "b", turn_mode: "something-newer" },
			{ id: "c" },
		]) as Array<{ id: string; turn_mode?: string }>;
		expect(parsed.map((e) => e.turn_mode)).toEqual(["external", undefined, undefined]);
	});
});

function insertWork(id: string, streamId: string, payload: string): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, stream_id, payload, expires_at, source_site, received_at, claim_state, attempt_count, created_at)
		 VALUES (?, 'target-site', 'inference', NULL, ?, ?, ?, ?, 'target-site', ?, 'pending', 0, ?)`,
		[id, id, streamId, payload, new Date(Date.now() + 60_000).toISOString(), now, now],
	);
}

function errorRows(refId: string): Array<{ payload: string }> {
	return db
		.query("SELECT payload FROM durable_work WHERE kind = 'error' AND ref_id = ?")
		.all(refId) as Array<{ payload: string }>;
}

function streamEndRows(streamId: string): Array<{ payload: string }> {
	return db
		.query("SELECT payload FROM durable_work WHERE kind = 'stream_end' AND stream_id = ?")
		.all(streamId) as Array<{ payload: string }>;
}

describe("relay executor refusal (R-ET21)", () => {
	function processorFor(r: ModelRouter) {
		const failures: string[] = [];
		const record = r.recordRouteFailure.bind(r);
		r.recordRouteFailure = (id, info) => {
			failures.push(id);
			record(id, info);
		};
		return {
			processor: new RelayProcessor(
				db,
				"target-site",
				new Map(),
				r,
				logger,
				new TypedEventEmitter(),
			),
			failures,
		};
	}

	const tool = { type: "function", function: { name: "t", description: "d", parameters: {} } };

	it("refuses a relayed request with tool definitions for an external route, without a route failure", async () => {
		const seen: ChatParams[] = [];
		const r = router([{ id: "ext", turnMode: "external" }], seen);
		const { processor, failures } = processorFor(r);
		const id = randomUUID();
		insertWork(
			id,
			randomUUID(),
			JSON.stringify({
				threadId: "t1",
				model: "ext",
				segments: [],
				nowMs: 0,
				tools: [tool],
				timeout_ms: 5_000,
			}),
		);
		const handle = processor.start(10);
		await waitFor(() => errorRows(id).length > 0, { message: "no refusal written" });
		handle.stop();

		const payload = JSON.parse(errorRows(id)[0]?.payload ?? "{}") as {
			error: string;
			retriable: boolean;
			code?: string;
		};
		expect(payload.retriable).toBe(false);
		expect(payload.code).toBe("inference_modality_mismatch");
		expect(payload.error).toContain("external harness");
		expect(seen).toHaveLength(0);
		expect(failures).toEqual([]);
		// The requester rebuilds it as the request-scoped rejection that neither
		// backs off the route nor retries it.
		expect(remoteInferenceError(payload).name).toBe("InferenceModalityMismatchError");
	});

	it("still serves a relayed request without tools on an external route through the existing path", async () => {
		const seen: ChatParams[] = [];
		const r = router([{ id: "ext", turnMode: "external" }], seen);
		const { processor } = processorFor(r);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork(
			id,
			streamId,
			JSON.stringify({
				threadId: "t1",
				model: "ext",
				segments: [],
				nowMs: 0,
				timeout_ms: 5_000,
			}),
		);
		const handle = processor.start(10);
		await waitFor(() => streamEndRows(streamId).length > 0 || errorRows(id).length > 0, {
			message: "no response written",
		});
		handle.stop();
		expect(errorRows(id)).toHaveLength(0);
		expect(seen).toHaveLength(1);
	});

	it("refuses a relayed one-off call with an image for an external route, without a route failure (R-ET14)", async () => {
		const seen: ChatParams[] = [];
		const r = router([{ id: "ext", turnMode: "external" }], seen);
		const { processor, failures } = processorFor(r);
		const id = randomUUID();
		insertWork(
			id,
			randomUUID(),
			JSON.stringify({
				threadId: "t1",
				model: "ext",
				segments: [
					{
						kind: "inline",
						message: {
							role: "user",
							content: [
								{ type: "text", text: "what is this" },
								{ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
							],
						},
					},
				],
				nowMs: 0,
				timeout_ms: 5_000,
			}),
		);
		const handle = processor.start(10);
		await waitFor(() => errorRows(id).length > 0, { message: "no refusal written" });
		handle.stop();

		const payload = JSON.parse(errorRows(id)[0]?.payload ?? "{}") as {
			error: string;
			retriable: boolean;
			code?: string;
		};
		expect(payload.retriable).toBe(false);
		expect(payload.code).toBe("inference_modality_mismatch");
		expect(payload.error).toContain("image");
		expect(seen).toHaveLength(0);
		expect(failures).toEqual([]);
	});

	it("serves tool definitions on a native route as before", async () => {
		const seen: ChatParams[] = [];
		const r = router([{ id: "plain" }], seen);
		const { processor } = processorFor(r);
		const id = randomUUID();
		const streamId = randomUUID();
		insertWork(
			id,
			streamId,
			JSON.stringify({
				threadId: "t1",
				model: "plain",
				segments: [],
				nowMs: 0,
				tools: [tool],
				timeout_ms: 5_000,
			}),
		);
		const handle = processor.start(10);
		await waitFor(() => streamEndRows(streamId).length > 0 || errorRows(id).length > 0, {
			message: "no response written",
		});
		handle.stop();
		expect(errorRows(id)).toHaveLength(0);
		expect(seen).toHaveLength(1);
	});
});

describe("thread stickiness never reuses an external route for caller-run tools (R-ET20)", () => {
	function priorTurnOn(routeId: string, modelId: string): void {
		applyMetricsSchema(db);
		recordTurn(
			db,
			{
				thread_id: "t-sticky",
				model_id: modelId,
				tokens_in: 10,
				tokens_out: 10,
				tokens_cache_write: null,
				tokens_cache_read: null,
				created_at: new Date().toISOString(),
				route_id: routeId,
			},
			"local-site",
		);
	}

	it("a plain request stays sticky on the local external route", () => {
		priorTurnOn("local-site:test:ext", "ext");
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel("ext", r, db, "local-site", {}, { threadId: "t-sticky" });
		expect(res.kind === "local" && res.modelId).toBe("ext");
	});

	it("a request with tools does not stick to the local external route", () => {
		priorTurnOn("local-site:test:ext", "ext");
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel(
			"ext",
			r,
			db,
			"local-site",
			{ tool_use: true },
			{ threadId: "t-sticky" },
		);
		expect(res.kind).toBe("error");
	});

	it("a request with tools does not stick to a remote external route", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		priorTurnOn("new:test:m", "m");
		const res = resolveModel(
			"m",
			router([]),
			db,
			"local-site",
			{ tool_use: true },
			{
				threadId: "t-sticky",
			},
		);
		expect(res.kind).toBe("error");
	});
});

describe("errors name an external-only model truthfully (R-ET20)", () => {
	it("a local external-only model fails a tool request as a capability mismatch, not a wait", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel("ext", r, db, "local-site", { tool_use: true });
		expect(res.kind).toBe("error");
		if (res.kind === "error") {
			expect(res.reason).toBe("capability-mismatch");
			expect(res.error).toContain("external harness");
		}
	});

	it("a remote external-only model fails a tool request as a capability mismatch", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		const res = resolveModel("m", router([]), db, "local-site", { tool_use: true });
		expect(res.kind).toBe("error");
		if (res.kind === "error") {
			expect(res.reason).toBe("capability-mismatch");
			expect(res.error).toContain("external harness");
		}
	});

	it("a pin on a remote external route fails a tool request as a capability mismatch", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		const res = resolveModel(
			"m",
			router([]),
			db,
			"local-site",
			{ tool_use: true },
			{
				pin: { routeId: "new:test:m" },
			},
		);
		expect(res.kind === "error" && res.reason).toBe("capability-mismatch");
	});

	it("a native model on an offline host keeps its existing transient message", () => {
		const old = new Date(Date.now() - 24 * 3600_000).toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[
				"gone",
				"host-gone",
				JSON.stringify([{ id: "m", route_id: "gone:test:m", capabilities: CAPS }]),
				old,
				old,
			],
		);
		const res = resolveModel("m", router([]), db, "local-site", { tool_use: true });
		expect(res.kind === "error" && res.reason).toBe("transient-unavailable");
		if (res.kind === "error") expect(res.error).not.toContain("external harness");
	});

	it("a loop turn without tools is told it cannot use an external route, not that it runs its own tools", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const local = resolveModel("ext", r, db, "local-site", { agent_loop: true });
		expect(local.kind === "error" && local.reason).toBe("capability-mismatch");
		if (local.kind === "error") {
			expect(local.error).toContain("loop turn without tools cannot use external routes");
			expect(local.error).not.toContain("caller runs the tools");
			// The request lacks no capability: it asks for a loop turn, not a whole turn.
			expect(local.unmetCapabilities).toEqual([]);
		}
		const pinned = resolveModel(
			"ext",
			r,
			db,
			"local-site",
			{ agent_loop: true },
			{ pin: { routeId: "local-site:test:ext" } },
		);
		expect(pinned.kind === "error" && pinned.reason).toBe("capability-mismatch");
		if (pinned.kind === "error") {
			expect(pinned.error).toContain("loop turn without tools cannot use external routes");
			expect(pinned.error).not.toContain("caller runs the tools");
			expect(pinned.unmetCapabilities).toEqual([]);
		}
	});

	it("a tool-running caller keeps the caller-runs-tools reason", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel("ext", r, db, "local-site", { tool_use: true, agent_loop: true });
		if (res.kind === "error") {
			expect(res.error).toContain("caller runs the tools");
			expect(res.error).not.toContain("loop turn without tools");
		}
		expect(res.kind).toBe("error");
	});
});

// Step 9 S4 (D9-1): `whole_turn` admits an external route for a run's first
// resolution (`firstResolution`). Nothing sets either yet; these pin every
// exclusion site both ways.
describe("whole_turn admission flag (D9-1, R-ET20)", () => {
	const WT = { tool_use: true, whole_turn: true } as const;
	const FIRST = { firstResolution: true } as const;

	it("turnModeExcludes: the flag lifts tool_use only", () => {
		expect(turnModeExcludes("external", WT)).toBe(false);
		expect(turnModeExcludes("external", { whole_turn: true })).toBe(false);
		expect(turnModeExcludes("external", { tool_use: true })).toBe(true);
		expect(turnModeExcludes("external", { ...WT, caller_runs_tools: true })).toBe(true);
		expect(turnModeExcludes("external", { caller_runs_tools: true, whole_turn: true })).toBe(true);
		expect(turnModeExcludes("external", { modality: "decision", whole_turn: true })).toBe(true);
		expect(turnModeExcludes("external", { whole_turn: false, tool_use: true })).toBe(true);
		expect(turnModeExcludes("native", { caller_runs_tools: true, whole_turn: true })).toBe(false);
	});

	it("listEligible admits the external route with the flag, never for caller-run tools", () => {
		const r = router([{ id: "native" }, { id: "ext", turnMode: "external" }]);
		expect(r.listEligible(WT).map((b) => b.id)).toEqual(["native", "ext"]);
		expect(r.listEligible({ caller_runs_tools: true, whole_turn: true }).map((b) => b.id)).toEqual([
			"native",
		]);
	});

	it("getEarliestCapableRecovery counts an external route in backoff only with the flag", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		r.recordRouteFailure("ext", { errorKind: "server" });
		expect(r.getEarliestCapableRecovery({ tool_use: true })).toBeNull();
		expect(r.getEarliestCapableRecovery(WT)).not.toBeNull();
	});

	it("local resolution picks the external route with the flag", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel("ext", r, db, "local-site", WT, FIRST);
		expect(res.kind === "local" && res.turnMode).toBe("external");
	});

	it("a pin on a local or remote external route resolves with the flag", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const local = resolveModel("ext", r, db, "local-site", WT, {
			...FIRST,
			pin: { routeId: "local-site:test:ext" },
		});
		expect(local.kind === "local" && local.turnMode).toBe("external");
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		const remote = resolveModel("m", router([]), db, "local-site", WT, {
			...FIRST,
			pin: { routeId: "new:test:m" },
		});
		expect(remote.kind === "remote" && remote.turnMode).toBe("external");
	});

	it("a pin on an external route still fails caller-run tools with the flag set by mistake", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const res = resolveModel(
			"ext",
			r,
			db,
			"local-site",
			{ caller_runs_tools: true, whole_turn: true },
			{ ...FIRST, pin: { routeId: "local-site:test:ext" } },
		);
		expect(res.kind === "error" && res.reason).toBe("capability-mismatch");
	});

	it("remote lookups admit an external route with the flag, never for decisions", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
			{
				id: "j",
				route_id: "new:test:j",
				turn_mode: "external",
				capabilities: { ...CAPS, modality: "decision" },
			},
		]);
		const found = findEligibleHostsByModel(db, "m", "local-site", WT);
		expect(found.ok && found.hosts[0]?.turnMode).toBe("external");
		const any = findAnyRemoteModel(db, "local-site", WT);
		expect(any.ok && any.hosts[0]?.turnMode).toBe("external");
		expect(
			findEligibleHostsByModel(db, "j", "local-site", { modality: "decision", whole_turn: true })
				.ok,
		).toBe(false);
		expect(
			findAnyRemoteModel(db, "local-site", { caller_runs_tools: true, whole_turn: true }).ok,
		).toBe(false);
	});

	it("stickiness reuses a local or remote external route with the flag", () => {
		applyMetricsSchema(db);
		const turn = (routeId: string, modelId: string) =>
			recordTurn(
				db,
				{
					thread_id: `t-${modelId}`,
					model_id: modelId,
					tokens_in: 1,
					tokens_out: 1,
					tokens_cache_write: null,
					tokens_cache_read: null,
					created_at: new Date().toISOString(),
					route_id: routeId,
				},
				"local-site",
			);
		turn("local-site:test:ext", "ext");
		const local = resolveModel(
			"ext",
			router([{ id: "ext", turnMode: "external" }]),
			db,
			"local-site",
			WT,
			{ ...FIRST, threadId: "t-ext" },
		);
		expect(local.kind === "local" && local.modelId).toBe("ext");
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		turn("new:test:m", "m");
		const remote = resolveModel("m", router([]), db, "local-site", WT, {
			...FIRST,
			threadId: "t-m",
		});
		expect(remote.kind === "remote" && remote.turnMode).toBe("external");
	});

	it("a failover walk inside a running turn keeps excluding, even with the flag set by mistake", () => {
		const r = router([
			{ id: "a-ext", turnMode: "external", logicalModel: "shared" },
			{ id: "b-native", logicalModel: "shared" },
		]);
		const first = resolveModel("shared", r, db, "local-site", WT, {
			...FIRST,
			excludeRouteIds: new Set(["local-site:test:b-native"]),
		});
		expect(first.kind === "local" && first.modelId).toBe("a-ext");
		const walk = resolveModel("shared", r, db, "local-site", WT, {
			...FIRST,
			sameLogicalModelOnly: true,
		});
		expect(walk.kind === "local" && walk.modelId).toBe("b-native");
		const onlyExt = resolveModel(
			"a-ext",
			router([{ id: "a-ext", turnMode: "external" }]),
			db,
			"local-site",
			WT,
			{
				...FIRST,
				sameLogicalModelOnly: true,
			},
		);
		expect(onlyExt.kind === "error" && onlyExt.reason).toBe("capability-mismatch");
	});

	it("the sticky local check itself honours the flag", () => {
		applyMetricsSchema(db);
		recordTurn(
			db,
			{
				thread_id: "t-s",
				model_id: "b-ext",
				tokens_in: 1,
				tokens_out: 1,
				tokens_cache_write: null,
				tokens_cache_read: null,
				created_at: new Date().toISOString(),
				route_id: "local-site:test:b-ext",
			},
			"local-site",
		);
		const r = router([
			{ id: "a-native", logicalModel: "shared" },
			{ id: "b-ext", turnMode: "external", logicalModel: "shared" },
		]);
		const ranked = resolveModel("b-ext", r, db, "local-site", WT, FIRST);
		expect(ranked.kind === "local" && ranked.modelId).toBe("b-ext");
		const sticky = resolveModel("b-ext", r, db, "local-site", WT, { ...FIRST, threadId: "t-s" });
		expect(sticky.kind === "local" && sticky.modelId).toBe("b-ext");
		const without = resolveModel(
			"b-ext",
			r,
			db,
			"local-site",
			{ tool_use: true },
			{
				...FIRST,
				threadId: "t-s",
			},
		);
		expect(without.kind === "local" && without.modelId).toBe("a-native");
	});

	it("an external-only model on an offline host waits instead of mismatching with the flag", () => {
		const old = new Date(Date.now() - 24 * 3600_000).toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[
				"gone",
				"host-gone",
				JSON.stringify([
					{ id: "m", route_id: "gone:test:m", turn_mode: "external", capabilities: CAPS },
				]),
				old,
				old,
			],
		);
		const without = resolveModel("m", router([]), db, "local-site", { tool_use: true });
		expect(without.kind === "error" && without.reason).toBe("capability-mismatch");
		const res = resolveModel("m", router([]), db, "local-site", WT, FIRST);
		expect(res.kind === "error" && res.reason).toBe("transient-unavailable");
		if (res.kind === "error") expect(res.error).toContain('host "host-gone" offline');
	});

	it("a local external route in backoff is named with the flag", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		r.recordRouteFailure("ext", { errorKind: "server" });
		const res = resolveModel("ext", r, db, "local-site", WT, FIRST);
		expect(res.kind === "error" && res.reason).toBe("transient-unavailable");
		if (res.kind === "error") expect(res.error).toContain("local-site:test:ext: backoff until");
	});

	it("unavailable-route text never names an external route for caller-run tools", () => {
		const old = new Date(Date.now() - 24 * 3600_000).toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[
				"gone",
				"host-gone",
				JSON.stringify([{ id: "ext", route_id: "gone:test:ext", capabilities: CAPS }]),
				old,
				old,
			],
		);
		const r = router([{ id: "ext", turnMode: "external" }]);
		r.recordRouteFailure("ext", { errorKind: "server" });
		const res = resolveModel(
			"ext",
			r,
			db,
			"local-site",
			{
				caller_runs_tools: true,
				whole_turn: true,
			},
			FIRST,
		);
		expect(res.kind === "error" && res.reason).toBe("transient-unavailable");
		if (res.kind === "error") {
			expect(res.error).toContain("gone:test:ext");
			expect(res.error).not.toContain("local-site:test:ext");
		}
	});

	it("the flag is not a capability: a backend with no capability record still resolves", () => {
		const solo = chatBackend();
		const r = new ModelRouter(new Map([["solo", solo]]), "solo");
		(r as unknown as { effectiveCaps: Map<string, unknown> }).effectiveCaps.delete("solo");
		expect(r.getEffectiveCapabilities("solo")).toBeFalsy();
		const plain = resolveModel("solo", r, db, "local-site", {});
		const res = resolveModel("solo", r, db, "local-site", { whole_turn: true }, FIRST);
		expect(res).toEqual(plain);
	});

	it("without the flag the error texts are exactly today's", () => {
		const r = router([{ id: "ext", turnMode: "external" }]);
		const only = resolveModel("ext", r, db, "local-site", { tool_use: true });
		expect(only).toEqual({
			kind: "error",
			error:
				'Model "ext" is served only by routes that run whole turns in an external harness; they serve neither requests whose caller runs the tools nor decision calls',
			reason: "capability-mismatch",
			unmetCapabilities: ["tool_use"],
			alternatives: [],
		});
		const pinned = resolveModel(
			"ext",
			r,
			db,
			"local-site",
			{ tool_use: true },
			{ pin: { routeId: "local-site:test:ext" } },
		);
		expect(pinned).toEqual({
			kind: "error",
			error:
				'Pinned route "local-site:test:ext" runs whole turns in an external harness; it serves neither requests whose caller runs the tools nor decision calls',
			reason: "capability-mismatch",
			unmetCapabilities: ["tool_use"],
			alternatives: [],
		});
	});

	it("the flag without firstResolution gives exactly today's result (inline substitute shape)", () => {
		const only = router([{ id: "ext", turnMode: "external" }]);
		expect(resolveModel("ext", only, db, "local-site", WT)).toEqual(
			resolveModel("ext", only, db, "local-site", { tool_use: true }),
		);
		const shared = router([
			{ id: "a-ext", turnMode: "external", logicalModel: "shared" },
			{ id: "b-native", logicalModel: "shared" },
		]);
		const flagged = resolveModel("shared", shared, db, "local-site", WT);
		expect(flagged).toEqual(resolveModel("shared", shared, db, "local-site", { tool_use: true }));
		expect(flagged.kind === "local" && flagged.modelId).toBe("b-native");
	});

	it("firstResolution with sameLogicalModelOnly drops the flag", () => {
		const only = router([{ id: "ext", turnMode: "external" }]);
		const walk = resolveModel("ext", only, db, "local-site", WT, {
			...FIRST,
			sameLogicalModelOnly: true,
		});
		expect(walk).toEqual(
			resolveModel(
				"ext",
				only,
				db,
				"local-site",
				{ tool_use: true },
				{ sameLogicalModelOnly: true },
			),
		);
		expect(walk.kind === "error" && walk.reason).toBe("capability-mismatch");
	});

	// #1085 piece 14d (R-ET34): a failover walk at a step boundary may continue on an
	// external route; mid-step (no atStepBoundary) it still drops the flag.
	it("a failover walk marked atStepBoundary keeps the flag and may pick an external route", () => {
		const only = router([{ id: "ext", turnMode: "external" }]);
		const walk = resolveModel("ext", only, db, "local-site", WT, {
			sameLogicalModelOnly: true,
			atStepBoundary: true,
		});
		expect(walk.kind === "local" && walk.modelId).toBe("ext");
		expect(walk.kind === "local" && walk.turnMode).toBe("external");
		const midStep = resolveModel("ext", only, db, "local-site", WT, { sameLogicalModelOnly: true });
		expect(midStep.kind === "error" && midStep.reason).toBe("capability-mismatch");
	});

	it("an offline external-only model waits with firstResolution, mismatches with the flag alone", () => {
		const old = new Date(Date.now() - 24 * 3600_000).toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[
				"gone",
				"host-gone",
				JSON.stringify([
					{ id: "m", route_id: "gone:test:m", turn_mode: "external", capabilities: CAPS },
				]),
				old,
				old,
			],
		);
		const first = resolveModel("m", router([]), db, "local-site", WT, FIRST);
		expect(first.kind === "error" && first.reason).toBe("transient-unavailable");
		const alone = resolveModel("m", router([]), db, "local-site", WT);
		expect(alone.kind === "error" && alone.reason).toBe("capability-mismatch");
	});
});

// Step 9 S5b: a loop marks its requirements (`agent_loop`) instead of the
// exclusion being inferred from its tools, so a loop turn without tools never
// lands on an external route without `whole_turn` (R-ET20, R-ET34).
describe("agent_loop mark (S5b)", () => {
	const LOOP = { agent_loop: true } as const;
	const FIRST = { firstResolution: true } as const;

	it("markAgentLoop marks every loop and never keeps whole_turn on a run without tools", () => {
		expect(markAgentLoop(undefined, false)).toEqual({ agent_loop: true });
		expect(markAgentLoop({ tool_use: true, whole_turn: true }, false)).toEqual({
			tool_use: true,
			whole_turn: true,
			agent_loop: true,
		});
		const poke = markAgentLoop({ vision: true, whole_turn: true }, true);
		expect(poke).toEqual({ vision: true, agent_loop: true });
		expect(turnModeExcludes("external", poke)).toBe(true);
	});

	it("turnModeExcludes: the mark excludes an external route unless whole_turn is set", () => {
		expect(turnModeExcludes("external", LOOP)).toBe(true);
		expect(turnModeExcludes("external", { ...LOOP, whole_turn: false })).toBe(true);
		expect(turnModeExcludes("external", { ...LOOP, whole_turn: true })).toBe(false);
		expect(turnModeExcludes("native", LOOP)).toBe(false);
		expect(turnModeExcludes("external", {})).toBe(false);
	});

	it("a loop resolution without tools skips a local external route for a native sibling", () => {
		const r = router([
			{ id: "a-ext", turnMode: "external", logicalModel: "shared" },
			{ id: "b-native", logicalModel: "shared" },
		]);
		const res = resolveModel("shared", r, db, "local-site", LOOP);
		expect(res.kind === "local" && res.modelId).toBe("b-native");
		const wt = resolveModel("shared", r, db, "local-site", { ...LOOP, whole_turn: true }, FIRST);
		expect(wt.kind === "local" && wt.modelId).toBe("a-ext");
	});

	it("a loop resolution without tools skips a remote external route", () => {
		insertHost("new", [
			{ id: "m", route_id: "new:test:m", turn_mode: "external", capabilities: CAPS },
		]);
		const res = resolveModel("m", router([]), db, "local-site", LOOP);
		expect(res.kind === "error" && res.reason).toBe("capability-mismatch");
		expect(findEligibleHostsByModel(db, "m", "local-site", LOOP).ok).toBe(false);
		expect(findAnyRemoteModel(db, "local-site", LOOP).ok).toBe(false);
	});

	it("unavailable-route text never names an external route for a loop without tools", () => {
		const old = new Date(Date.now() - 24 * 3600_000).toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[
				"gone",
				"host-gone",
				JSON.stringify([{ id: "ext", route_id: "gone:test:ext", capabilities: CAPS }]),
				old,
				old,
			],
		);
		const r = router([{ id: "ext", turnMode: "external" }]);
		r.recordRouteFailure("ext", { errorKind: "server" });
		const res = resolveModel("ext", r, db, "local-site", LOOP);
		expect(res.kind === "error" && res.reason).toBe("transient-unavailable");
		if (res.kind === "error") {
			expect(res.error).toContain("gone:test:ext");
			expect(res.error).not.toContain("local-site:test:ext");
		}
	});

	it("the mark is not a capability: a backend with no capability record resolves as without it", () => {
		const solo = chatBackend();
		const r = new ModelRouter(new Map([["solo", solo]]), "solo");
		(r as unknown as { effectiveCaps: Map<string, unknown> }).effectiveCaps.delete("solo");
		const plain = resolveModel("solo", r, db, "local-site", {});
		expect(resolveModel("solo", r, db, "local-site", LOOP)).toEqual(plain);
		const tools = resolveModel("solo", r, db, "local-site", { tool_use: true });
		expect(resolveModel("solo", r, db, "local-site", { ...LOOP, tool_use: true })).toEqual(tools);
	});

	it("without an external route the mark changes no result, text, reason or recovery", () => {
		applyMetricsSchema(db);
		const shapes: Array<Record<string, boolean>> = [{}, { tool_use: true }, { vision: true }];
		const old = new Date(Date.now() - 24 * 3600_000).toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[
				"gone",
				"host-gone",
				JSON.stringify([{ id: "off", route_id: "gone:test:off", capabilities: CAPS }]),
				old,
				old,
			],
		);
		insertHost("live", [{ id: "rem", route_id: "live:test:rem", capabilities: CAPS }]);
		const r = router([
			{ id: "a", logicalModel: "shared" },
			{ id: "b", logicalModel: "shared" },
			{ id: "cool" },
		]);
		r.recordRouteFailure("cool", { errorKind: "server" });
		for (const shape of shapes) {
			for (const hint of [undefined, "shared", "cool", "off", "rem", "nope"]) {
				for (const prefs of [undefined, { threadId: "t" }, { sameLogicalModelOnly: true }]) {
					const strip = (x: ReturnType<typeof resolveModel>) => {
						const { backend: _b, ...rest } = x as { backend?: unknown };
						return rest;
					};
					expect(
						strip(resolveModel(hint, r, db, "local-site", { ...shape, agent_loop: true }, prefs)),
					).toEqual(strip(resolveModel(hint, r, db, "local-site", shape, prefs)));
				}
			}
		}
		expect(r.getEarliestCapableRecovery(LOOP)).toBe(r.getEarliestCapableRecovery({}));
		expect(r.listEligible(LOOP).map((b) => b.id)).toEqual(r.listEligible({}).map((b) => b.id));
	});
});
