/**
 * #1080: a restarting host must not publish a model list without the models
 * its still-loading namespace served before the restart. Two hosts: the
 * restarting spoke advertises, its hosts row replicates to a hub with no local
 * backends, and the hub resolves the model.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { resolveModel } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase } from "@bound/core";
import { createModelRouter } from "@bound/llm";
import { type ChangeLogEntry, createLogger } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { BedrockNamespaceDriver } from "../../../llm/src/drivers/bedrock-namespace";
import { advertiseLocalModels } from "../commands/start/inference";

const SPOKE = "site-spoke";
const HUB = "site-hub";
const PREVIOUS = "bedrock-main-anthropic.claude-opus-5-6";
let spoke: Database;
let hub: Database;

function previousEntry(extra: Record<string, unknown> = {}) {
	return {
		id: PREVIOUS,
		logical_model: "claude-opus-5-6",
		capabilities: { max_context: 200000 },
		...extra,
	};
}

beforeEach(() => {
	spoke = createDatabase(":memory:");
	hub = createDatabase(":memory:");
	applySchema(spoke);
	applySchema(hub);
	const now = new Date(Date.now() - 60_000).toISOString();
	for (const db of [spoke, hub]) {
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, models, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[SPOKE, "spoke", now, now, JSON.stringify([previousEntry()])],
		);
	}
});
afterEach(() => {
	spoke.close();
	hub.close();
});

/** The spoke right after a restart: Bedrock placeholder registered, lineup still loading. */
function restartingSpoke() {
	const shared = {
		backends: [{ id: "bedrock-main", provider: "bedrock", region: "us-east-1" }],
		default: "bedrock-main",
	};
	const router = createModelRouter({ backends: [], default: "bedrock-main" });
	router.addDynamicBackend(
		"bedrock-main",
		new BedrockNamespaceDriver({
			namespaceId: "bedrock-main",
			region: "us-east-1",
			fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
		}),
		{ streaming: true, tool_use: true, system_prompt: true, prompt_caching: true, vision: true },
	);
	router.markNotReady("bedrock-main");
	const ctx = {
		db: spoke,
		siteId: SPOKE,
		logger: createLogger("test", "1080"),
		config: { modelBackends: shared },
	} as unknown as AppContext;
	return { router, ctx, shared };
}

function syncSpokeToHub(): void {
	const changes = spoke
		.query("SELECT * FROM change_log WHERE table_name = 'hosts' AND row_id = ? ORDER BY hlc")
		.all(SPOKE) as ChangeLogEntry[];
	for (const change of changes) applyLWWReducer(hub, change);
}

function hubResolve(model: string) {
	const empty = createModelRouter({ backends: [], default: "" });
	return resolveModel(model, empty, hub, HUB);
}

it("keeps a pending namespace's previous models advertised as loading", () => {
	const { router, ctx, shared } = restartingSpoke();
	expect(router.listPendingLineupIds()).toEqual(["bedrock-main"]);
	advertiseLocalModels(ctx, router, shared as never);
	const row = spoke.query("SELECT models FROM hosts WHERE site_id = ?").get(SPOKE) as {
		models: string;
	};
	const models = JSON.parse(row.models) as Array<{ id: string; loading_until?: string }>;
	expect(models.find((m) => m.id === PREVIOUS)?.loading_until).toBeString();
});

it("a peer resolves the restarting host's model as transient while its partial list is synced", () => {
	const { router, ctx, shared } = restartingSpoke();
	advertiseLocalModels(ctx, router, shared as never);
	syncSpokeToHub();
	const resolution = hubResolve(PREVIOUS);
	expect(resolution.kind).toBe("error");
	if (resolution.kind === "error") expect(resolution.reason).toBe("transient-unavailable");
});

it("a model removed everywhere still resolves as unknown-model", () => {
	const { router, ctx, shared } = restartingSpoke();
	advertiseLocalModels(ctx, router, shared as never);
	syncSpokeToHub();
	const resolution = hubResolve("bedrock-main-anthropic.claude-gone-1");
	expect(resolution.kind === "error" && resolution.reason).toBe("unknown-model");
});

it("an expired loading entry no longer defers unknown-model", () => {
	const expired = new Date(Date.now() - 1_000).toISOString();
	hub.run("UPDATE hosts SET models = ? WHERE site_id = ?", [
		JSON.stringify([previousEntry({ loading_until: expired })]),
		SPOKE,
	]);
	const resolution = hubResolve(PREVIOUS);
	expect(resolution.kind === "error" && resolution.reason).toBe("unknown-model");
});

it("a live loading entry is never chosen as a route", () => {
	const until = new Date(Date.now() + 60_000).toISOString();
	hub.run("UPDATE hosts SET models = ?, modified_at = ? WHERE site_id = ?", [
		JSON.stringify([previousEntry({ loading_until: until })]),
		new Date().toISOString(),
		SPOKE,
	]);
	const resolution = hubResolve(PREVIOUS);
	expect(resolution.kind).toBe("error");
});

it("a second restart gives carried entries a fresh deadline", () => {
	const expired = new Date(Date.now() - 1_000).toISOString();
	spoke.run("UPDATE hosts SET models = ? WHERE site_id = ?", [
		JSON.stringify([previousEntry({ loading_until: expired })]),
		SPOKE,
	]);
	const { router, ctx, shared } = restartingSpoke();
	advertiseLocalModels(ctx, router, shared as never);
	syncSpokeToHub();
	const resolution = hubResolve(PREVIOUS);
	expect(resolution.kind === "error" && resolution.reason).toBe("transient-unavailable");
});

it("the peer routes to the model once the full list syncs after the partial one", () => {
	const { router, ctx, shared } = restartingSpoke();
	advertiseLocalModels(ctx, router, shared as never);
	syncSpokeToHub();
	expect(hubResolve(PREVIOUS).kind).toBe("error");

	const driver = router.tryGetBackend("bedrock-main");
	if (!driver) throw new Error("placeholder missing");
	router.addDynamicBackend(PREVIOUS, driver, {
		streaming: true,
		tool_use: true,
		system_prompt: true,
		prompt_caching: true,
		vision: true,
		max_context: 200000,
	} as never);
	router.clearNotReady(PREVIOUS);
	router.removeBackend("bedrock-main");
	awaitNextMillisecond();
	advertiseLocalModels(ctx, router, shared as never);
	syncSpokeToHub();
	expect(hubResolve(PREVIOUS).kind).toBe("remote");
});

/** Last-writer-wins needs the second advertisement to carry a later timestamp. */
function awaitNextMillisecond(): void {
	Bun.sleepSync(2);
}
