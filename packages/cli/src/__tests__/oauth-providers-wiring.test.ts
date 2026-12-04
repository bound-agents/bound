import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { createOAuthProvidersWiring, routerIdsForBackend } from "../commands/start/oauth-providers";

/** Web-UI OAuth login wiring (#329): declared-backend listing and the post-login hook. */

function router(backends: Record<string, { refreshAuth?: () => Promise<boolean> }>) {
	return {
		listAllBackendIds: () => Object.keys(backends),
		tryGetBackend: (id: string) =>
			(backends[id] as unknown as ReturnType<import("@bound/llm").ModelRouter["tryGetBackend"]>) ??
			null,
	};
}

const CONFIG = {
	backends: [
		{ id: "copilot", provider: "github-copilot" },
		{ id: "codex", provider: "chatgpt-oauth", token_store_path: "alt/chatgpt.json" },
		{ id: "opus", provider: "bedrock" },
	],
} as unknown as Parameters<
	typeof createOAuthProvidersWiring
>[0]["getModelBackends"] extends () => infer R
	? R
	: never;

describe("routerIdsForBackend", () => {
	it("matches the id and its namespace expansions but not a longer declared id's", () => {
		expect(
			routerIdsForBackend("ns", ["ns", "ns-a", "ns-2", "ns-2-b", "other"], ["ns", "ns-2"]),
		).toEqual(["ns", "ns-a"]);
	});
});

describe("createOAuthProvidersWiring", () => {
	it("lists every declared backend and resolves OAuth token store paths against configDir", () => {
		const wiring = createOAuthProvidersWiring({
			getModelBackends: () => CONFIG,
			modelRouter: router({}),
			configDir: "/cfg",
		});
		expect(wiring.listBackends()).toEqual([
			{
				id: "copilot",
				provider: "github-copilot",
				tokenStorePath: resolve("/cfg/copilot-auth.json"),
			},
			{ id: "codex", provider: "chatgpt-oauth", tokenStorePath: resolve("/cfg/alt/chatgpt.json") },
			{ id: "opus", provider: "bedrock" },
		]);
	});

	it("calls refreshAuth once on the first live instance of the backend", async () => {
		const calls: string[] = [];
		const wiring = createOAuthProvidersWiring({
			getModelBackends: () => CONFIG,
			modelRouter: router({
				"copilot-gpt-5": {
					refreshAuth: async () => {
						calls.push("gpt-5");
						return true;
					},
				},
				"copilot-claude": {
					refreshAuth: async () => {
						calls.push("claude");
						return true;
					},
				},
			}),
			configDir: "/cfg",
			reloadModelBackends: async () => {
				calls.push("reload");
			},
		});
		expect(await wiring.onTokensSaved("copilot")).toBe(true);
		expect(calls).toEqual(["gpt-5"]);
	});

	it("reloads the router when the backend has no live instance (no tokens at boot)", async () => {
		let reloads = 0;
		const wiring = createOAuthProvidersWiring({
			getModelBackends: () => CONFIG,
			modelRouter: router({ opus: {} }),
			configDir: "/cfg",
			reloadModelBackends: async () => {
				reloads++;
			},
		});
		expect(await wiring.onTokensSaved("codex")).toBe(true);
		expect(reloads).toBe(1);
	});

	it("reports false when there is neither a live instance nor a reload hook", async () => {
		const wiring = createOAuthProvidersWiring({
			getModelBackends: () => CONFIG,
			modelRouter: router({}),
			configDir: "/cfg",
		});
		expect(await wiring.onTokensSaved("codex")).toBe(false);
	});
});

describe("createOAuthCallbackRelayWiring (#329 spoke-relayed callback capture)", () => {
	const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
	const { applySchema } = require("@bound/core") as typeof import("@bound/core");
	const { createOAuthCallbackRelayWiring } =
		require("../commands/start/oauth-providers") as typeof import("../commands/start/oauth-providers");

	const NOW = Date.parse("2026-12-04T12:00:00.000Z");

	function db() {
		const d = new Database(":memory:");
		applySchema(d);
		const host = (id: string, name: string, onlineAgoMs: number | null, spool: number) =>
			d.run(
				"INSERT INTO hosts (site_id, host_name, version, online_at, work_spool_capable, modified_at, deleted) VALUES (?, ?, '1', ?, ?, ?, 0)",
				[
					id,
					name,
					onlineAgoMs === null ? null : new Date(NOW - onlineAgoMs).toISOString(),
					spool,
					new Date(NOW).toISOString(),
				],
			);
		host("hub", "polaris", 0, 1);
		host("laptop", "kara-mbp", 10_000, 1);
		host("desk", "MSI", 60_000, 1);
		host("stale", "old", 10 * 60_000, 1);
		host("legacy", "legacy", 0, 0);
		return d;
	}

	function wiring(answer: unknown = { stdout: "" }) {
		const sent: Array<{ target: string; kind: string; payload: unknown }> = [];
		const w = createOAuthCallbackRelayWiring({
			db: db(),
			siteId: "hub",
			optionalConfig: {} as never,
			now: () => NOW,
			routeRequest: ((_db: unknown, p: { targetSiteId: string; kind: string; payload: string }) => {
				sent.push({ target: p.targetSiteId, kind: p.kind, payload: JSON.parse(p.payload) });
				return { path: "spool", id: `req-${sent.length}` };
			}) as never,
			awaitResponse: (async () => answer) as never,
			captureHost: {
				listen: (payload) => ({ listening: payload.action === "start" }),
				stopAll: () => {},
			},
		});
		return { w, sent };
	}

	it("lists live work-spool peers, freshest first, excluding this host", () => {
		expect(wiring().w.relay.listHosts()).toEqual([
			{ siteId: "laptop", hostName: "kara-mbp" },
			{ siteId: "desk", hostName: "MSI" },
		]);
	});

	it("relays listen/stop over oauth_callback_listen and validates the answer", async () => {
		const { w, sent } = wiring({ listening: true });
		expect(await w.relay.listen("laptop", { session_id: "s", state: "st", ttl_ms: 1000 })).toEqual({
			listening: true,
		});
		await w.relay.stop("laptop", "s");
		expect(sent).toEqual([
			{
				target: "laptop",
				kind: "oauth_callback_listen",
				payload: { action: "start", session_id: "s", state: "st", ttl_ms: 1000 },
			},
			{
				target: "laptop",
				kind: "oauth_callback_listen",
				payload: { action: "stop", session_id: "s" },
			},
		]);
	});

	it("rejects a malformed listen answer", async () => {
		const { w } = wiring({ listening: "yes" });
		await expect(
			w.relay.listen("laptop", { session_id: "s", state: "st", ttl_ms: 1000 }),
		).rejects.toThrow("Invalid oauth_callback_listen answer");
	});

	it("routes deliveries to the registered session consumer", async () => {
		const { w } = wiring();
		await expect(
			w.consumer.deliver({ session_id: "s", state: "st", code: "c" }, "laptop"),
		).rejects.toThrow("no OAuth login session consumer");
		const seen: unknown[] = [];
		w.relay.onDeliver(async (p, src) => {
			seen.push({ p, src });
		});
		await w.consumer.deliver({ session_id: "s", state: "st", code: "c" }, "laptop");
		expect(seen).toEqual([{ p: { session_id: "s", state: "st", code: "c" }, src: "laptop" }]);
		expect(
			await w.consumer.listen({ action: "start", session_id: "s", state: "st", ttl_ms: 1 }, "hub"),
		).toEqual({ listening: true });
	});
});
