/**
 * Bedrock self-configuring namespace (2026-11-21-model-catalog.md §2.1,
 * requirement 1/2). A `bedrock` entry with no `model` is a namespace for its
 * (profile, region): its `readiness` fetches the two control-plane endpoints,
 * runs `selectBedrockLineup`, and registers one per-model backend — a Converse
 * `BedrockDriver` for a `converse` model, a Responses driver (bedrock-runtime,
 * SigV4) for an `openAiResponses` model. Mirrors the Copilot/umans readiness
 * contract; no model-ID branch.
 */

import { describe, expect, it, mock } from "bun:test";
import type { Logger } from "@bound/shared";
import type { BackendReadiness, LLMBackend, ModelDescriptor } from "../types";
import { BedrockNamespaceDriver } from "./bedrock-namespace";

// Minimal foundation-models + inference-profiles fixture bodies the discovery
// fetch returns. The two endpoints are served by path.
function fixtureFetch(bodies: {
	foundationModels: unknown;
	inferenceProfiles: unknown;
	requests?: string[];
}): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		bodies.requests?.push(new URL(req.url).pathname);
		const path = new URL(req.url).pathname;
		if (path.endsWith("/foundation-models")) {
			return new Response(JSON.stringify(bodies.foundationModels), { status: 200 });
		}
		if (path.endsWith("/inference-profiles")) {
			return new Response(JSON.stringify(bodies.inferenceProfiles), { status: 200 });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
}

/** Drain one register call from a namespace driver's readiness run. */
async function expand(
	driver: BedrockNamespaceDriver,
): Promise<Array<{ descriptor: ModelDescriptor; backend: LLMBackend }>> {
	const readiness = driver.readiness as BackendReadiness;
	let registered: Array<{ descriptor: ModelDescriptor; backend: LLMBackend }> = [];
	readiness.start({
		register(_providerId, models) {
			registered = models;
		},
	});
	for (let i = 0; i < 20 && !readiness.isReady(); i++) {
		await new Promise((r) => setTimeout(r, 0));
	}
	return registered;
}

const foundationModels = {
	modelSummaries: [
		{
			modelId: "anthropic.claude-haiku-5-5",
			modelName: "Claude Haiku 5.5",
			modelArn: "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-5-5",
			providerName: "Anthropic",
			inputModalities: ["TEXT", "IMAGE"],
			outputModalities: ["TEXT"],
			modelLifecycle: { status: "ACTIVE" },
			inferenceTypesSupported: ["INFERENCE_PROFILE"],
			inferenceAPIsSupported: { converse: { streaming: true, sync: true }, openAiResponses: false },
			explicitPromptCaching: { isSupported: true },
		},
		{
			modelId: "openai.gpt-6.1-sol",
			modelArn: "arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-6.1-sol",
			providerName: "OpenAI",
			inputModalities: ["TEXT", "IMAGE"],
			outputModalities: ["TEXT"],
			modelLifecycle: { status: "ACTIVE" },
			inferenceTypesSupported: ["INFERENCE_PROFILE"],
			inferenceAPIsSupported: { converse: { streaming: true, sync: true }, openAiResponses: true },
			explicitPromptCaching: { isSupported: true },
		},
		{
			modelId: "zai.glm-5",
			modelArn: "arn:aws:bedrock:us-east-1::foundation-model/zai.glm-5",
			providerName: "Z.AI",
			inputModalities: ["TEXT"],
			outputModalities: ["TEXT"],
			modelLifecycle: { status: "ACTIVE" },
			inferenceTypesSupported: ["ON_DEMAND"],
			inferenceAPIsSupported: { converse: { streaming: true, sync: true }, openAiResponses: false },
			explicitPromptCaching: { isSupported: false },
		},
	],
};

const inferenceProfiles = {
	inferenceProfileSummaries: [
		{
			inferenceProfileId: "global.anthropic.claude-haiku-5-5",
			type: "SYSTEM_DEFINED",
			status: "ACTIVE",
			models: [{ modelArn: "arn:aws:bedrock:::foundation-model/anthropic.claude-haiku-5-5" }],
		},
		{
			inferenceProfileId: "global.openai.gpt-6.1-sol",
			type: "SYSTEM_DEFINED",
			status: "ACTIVE",
			models: [{ modelArn: "arn:aws:bedrock:::foundation-model/openai.gpt-6.1-sol" }],
		},
	],
};

describe("BedrockNamespaceDriver (self-configuring expansion)", () => {
	it("carries readiness and its chat() throws a guard", async () => {
		const driver = new BedrockNamespaceDriver({
			namespaceId: "bedrock-use1",
			region: "us-east-1",
			fetch: fixtureFetch({ foundationModels: {}, inferenceProfiles: {} }),
		});
		expect(driver.readiness).toBeDefined();
		await expect(async () => {
			for await (const _ of driver.chat({ messages: [] } as never)) {
				// no-op
			}
		}).toThrow();
	});

	it("registers one backend per lineup model with namespace-prefixed ids", async () => {
		const driver = new BedrockNamespaceDriver({
			namespaceId: "bedrock-use1",
			region: "us-east-1",
			fetch: fixtureFetch({ foundationModels, inferenceProfiles }),
		});
		const registered = await expand(driver);
		const ids = registered.map((r) => r.descriptor.id).sort();
		expect(ids).toEqual([
			"bedrock-use1-anthropic.claude-haiku-5-5",
			"bedrock-use1-openai.gpt-6.1-sol",
			"bedrock-use1-zai.glm-5",
		]);
		// Each descriptor carries its RAW provider model id for grouping/overrides
		// and preserves the parsed foundation-model discovery metadata (modelName, vendor).
		const haiku = registered.find(
			(r) => r.descriptor.providerModelId === "anthropic.claude-haiku-5-5",
		);
		expect(haiku).toBeDefined();
		expect(haiku?.descriptor.discovered?.displayName).toBe("Claude Haiku 5.5");
		expect(haiku?.descriptor.discovered?.vendor).toBe("Anthropic");
	});

	it("surfaces explicitPromptCaching into each descriptor's prompt_caching capability (R-MC7)", async () => {
		const driver = new BedrockNamespaceDriver({
			namespaceId: "bedrock-use1",
			region: "us-east-1",
			fetch: fixtureFetch({ foundationModels, inferenceProfiles }),
		});
		const registered = await expand(driver);
		const glm = registered.find((r) => r.descriptor.providerModelId === "zai.glm-5");
		const haiku = registered.find(
			(r) => r.descriptor.providerModelId === "anthropic.claude-haiku-5-5",
		);
		expect(glm?.descriptor.capabilities.prompt_caching).toBe(false);
		expect(haiku?.descriptor.capabilities.prompt_caching).toBe(true);
	});

	it("retries when both control-plane fetches fail, then registers once reachable", async () => {
		let attempt = 0;
		const flakyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			attempt++;
			const req = new Request(input, init);
			const path = new URL(req.url).pathname;
			// First round: both endpoints 500. Later rounds: serve the fixtures.
			if (attempt <= 2) return new Response("err", { status: 500 });
			if (path.endsWith("/foundation-models")) {
				return new Response(JSON.stringify(foundationModels), { status: 200 });
			}
			return new Response(JSON.stringify(inferenceProfiles), { status: 200 });
		}) as typeof fetch;
		const driver = new BedrockNamespaceDriver({
			namespaceId: "bedrock-use1",
			region: "us-east-1",
			fetch: flakyFetch,
			retryBaseMs: 1,
			retryMaxMs: 2,
		});
		const registered = await expand(driver);
		expect(registered.length).toBe(3);
	});

	it("applies a model_overrides logical_model pin to the expanded descriptor", async () => {
		const driver = new BedrockNamespaceDriver({
			namespaceId: "bedrock-use1",
			region: "us-east-1",
			fetch: fixtureFetch({ foundationModels, inferenceProfiles }),
			modelOverrides: {
				"anthropic.claude-haiku-5-5": { logicalModel: "haiku" },
			},
		});
		const registered = await expand(driver);
		const haiku = registered.find(
			(r) => r.descriptor.providerModelId === "anthropic.claude-haiku-5-5",
		);
		expect(haiku?.descriptor.logicalModel).toBe("haiku");
	});
});

// Text-only Responses model with no models.dev join (the #374 Ergo shape) and a
// row that publishes no modality list at all (unknown capability).
const ergoFoundationModels = {
	modelSummaries: [
		...foundationModels.modelSummaries,
		{
			modelId: "amazon.ergo-1.0",
			modelArn: "arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0",
			providerName: "Amazon",
			inputModalities: ["TEXT"],
			outputModalities: ["TEXT"],
			modelLifecycle: { status: "ACTIVE" },
			inferenceTypesSupported: ["ON_DEMAND"],
			inferenceAPIsSupported: { converse: { streaming: false }, openAiResponses: true },
			explicitPromptCaching: { isSupported: false },
		},
	],
};

describe("Mantle namespace retention diagnostics", () => {
	it("warns on policy exclusions without mislabelling unrelated unavailable rows", async () => {
		const warn = mock();
		const fetch = (async (input: RequestInfo | URL) => {
			if (new URL(input.toString()).pathname === "/foundation-models") {
				return Response.json(ergoFoundationModels);
			}
			return Response.json({
				data: [
					{
						id: "amazon.ergo-1.0",
						status: "available",
						data_retention: { allowed_modes: ["none"], mode: "default", source: "account" },
					},
					{
						id: "openai.gpt-6.1-sol",
						status: "unavailable",
						data_retention: { allowed_modes: ["aws_review"], mode: "none", source: "project" },
					},
					{ id: "unavailable-without-metadata", status: "unavailable" },
					{
						id: "unavailable-with-compatible-mode",
						status: "unavailable",
						data_retention: { allowed_modes: ["none"], mode: "default" },
					},
					{
						id: "unavailable-with-unknown-mode",
						status: "unavailable",
						data_retention: { allowed_modes: ["future_mode"], mode: "none" },
					},
				],
			});
		}) as typeof globalThis.fetch;
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "mantle-project",
				region: "us-east-1",
				mantle: true,
				fetch,
				logger: { warn } as unknown as Logger,
			}),
		);
		expect(registered.map(({ descriptor }) => descriptor.id)).toEqual([
			"mantle-project-amazon.ergo-1.0",
		]);
		expect(registered[0]?.descriptor.discovered?.dataRetention).toEqual({
			allowedModes: ["none"],
			mode: "default",
			source: "account",
		});
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("effective data-retention policy"), {
			backend: "mantle-project-openai.gpt-6.1-sol",
			model: "openai.gpt-6.1-sol",
			region: "us-east-1",
			dataRetention: { allowedModes: ["aws_review"], mode: "none", source: "project" },
		});
	});
});

describe("BedrockNamespaceDriver descriptor vision + pricing (#374)", () => {
	const find = (
		registered: Array<{ descriptor: ModelDescriptor; backend: LLMBackend }>,
		id: string,
	) => registered.find((r) => r.descriptor.providerModelId === id);

	it("derives vision from the published modality list: IMAGE true, text-only false", async () => {
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: ergoFoundationModels, inferenceProfiles }),
			}),
		);
		expect(find(registered, "anthropic.claude-haiku-5-5")?.descriptor.capabilities.vision).toBe(
			true,
		);
		expect(find(registered, "zai.glm-5")?.descriptor.capabilities.vision).toBe(false);
		const ergo = find(registered, "amazon.ergo-1.0");
		expect(ergo?.descriptor.capabilities.vision).toBe(false);
		// The catalog provider layer sees the same explicit text-only fact.
		expect(ergo?.descriptor.discovered?.capabilities?.vision).toBe(false);
	});

	// "Unknown" (no modality list) never reaches the descriptor through the
	// lineup: selectBedrockLineup requires a published TEXT input modality, so an
	// unlisted row is excluded. The unknown-vs-text-only split is pinned at the
	// parse layer (discovery-fetch.test.ts); buildDescriptor keeps `true` only for
	// that unreachable-today case.
	it("excludes a row with no modality list rather than guessing its capability", async () => {
		const noModalities = {
			modelSummaries: ergoFoundationModels.modelSummaries.map((m) =>
				m.modelId === "amazon.ergo-1.0" ? { ...m, inputModalities: undefined } : m,
			),
		};
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: noModalities, inferenceProfiles }),
			}),
		);
		expect(find(registered, "amazon.ergo-1.0")).toBeUndefined();
	});

	it("an explicit vision override wins over discovery in both directions", async () => {
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: ergoFoundationModels, inferenceProfiles }),
				modelOverrides: {
					"amazon.ergo-1.0": { vision: true },
					// Matched by the resolved inference-profile id, too.
					"global.anthropic.claude-haiku-5-5": { vision: false },
				},
			}),
		);
		expect(find(registered, "amazon.ergo-1.0")?.descriptor.capabilities.vision).toBe(true);
		expect(find(registered, "anthropic.claude-haiku-5-5")?.descriptor.capabilities.vision).toBe(
			false,
		);
	});

	it("carries price_per_m overrides onto the descriptor, preserving explicit zeros", async () => {
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: ergoFoundationModels, inferenceProfiles }),
				modelOverrides: {
					"amazon.ergo-1.0": {
						pricePerMInput: 1.25,
						pricePerMOutput: 10,
						pricePerMCacheRead: 0,
						pricePerMCacheWrite: 0,
					},
					// Output-only override: input stays absent, not zero.
					"zai.glm-5": { pricePerMOutput: 0 },
				},
			}),
		);
		expect(find(registered, "amazon.ergo-1.0")?.descriptor.pricing).toEqual({
			inputPerM: 1.25,
			outputPerM: 10,
			cacheReadPerM: 0,
			cacheWritePerM: 0,
		});
		const glm = find(registered, "zai.glm-5")?.descriptor.pricing;
		expect(glm).toEqual({ outputPerM: 0 });
		expect(glm && "inputPerM" in glm).toBe(false);
	});

	it("leaves pricing unset when no override names a price (catalog stays in charge)", async () => {
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: ergoFoundationModels, inferenceProfiles }),
				modelOverrides: { "amazon.ergo-1.0": { logicalModel: "ergo" } },
			}),
		);
		for (const r of registered) expect(r.descriptor.pricing).toBeUndefined();
	});

	it("enables reasoning summaries on bedrock-runtime Responses, never on the Mantle host", async () => {
		const summaries = (b: LLMBackend | undefined) =>
			(b as unknown as { reasoningSummaries?: boolean } | undefined)?.reasoningSummaries;
		const runtime = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: ergoFoundationModels, inferenceProfiles }),
			}),
		);
		expect(summaries(find(runtime, "amazon.ergo-1.0")?.backend)).toBe(true);

		const mantleFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(new Request(input, init).url);
			if (url.pathname.endsWith("/foundation-models")) {
				return new Response(JSON.stringify(ergoFoundationModels), { status: 200 });
			}
			if (url.pathname.endsWith("/v1/models")) {
				return new Response(JSON.stringify({ data: [{ id: "amazon.ergo-1.0" }] }), {
					status: 200,
				});
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		const mantle = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "mantle-use1",
				region: "us-east-1",
				mantle: true,
				fetch: mantleFetch,
			}),
		);
		expect(summaries(find(mantle, "amazon.ergo-1.0")?.backend)).toBe(false);
	});
});

describe("BedrockNamespaceDriver descriptor callable id (runtime catalog metadata)", () => {
	const profileOnlyErgo = {
		modelSummaries: [
			{
				modelId: "amazon.ergo-1.0",
				modelName: "Ergo 1.0",
				modelArn: "arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0",
				providerName: "Amazon",
				inputModalities: ["TEXT"],
				outputModalities: ["TEXT"],
				modelLifecycle: { status: "ACTIVE" },
				inferenceTypesSupported: ["INFERENCE_PROFILE"],
				inferenceAPIsSupported: { converse: { streaming: false }, openAiResponses: true },
				explicitPromptCaching: { isSupported: true },
			},
			...foundationModels.modelSummaries.filter((m) => m.modelId === "zai.glm-5"),
		],
	};
	const ergoProfiles = {
		inferenceProfileSummaries: [
			{
				inferenceProfileId: "us.amazon.ergo-1.0",
				type: "SYSTEM_DEFINED",
				status: "ACTIVE",
				models: [{ modelArn: "arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0" }],
			},
			{
				inferenceProfileId: "global.amazon.ergo-1.0",
				type: "SYSTEM_DEFINED",
				status: "ACTIVE",
				models: [{ modelArn: "arn:aws:bedrock:::foundation-model/amazon.ergo-1.0" }],
			},
		],
	};

	it("carries the selected profile id as callableId without changing id or providerModelId", async () => {
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				fetch: fixtureFetch({ foundationModels: profileOnlyErgo, inferenceProfiles: ergoProfiles }),
			}),
		);
		const ergo = registered.find((r) => r.descriptor.providerModelId === "amazon.ergo-1.0");
		expect(ergo?.descriptor.id).toBe("bedrock-use1-amazon.ergo-1.0");
		expect(ergo?.descriptor.callableId).toBe("global.amazon.ergo-1.0");
		// An ON_DEMAND model calls its bare id.
		const glm = registered.find((r) => r.descriptor.providerModelId === "zai.glm-5");
		expect(glm?.descriptor.callableId).toBe("zai.glm-5");
	});

	it("follows the operator cross_region preference", async () => {
		const registered = await expand(
			new BedrockNamespaceDriver({
				namespaceId: "bedrock-use1",
				region: "us-east-1",
				crossRegion: "us",
				fetch: fixtureFetch({ foundationModels: profileOnlyErgo, inferenceProfiles: ergoProfiles }),
			}),
		);
		const ergo = registered.find((r) => r.descriptor.providerModelId === "amazon.ergo-1.0");
		expect(ergo?.descriptor.id).toBe("bedrock-use1-amazon.ergo-1.0");
		expect(ergo?.descriptor.callableId).toBe("us.amazon.ergo-1.0");
	});
});
