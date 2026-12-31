/**
 * #1086 (R-ET2): a host advertises an external route's turn mode, a native
 * route's advertisement is unchanged, and the field survives replication to a
 * peer that reads it for routing.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { resolveModel } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase } from "@bound/core";
import {
	type BackendConfig,
	createModelRouter,
	type LLMBackend,
	ModelRouter,
	type StreamChunk,
} from "@bound/llm";
import { type ChangeLogEntry, createLogger } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { findEligibleHostsByModel } from "../../../agent/src/relay-router";
import { advertiseLocalModels } from "../commands/start/inference";

const SPOKE = "site-spoke";
const HUB = "site-hub";
let spoke: Database;
let hub: Database;

function backend(): LLMBackend {
	return {
		chat: async function* () {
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
	} as LLMBackend;
}

function spokeRouter(entries: Array<{ id: string; turnMode?: BackendConfig["turnMode"] }>) {
	return new ModelRouter(
		new Map(entries.map((e) => [e.id, backend()])),
		entries[0]?.id ?? "",
		undefined,
		new Map(
			entries.map((e) => [
				e.id,
				{
					id: e.id,
					provider: "test",
					model: e.id,
					...(e.turnMode ? { turnMode: e.turnMode } : {}),
				},
			]),
		),
		undefined,
		Date.now,
		new Map(
			entries.map((e) => [e.id, { routeId: `${SPOKE}:test:${e.id}`, reasoningOrigin: e.id }]),
		),
	);
}

beforeEach(() => {
	spoke = createDatabase(":memory:");
	hub = createDatabase(":memory:");
	applySchema(spoke);
	applySchema(hub);
	const now = new Date(Date.now() - 1_000).toISOString();
	for (const db of [spoke, hub]) {
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, models, deleted) VALUES (?, ?, ?, ?, '[]', 0)",
			[SPOKE, "spoke", now, now],
		);
	}
});
afterEach(() => {
	spoke.close();
	hub.close();
});

function advertise(router: ModelRouter): Array<Record<string, unknown>> {
	const shared = {
		backends: router.listBackends().map((b) => ({ id: b.id, provider: "test", model: b.id })),
		default: router.listBackends()[0]?.id ?? "",
	};
	const ctx = {
		db: spoke,
		siteId: SPOKE,
		logger: createLogger("test", "1086"),
		config: { modelBackends: shared },
	} as unknown as AppContext;
	advertiseLocalModels(ctx, router as never, shared as never);
	const row = spoke.query("SELECT models FROM hosts WHERE site_id = ?").get(SPOKE) as {
		models: string;
	};
	return JSON.parse(row.models) as Array<Record<string, unknown>>;
}

function syncSpokeToHub(): void {
	const changes = spoke
		.query("SELECT * FROM change_log WHERE table_name = 'hosts' AND row_id = ? ORDER BY hlc")
		.all(SPOKE) as ChangeLogEntry[];
	for (const change of changes) applyLWWReducer(hub, change);
}

it("a native route's advertisement carries no turn_mode key", () => {
	const models = advertise(spokeRouter([{ id: "plain" }]));
	expect(models).toHaveLength(1);
	expect(Object.hasOwn(models[0] ?? {}, "turn_mode")).toBe(false);
});

it("an external route's advertisement carries turn_mode: external", () => {
	const models = advertise(spokeRouter([{ id: "plain" }, { id: "ext", turnMode: "external" }]));
	expect(models.find((m) => m.id === "ext")?.turn_mode).toBe("external");
	expect(Object.hasOwn(models.find((m) => m.id === "plain") ?? {}, "turn_mode")).toBe(false);
});

it("a peer reads the replicated turn mode and routes by it", () => {
	advertise(spokeRouter([{ id: "ext", turnMode: "external" }]));
	syncSpokeToHub();
	const plain = findEligibleHostsByModel(hub, "ext", HUB, {});
	expect(plain.ok && plain.hosts[0]?.turnMode).toBe("external");
	expect(findEligibleHostsByModel(hub, "ext", HUB, { tool_use: true }).ok).toBe(false);
	const empty = createModelRouter({ backends: [], default: "" });
	const res = resolveModel("ext", empty, hub, HUB, {});
	expect(res.kind).toBe("remote");
	if (res.kind === "remote") expect(res.turnMode).toBe("external");
	const withTools = resolveModel("ext", empty, hub, HUB, { tool_use: true });
	expect(withTools.kind).toBe("error");
});
