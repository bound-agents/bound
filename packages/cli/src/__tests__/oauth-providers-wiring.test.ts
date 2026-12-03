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
