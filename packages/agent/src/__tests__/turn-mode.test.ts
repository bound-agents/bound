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
} from "@bound/llm";
import { hostModelsSchema, type Logger, TypedEventEmitter } from "@bound/shared";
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
});
