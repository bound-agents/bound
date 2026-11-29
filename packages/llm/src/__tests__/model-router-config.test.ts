import { describe, expect, it } from "bun:test";
import { AnthropicDriver } from "../drivers/anthropic";
import { ChatGptOAuthDriver } from "../drivers/chatgpt-oauth/driver";
import { OpenAICompatibleDriver } from "../drivers/openai-compatible";
import { OpenCodeGoDriver } from "../drivers/opencode-go";
import { createModelRouter } from "../model-router";
import type { ModelBackendsConfig } from "../types";

// createBackendFromConfig is the dominant uncovered block in model-router.ts:
// the per-provider driver-construction switch. Each case is reachable by
// building a router from a one-backend config; construction alone (no chat())
// exercises the branch. The missing-field guards assert the required-key
// validation. No provider is contacted — drivers are constructed, not called.

function singleBackendRouter(config: ModelBackendsConfig) {
	return createModelRouter(config);
}

describe("createBackendFromConfig — driver construction per provider", () => {
	it("constructs a bedrock backend with region", () => {
		const router = singleBackendRouter({
			backends: [{ id: "b", provider: "bedrock", region: "us-east-1", model: "m" }],
			default: "b",
		});
		expect(router.getBackend("b").capabilities()).toBeDefined();
	});

	it("rejects a bedrock backend missing region", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "b", provider: "bedrock", model: "m" }],
				default: "b",
			}),
		).toThrow("Bedrock driver requires region");
	});

	it("constructs an anthropic backend with apiKey", () => {
		const router = singleBackendRouter({
			backends: [{ id: "a", provider: "anthropic", apiKey: "k", model: "claude" }],
			default: "a",
		});
		expect(router.getBackend("a").capabilities()).toBeDefined();
	});

	it("rejects an anthropic backend missing apiKey", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "a", provider: "anthropic", model: "claude" }],
				default: "a",
			}),
		).toThrow("Anthropic driver requires apiKey");
	});

	it("rejects an openai-compatible backend missing apiKey", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "o", provider: "openai-compatible", model: "m" }],
				default: "o",
			}),
		).toThrow("OpenAI-compatible driver requires apiKey");
	});

	it("constructs a cerebras backend (openai-compatible under the hood)", () => {
		const router = singleBackendRouter({
			backends: [{ id: "c", provider: "cerebras", apiKey: "k", model: "m" }],
			default: "c",
		});
		expect(router.getBackend("c").capabilities()).toBeDefined();
	});

	it("rejects a cerebras backend missing apiKey", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "c", provider: "cerebras", model: "m" }],
				default: "c",
			}),
		).toThrow("Cerebras driver requires apiKey");
	});

	it("constructs a zai backend with its default baseUrl", () => {
		const router = singleBackendRouter({
			backends: [{ id: "z", provider: "zai", apiKey: "k", model: "glm" }],
			default: "z",
		});
		expect(router.getBackend("z").capabilities()).toBeDefined();
	});

	it("rejects a zai backend missing apiKey", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "z", provider: "zai", model: "glm" }],
				default: "z",
			}),
		).toThrow("z.AI driver requires apiKey");
	});

	it("constructs an opencode-go backend with apiKey", () => {
		const router = singleBackendRouter({
			backends: [{ id: "g", provider: "opencode-go", apiKey: "k", model: "m" }],
			default: "g",
		});
		expect(router.getBackend("g").capabilities()).toBeDefined();
	});

	it("constructs a self-configuring opencode-go namespace backend when model is omitted", () => {
		const router = singleBackendRouter({
			backends: [{ id: "ocg", provider: "opencode-go", apiKey: "k" }],
			default: "ocg",
		});
		const backend = router.getBackend("ocg") as OpenCodeGoDriver;
		expect(backend).toBeInstanceOf(OpenCodeGoDriver);
		expect(backend.readiness?.isReady()).toBe(false);
		backend.readiness?.dispose();
	});

	it("constructs a concrete opencode-go backend (no readiness) when model is set", () => {
		const router = singleBackendRouter({
			backends: [{ id: "g", provider: "opencode-go", apiKey: "k", model: "glm-5" }],
			default: "g",
		});
		expect((router.getBackend("g") as OpenCodeGoDriver).readiness).toBeUndefined();
	});

	it("rejects an opencode-go backend missing apiKey", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "g", provider: "opencode-go", model: "m" }],
				default: "g",
			}),
		).toThrow("OpenCode Go driver requires apiKey");
	});

	it("constructs a umans backend with apiKey", () => {
		const router = singleBackendRouter({
			backends: [{ id: "u", provider: "umans", apiKey: "k", model: "m" }],
			default: "u",
		});
		// umans registers a not-ready NAMESPACE driver under the config id.
		expect(router.getBackend("u")).toBeDefined();
	});

	it("rejects a umans backend missing apiKey", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "u", provider: "umans", model: "m" }],
				default: "u",
			}),
		).toThrow("umans driver requires apiKey");
	});

	it("constructs a bedrock-mantle backend with region and providerMode", () => {
		const router = singleBackendRouter({
			backends: [
				{
					id: "mantle",
					provider: "bedrock-mantle",
					region: "us-east-1",
					providerMode: "anthropic",
					model: "m",
				},
			],
			default: "mantle",
		});
		expect(router.getBackend("mantle").capabilities()).toBeDefined();
	});

	it("rejects a bedrock-mantle backend missing region", () => {
		expect(() =>
			singleBackendRouter({
				backends: [
					{ id: "mantle", provider: "bedrock-mantle", providerMode: "anthropic", model: "m" },
				],
				default: "mantle",
			}),
		).toThrow("Bedrock Mantle driver requires region");
	});

	it("rejects a bedrock-mantle backend missing providerMode", () => {
		expect(() =>
			singleBackendRouter({
				backends: [{ id: "mantle", provider: "bedrock-mantle", region: "us-east-1", model: "m" }],
				default: "mantle",
			}),
		).toThrow("Bedrock Mantle driver requires providerMode");
	});

	for (const provider of ["anthropic", "openai-compatible", "cerebras", "zai"] as const) {
		it(`constructs a self-configuring ${provider} namespace backend when model is omitted`, () => {
			const router = singleBackendRouter({
				backends: [{ id: "ns", provider, apiKey: "k" }],
				default: "ns",
			});
			const backend = router.getBackend("ns") as unknown as {
				readiness?: { isReady(): boolean; dispose(): void };
				discoverModels?: unknown;
			};
			expect(backend).toBeInstanceOf(
				provider === "anthropic" ? AnthropicDriver : OpenAICompatibleDriver,
			);
			expect(typeof backend.discoverModels).toBe("function");
			expect(backend.readiness?.isReady()).toBe(false);
			backend.readiness?.dispose();
		});

		it(`constructs a concrete ${provider} backend (no readiness) when model is set`, () => {
			const router = singleBackendRouter({
				backends: [{ id: "c", provider, apiKey: "k", model: "m" }],
				default: "c",
			});
			expect((router.getBackend("c") as { readiness?: unknown }).readiness).toBeUndefined();
		});
	}
});

describe("buildRouterState — flat registry (R-RT1, slice 2)", () => {
	it("keeps the last entry when two configs share an id (no pooling)", () => {
		// PooledBackend is gone: two entries sharing an id no longer merge into a
		// pool. The flat registry is last-wins, so the operator surface lists one
		// route per id and the later entry's capabilities win.
		const router = createModelRouter({
			backends: [
				{
					id: "dup",
					provider: "openai-compatible",
					apiKey: "k",
					model: "m",
					baseUrl: "http://localhost:1",
					contextWindow: 4096,
				},
				{
					id: "dup",
					provider: "cerebras",
					apiKey: "k",
					model: "m",
					contextWindow: 8192,
				},
			],
			default: "dup",
		});
		expect(router.listBackends().filter((b) => b.id === "dup")).toHaveLength(1);
		expect(router.getEffectiveCapabilities("dup")?.max_context).toBe(8192);
	});
});

describe("createBackendFromConfig — github-copilot token sharing", () => {
	it("shares one token manager across backends over the same store file", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { cleanupTmpDirSync } = await import("@bound/shared/test-utils");
		const dir = mkdtempSync(join(tmpdir(), "copilot-share-"));
		try {
			const storePath = join(dir, "copilot-auth.json");
			writeFileSync(
				storePath,
				JSON.stringify({
					accessToken: "ghu_a",
					refreshToken: "ghr_a",
					accessTokenExpiresAt: Date.now() + 3_600_000,
				}),
			);
			const router = createModelRouter({
				backends: [
					{
						id: "c1",
						provider: "github-copilot",
						model: "claude-sonnet-5.5",
						tokenStorePath: storePath,
					},
					{ id: "c2", provider: "github-copilot", model: "gpt-6.2-sol", tokenStorePath: storePath },
				],
				default: "c1",
			});
			const managerOf = (id: string) =>
				(router.getBackend(id) as unknown as { tokenManager: unknown }).tokenManager;
			expect(managerOf("c1")).toBeDefined();
			expect(managerOf("c1")).toBe(managerOf("c2"));
			expect(router.getBackend("c1").capabilities().extended_thinking).toBe(true);
			expect(router.getBackend("c2").capabilities().extended_thinking).toBe(false);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});

describe("createBackendFromConfig — chatgpt-oauth token sharing and namespace mode", () => {
	it("shares one token manager per store file across concrete and namespace entries", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { cleanupTmpDirSync } = await import("@bound/shared/test-utils");
		const dir = mkdtempSync(join(tmpdir(), "chatgpt-share-"));
		try {
			const storePath = join(dir, "chatgpt-auth.json");
			writeFileSync(
				storePath,
				JSON.stringify({
					accessToken: "a",
					refreshToken: "r",
					idToken: "i",
					accountId: "acct",
					accessTokenExpiresAt: Date.now() + 3_600_000,
				}),
			);
			const router = createModelRouter({
				backends: [
					{ id: "codex", provider: "chatgpt-oauth", tokenStorePath: storePath },
					{
						id: "astra",
						provider: "chatgpt-oauth",
						model: "gpt-6-astra",
						tokenStorePath: storePath,
					},
				],
				default: "astra",
			});
			const managerOf = (id: string) =>
				(router.getBackend(id) as unknown as { tokenManager: unknown }).tokenManager;
			expect(managerOf("codex")).toBeDefined();
			expect(managerOf("codex")).toBe(managerOf("astra"));

			const ns = router.getBackend("codex") as ChatGptOAuthDriver;
			expect(ns).toBeInstanceOf(ChatGptOAuthDriver);
			expect(ns.readiness?.isReady()).toBe(false);
			ns.readiness?.dispose();
			expect((router.getBackend("astra") as ChatGptOAuthDriver).readiness).toBeUndefined();
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("rejects a chatgpt-oauth backend whose store file has no tokens", () => {
		expect(() =>
			createModelRouter({
				backends: [
					{
						id: "codex",
						provider: "chatgpt-oauth",
						tokenStorePath: "does-not-exist/chatgpt-auth-missing.json",
					},
				],
				default: "codex",
			}),
		).toThrow(
			/ChatGPT OAuth backend "codex" is not logged in: no tokens at .*chatgpt-auth-missing\.json — run `bound login --chatgpt --token-store-path /,
		);
	});

	it("stamps the backend id into the reasoning origin so two accounts on one host differ", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { cleanupTmpDirSync } = await import("@bound/shared/test-utils");
		const dir = mkdtempSync(join(tmpdir(), "chatgpt-two-"));
		try {
			const tokens = {
				accessToken: "a",
				refreshToken: "r",
				idToken: "i",
				accountId: "acct",
				accessTokenExpiresAt: Date.now() + 3_600_000,
			};
			const personal = join(dir, "chatgpt-personal.json");
			const work = join(dir, "chatgpt-work.json");
			writeFileSync(personal, JSON.stringify(tokens));
			writeFileSync(work, JSON.stringify({ ...tokens, accountId: "acct-work" }));
			const router = createModelRouter(
				{
					backends: [
						{
							id: "codex-personal",
							provider: "chatgpt-oauth",
							model: "gpt-6-astra",
							tokenStorePath: personal,
						},
						{
							id: "codex-work",
							provider: "chatgpt-oauth",
							model: "gpt-6-astra",
							tokenStorePath: work,
						},
					],
					default: "codex-personal",
				},
				{ siteId: "site-a" },
			);
			const field = (id: string, name: string) =>
				(router.getBackend(id) as unknown as Record<string, unknown>)[name];
			expect(field("codex-personal", "tokenManager")).not.toBe(field("codex-work", "tokenManager"));
			expect(field("codex-personal", "reasoningOrigin")).toBe(
				"site-a:chatgpt-oauth:codex-personal",
			);
			expect(field("codex-work", "reasoningOrigin")).toBe("site-a:chatgpt-oauth:codex-work");
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});

describe("createBackendFromConfig — two github-copilot accounts on one host (#330)", () => {
	const copilotTokens = (tag: string) =>
		JSON.stringify({
			accessToken: `ghu_${tag}`,
			refreshToken: `ghr_${tag}`,
			accessTokenExpiresAt: Date.now() + 3_600_000,
		});

	it("keeps separate token managers, distinct origins, and pools one logical model", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { cleanupTmpDirSync } = await import("@bound/shared/test-utils");
		const dir = mkdtempSync(join(tmpdir(), "copilot-two-"));
		try {
			const personal = join(dir, "copilot-auth.json");
			const work = join(dir, "copilot-work.json");
			writeFileSync(personal, copilotTokens("personal"));
			writeFileSync(work, copilotTokens("work"));
			const router = createModelRouter(
				{
					backends: [
						// Expanded namespace ids are `${namespaceId}-${providerModelId}`;
						// the model field carries the raw provider id.
						{
							id: "copilot-claude-opus-5.5",
							provider: "github-copilot",
							model: "claude-opus-5.5",
							tokenStorePath: personal,
						},
						{
							id: "copilot-work-claude-opus-5.5",
							provider: "github-copilot",
							model: "claude-opus-5.5",
							tokenStorePath: work,
						},
					],
					default: "copilot-claude-opus-5.5",
				},
				{ siteId: "site-a" },
			);
			const field = (id: string, name: string) =>
				(router.getBackend(id) as unknown as Record<string, unknown>)[name];
			expect(field("copilot-claude-opus-5.5", "tokenManager")).toBeDefined();
			expect(field("copilot-claude-opus-5.5", "tokenManager")).not.toBe(
				field("copilot-work-claude-opus-5.5", "tokenManager"),
			);
			expect(field("copilot-claude-opus-5.5", "reasoningOrigin")).toBe(
				"site-a:github-copilot:copilot-claude-opus-5.5",
			);
			expect(field("copilot-work-claude-opus-5.5", "reasoningOrigin")).toBe(
				"site-a:github-copilot:copilot-work-claude-opus-5.5",
			);
			// Both accounts' expansions group under one logical model, so the
			// router pools them as two routes for the same model.
			expect(router.getLogicalModel("copilot-claude-opus-5.5")).toBe("claude-opus-5-5");
			expect(router.getLogicalModel("copilot-work-claude-opus-5.5")).toBe("claude-opus-5-5");
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("names the missing account's store path and the --token-store-path hint", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { cleanupTmpDirSync } = await import("@bound/shared/test-utils");
		const dir = mkdtempSync(join(tmpdir(), "copilot-missing-"));
		try {
			const personal = join(dir, "copilot-auth.json");
			const work = join(dir, "copilot-work.json");
			writeFileSync(personal, copilotTokens("personal"));
			expect(() =>
				createModelRouter({
					backends: [
						{
							id: "copilot",
							provider: "github-copilot",
							model: "gpt-6.2-sol",
							tokenStorePath: personal,
						},
						{
							id: "copilot-work",
							provider: "github-copilot",
							model: "gpt-6.2-sol",
							tokenStorePath: work,
						},
					],
					default: "copilot",
				}),
			).toThrow(
				`GitHub Copilot backend "copilot-work" is not logged in: no tokens at ${work} — run \`bound login --copilot --token-store-path ${work}\``,
			);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});
