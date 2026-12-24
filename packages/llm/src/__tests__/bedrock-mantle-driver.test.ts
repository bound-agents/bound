import { describe, expect, it, mock } from "bun:test";
import type { Logger } from "@bound/shared";
import {
	BedrockMantleDriver,
	buildMantleOpenAIOptions,
	deriveMantleBaseUrl,
	deriveMantleBaseUrlForMode,
} from "../drivers/bedrock-mantle";
import { withEmptyRetry } from "../drivers/shared";
import type { ChatParams, StreamChunk } from "../types";

const doneChunk = (outputTokens: number): StreamChunk => ({
	type: "done",
	usage: {
		input_tokens: 100,
		output_tokens: outputTokens,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
});
const textChunk = (content: string): StreamChunk => ({ type: "text", content });

async function* streamOf(...chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
	for (const chunk of chunks) yield chunk;
}

async function collect(it: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
	const out: StreamChunk[] = [];
	for await (const chunk of it) out.push(chunk);
	return out;
}

async function drain(it: AsyncIterable<StreamChunk>): Promise<void> {
	for await (const _ of it) {
		// consume — assertions inspect the captured request
	}
}

function anthropicSse(): Response {
	const events = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "anthropic.claude-sonnet-5",
				content: [],
				stop_reason: null,
				usage: {
					input_tokens: 10,
					output_tokens: 1,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 0,
				},
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "hi" },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 5 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	].join("");
	return new Response(events, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const fakeCredentials = async () => ({
	accessKeyId: "AKIDEXAMPLE",
	secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
	sessionToken: "SESSION",
});

const baseParams: ChatParams = {
	model: "anthropic.claude-sonnet-5",
	messages: [{ role: "user", content: "hello" }],
};

describe("deriveMantleBaseUrl", () => {
	it("derives the region-scoped mantle Responses base URL when no override is given", () => {
		expect(deriveMantleBaseUrl("us-west-2")).toBe(
			"https://bedrock-mantle.us-west-2.api.aws/openai/v1",
		);
		expect(deriveMantleBaseUrl("us-east-2")).toBe(
			"https://bedrock-mantle.us-east-2.api.aws/openai/v1",
		);
	});

	it("honors an explicit base URL override verbatim", () => {
		expect(deriveMantleBaseUrl("us-west-2", "https://example.test/openai/v1")).toBe(
			"https://example.test/openai/v1",
		);
	});
});

describe("deriveMantleBaseUrlForMode", () => {
	it("derives protocol-specific Mantle base URLs", () => {
		expect(deriveMantleBaseUrlForMode("us-east-1", "openai_responses")).toBe(
			"https://bedrock-mantle.us-east-1.api.aws/openai/v1",
		);
		expect(deriveMantleBaseUrlForMode("us-east-1", "anthropic")).toBe(
			"https://bedrock-mantle.us-east-1.api.aws/anthropic/v1",
		);
	});

	it("honors an explicit base URL override verbatim for either mode", () => {
		expect(
			deriveMantleBaseUrlForMode("us-east-1", "anthropic", "https://example.test/custom/v1"),
		).toBe("https://example.test/custom/v1");
	});
});

describe("BedrockMantleDriver", () => {
	const make = () =>
		new BedrockMantleDriver({
			region: "us-west-2",
			model: "openai.gpt-5.4",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			profile: "test-profile",
		});

	it("constructs without resolving credentials (the provider is lazy)", () => {
		// Credential resolution happens per-request inside the SigV4 fetch, never
		// at construction — so building a driver must not touch the AWS chain.
		expect(() => make()).not.toThrow();
	});

	it("reports vision + prompt caching and the configured context window", () => {
		const caps = make().capabilities();
		expect(caps.max_context).toBe(272_000);
		expect(caps.streaming).toBe(true);
		expect(caps.tool_use).toBe(true);
		expect(caps.vision).toBe(true);
		// GPT-5.4/5.5 cache automatically (exact-match, no markers); the 5.6
		// family additionally takes explicit prompt_cache_breakpoints. Either
		// way the capability bit is honest.
		expect(caps.prompt_caching).toBe(true);
	});

	it("attempts prompt_cache_breakpoint by default (no model-ID gate, #292)", () => {
		// The old supportsPromptCacheBreakpoints(modelId) string gate is retired:
		// breakpoints are attempted for every Responses model and only dropped per
		// route after an observed rejection (R-MC14, exercised via the recovery
		// module's own tests). This test pins that the model-ID branch is gone —
		// there is no exported gate to assert against anymore.
		expect(buildMantleOpenAIOptions(undefined)).not.toHaveProperty("promptCacheOptions");
	});

	it("maps the configured cache_ttl into the Responses lifetime vocabulary (30m) before sending (#293)", () => {
		// The OpenAI Responses protocol exposes a single cache lifetime, and the
		// @ai-sdk/openai schema validates `promptCacheOptions.ttl` as `z.literal("30m")`
		// LOCALLY — any other value throws InvalidArgumentError before a request is sent.
		// So the configured Anthropic-vocabulary cache_ttl ("1h"/"5m") must be quantized
		// to the Responses field's own accepted value, never forwarded verbatim.
		for (const configured of ["1h", "5m", "30m", "12h"]) {
			const opts = buildMantleOpenAIOptions(undefined, false, configured);
			expect(opts.promptCacheOptions).toEqual({ ttl: "30m" });
		}
		// promptCacheRetention is independent and always present.
		expect(buildMantleOpenAIOptions(undefined, false, "1h").promptCacheRetention).toBe("24h");
	});

	it("omits prompt_cache_options when no ttl is requested (dropped/unset)", () => {
		expect(buildMantleOpenAIOptions(undefined, false, undefined)).not.toHaveProperty(
			"promptCacheOptions",
		);
	});

	it("sends Anthropic mode to /anthropic/v1/messages with SigV4 and no x-api-key", async () => {
		let seen: Request | undefined;
		let seenBody: Record<string, unknown> | undefined;
		const captureFetch: typeof fetch = async (input, init) => {
			seen = new Request(input as RequestInfo, init);
			seenBody = JSON.parse(await seen.clone().text());
			return anthropicSse();
		};

		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "anthropic.claude-sonnet-5",
			contextWindow: 200_000,
			providerMode: "anthropic",
			fetch: captureFetch,
			credentials: fakeCredentials,
		});

		await drain(driver.chat(baseParams));

		expect(seen?.url).toBe("https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages");
		expect(seen?.headers.get("authorization")).toContain("AWS4-HMAC-SHA256");
		expect(seen?.headers.get("x-amz-security-token")).toBe("SESSION");
		expect(seen?.headers.get("x-api-key")).toBeNull();
		expect(seen?.headers.get("anthropic-version")).toBe("2023-06-01");
		expect(seenBody?.model).toBe("anthropic.claude-sonnet-5");
		expect(seenBody?.messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "hello" }] },
		]);
	});

	it("discovers the region's entitled lineup from /v1/models at the root (not /openai or /anthropic)", async () => {
		let seen: Request | undefined;
		const captureFetch: typeof fetch = async (input, init) => {
			seen = new Request(input as RequestInfo, init);
			return new Response(
				JSON.stringify({
					data: [
						{
							id: "openai.gpt-6.1-sol",
							object: "model",
							owned_by: "openai",
							created: 1,
							status: "ACTIVE",
							data_retention: { allowed_modes: ["disabled"], mode: "disabled", source: "account" },
						},
						{ id: "anthropic.claude-opus-5-5", object: "model", owned_by: "anthropic" },
						{
							id: "anthropic.claude-fable-5-2",
							object: "model",
							owned_by: "anthropic",
							status: "unavailable",
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-6.1-sol",
			contextWindow: 400_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
		});

		const models = await driver.discoverModels();

		// Root /v1/models, SigV4-signed; the /openai and /anthropic prefixes both 404.
		expect(seen?.url).toBe("https://bedrock-mantle.us-east-1.api.aws/v1/models");
		expect(seen?.headers.get("authorization")).toContain("AWS4-HMAC-SHA256");
		// Entitlement is provider-layer: only ids the region serves are returned,
		// and a row the account marks unavailable is dropped (#680).
		expect(models.map((m) => m.providerModelId)).toEqual([
			"openai.gpt-6.1-sol",
			"anthropic.claude-opus-5-5",
		]);
		expect(models[0]?.dataRetention).toEqual({
			allowedModes: ["disabled"],
			mode: "disabled",
			source: "account",
		});
		expect(models[1]?.dataRetention).toBeUndefined();
		expect(models[0]?.maxOutputTokens).toBeUndefined();
		expect(models[0]?.pricing).toBeUndefined();
	});

	it("warns only for the configured route when discovery explicitly allows no modes", async () => {
		const warn = mock();
		const fetch: typeof globalThis.fetch = async () =>
			Response.json({
				data: [
					{
						id: "openai.gpt-6-sol",
						data_retention: { allowed_modes: [], mode: "none", source: "project" },
					},
					{ id: "openai.gpt-6.1-sol", data_retention: { allowed_modes: [] } },
				],
			});
		const driver = new BedrockMantleDriver({
			region: "us-east-2",
			model: "openai.gpt-6-sol",
			contextWindow: 400_000,
			providerMode: "openai_responses",
			originDetail: "mantle-project",
			logger: { warn } as unknown as Logger,
			fetch,
			credentials: fakeCredentials,
		});
		expect(await driver.discoverModels()).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("keep retention disabled and use another route"),
			{
				backend: "mantle-project",
				model: "openai.gpt-6-sol",
				region: "us-east-2",
				dataRetention: { allowedModes: [], mode: "none", source: "project" },
			},
		);
	});

	it("rejects on a non-OK discovery response without diagnosing retention", async () => {
		const warn = mock();
		const failFetch: typeof fetch = async () => new Response("forbidden", { status: 403 });
		const driver = new BedrockMantleDriver({
			region: "us-east-2",
			model: "openai.gpt-6-sol",
			contextWindow: 400_000,
			providerMode: "openai_responses",
			fetch: failFetch,
			credentials: fakeCredentials,
			logger: { warn } as unknown as Logger,
		});
		await expect(driver.discoverModels()).rejects.toThrow(/403/);
		expect(warn).not.toHaveBeenCalled();
	});
});

describe("buildMantleOpenAIOptions", () => {
	// The native @ai-sdk/openai provider keys reasoning-model detection off the
	// model id (modelId.startsWith("gpt-5")). Mantle ids carry an "openai."
	// prefix, so the SDK misclassifies "openai.gpt-5.5" as a non-reasoning model
	// and silently strips reasoningEffort — verified on the wire: without
	// forceReasoning the request body has no `reasoning` field at all. So the
	// driver MUST force it, or the configured effort never reaches the model.
	it("always forces reasoning-model treatment and stays stateless", () => {
		const opts = buildMantleOpenAIOptions("high");
		expect(opts.forceReasoning).toBe(true);
		expect(opts.store).toBe(false);
	});

	// gpt-5.5 does not support the in_memory cache-retention policy at all — per
	// OpenAI's prompt-caching guide, only "24h" is offered for gpt-5.5/-pro and
	// future models, and a request that omits the parameter falls to an
	// in_memory default the model can't honor, caching nothing. Verified live
	// against the mantle endpoint: store:false with no retention → cached_tokens
	// flat 0 across repeated identical prefixes; store:false + "24h" → cache
	// hits. Extended retention is explicitly permitted under Zero Data Retention
	// (only key/value tensors persist, ≤24h; never store:true), so this is the
	// ZDR-clean lever for recovering cache reads on this model.
	it("requests 24h prompt-cache retention (the only policy gpt-5.5 supports)", () => {
		const opts = buildMantleOpenAIOptions("high");
		expect(opts.promptCacheRetention).toBe("24h");
		// still stateless — retention caches the prompt prefix, not the response
		expect(opts.store).toBe(false);
	});

	it("maps a supported effort straight through to reasoningEffort", () => {
		expect(buildMantleOpenAIOptions("medium").reasoningEffort).toBe("medium");
		expect(buildMantleOpenAIOptions("high").reasoningEffort).toBe("high");
		expect(buildMantleOpenAIOptions("xhigh").reasoningEffort).toBe("xhigh");
	});

	it("folds bound's 'max' onto the OpenAI surface's strongest level", () => {
		expect(buildMantleOpenAIOptions("max").reasoningEffort).toBe("xhigh");
	});

	it("omits reasoningEffort entirely when effort is unset", () => {
		const opts = buildMantleOpenAIOptions(undefined);
		expect("reasoningEffort" in opts).toBe(false);
		// forceReasoning still holds: a reasoning model with no explicit effort
		// uses the API default, which is correct — we just don't override it.
		expect(opts.forceReasoning).toBe(true);
	});

	// Regression #272: @ai-sdk/openai defaults `reasoning.summary` to "detailed"
	// on any reasoning-model request carrying a non-`none` effort. Because this
	// driver force-reasons every Mantle `openai.` id AND supplies an effort, the
	// SDK would emit `reasoning.summary` on the wire — which the Bedrock-Mantle
	// Responses endpoint rejects with 400 `Unsupported parameter:
	// 'reasoning.summary'`. The options MUST pin `reasoningSummary: null` so the
	// SDK takes the explicit branch (it checks `!== undefined`) and drops the
	// field. `undefined` would fall back into the "detailed" default and NOT fix
	// it, so assert the value is exactly `null`.
	it("pins reasoningSummary null so the SDK's 'detailed' default never fires (effort-bearing)", () => {
		const opts = buildMantleOpenAIOptions("high", false);
		expect(opts.reasoningSummary).toBe(null);
		expect(opts.reasoningEffort).toBe("high");
		expect(opts.forceReasoning).toBe(true);
	});

	it("pins reasoningSummary null even on the thinking-disabled path", () => {
		// effort "none" alone already suppresses the summary in the SDK, but the
		// driver asserts it unconditionally (belt-and-suspenders across SDK bumps).
		const opts = buildMantleOpenAIOptions("high", true);
		expect(opts.reasoningSummary).toBe(null);
		expect(opts.reasoningEffort).toBe("none");
	});
});

const RETRY_LABELS = { providerName: "bedrock-mantle", modelId: "openai.gpt-5.6-sol" };

describe("withEmptyRetry", () => {
	// Mantle GPT-5.x intermittently returns a completion with output_tokens=0 and
	// no content (~12% observed at the bare endpoint, store:false). store:true —
	// the one lever that might reduce it — is forbidden by the zero-retention
	// requirement, so the driver retries the empty turn. An empty turn yields
	// ONLY a `done` chunk, so discarding it and re-issuing duplicates nothing.

	it("discards an empty completion and yields the retry's content", async () => {
		const attempts = [() => streamOf(doneChunk(0)), () => streamOf(textChunk("hi"), doneChunk(5))];
		let i = 0;
		const out = await collect(
			withEmptyRetry(() => attempts[i++](), {
				maxRetries: 2,
				isAborted: () => false,
				...RETRY_LABELS,
			}),
		);
		expect(i).toBe(2); // retried once
		expect(out).toEqual([textChunk("hi"), doneChunk(5)]); // empty done swallowed
	});

	it("does not retry a turn that produced content, even at output_tokens=0", async () => {
		// A streamed-content turn whose usage rounds to 0 is NOT empty — content
		// was already yielded and cannot be un-yielded. The content guard wins.
		let i = 0;
		const out = await collect(
			withEmptyRetry(
				() => {
					i++;
					return streamOf(textChunk("x"), doneChunk(0));
				},
				{ maxRetries: 2, isAborted: () => false, ...RETRY_LABELS },
			),
		);
		expect(i).toBe(1); // single attempt
		expect(out).toEqual([textChunk("x"), doneChunk(0)]);
	});

	it("does not retry on a non-empty completion", async () => {
		let i = 0;
		const out = await collect(
			withEmptyRetry(
				() => {
					i++;
					return streamOf(textChunk("answer"), doneChunk(12));
				},
				{ maxRetries: 2, isAborted: () => false, ...RETRY_LABELS },
			),
		);
		expect(i).toBe(1);
		expect(out).toEqual([textChunk("answer"), doneChunk(12)]);
	});

	it("stops after maxRetries and yields the final empty done (no infinite loop)", async () => {
		let i = 0;
		const out = await collect(
			withEmptyRetry(
				() => {
					i++;
					return streamOf(doneChunk(0));
				},
				{ maxRetries: 2, isAborted: () => false, ...RETRY_LABELS },
			),
		);
		expect(i).toBe(3); // initial + 2 retries
		expect(out).toEqual([doneChunk(0)]); // gives up, surfaces the empty turn
	});

	it("does not retry once the request is aborted", async () => {
		let i = 0;
		const out = await collect(
			withEmptyRetry(
				() => {
					i++;
					return streamOf(doneChunk(0));
				},
				{ maxRetries: 2, isAborted: () => true, ...RETRY_LABELS },
			),
		);
		expect(i).toBe(1); // honored the cancellation, no retry
		expect(out).toEqual([doneChunk(0)]);
	});

	it("logs each re-issue with the attempt number for observability", async () => {
		const retries: string[] = [];
		const attempts = [
			() => streamOf(doneChunk(0)),
			() => streamOf(doneChunk(0)),
			() => streamOf(textChunk("ok"), doneChunk(3)),
		];
		let i = 0;
		await collect(
			withEmptyRetry(() => attempts[i++](), {
				maxRetries: 3,
				isAborted: () => false,
				...RETRY_LABELS,
				logger: { warn: (msg: string) => retries.push(msg) },
			}),
		);
		expect(retries).toEqual([
			"[bedrock-mantle] empty completion (output_tokens=0), retrying (attempt 1/3)",
			"[bedrock-mantle] empty completion (output_tokens=0), retrying (attempt 2/3)",
		]);
	});
});

function responsesSse(): Response {
	const events = [
		`event: response.created\ndata: ${JSON.stringify({
			type: "response.created",
			response: { id: "resp_1", created_at: 0, model: "openai.gpt-5.6-sol" },
		})}`,
		`event: response.output_item.added\ndata: ${JSON.stringify({
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "msg_1", role: "assistant", content: [] },
		})}`,
		`event: response.content_part.added\ndata: ${JSON.stringify({
			type: "response.content_part.added",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "" },
		})}`,
		`event: response.output_text.delta\ndata: ${JSON.stringify({
			type: "response.output_text.delta",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			delta: "answer",
		})}`,
		`event: response.output_text.done\ndata: ${JSON.stringify({
			type: "response.output_text.done",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			text: "answer",
		})}`,
		`event: response.content_part.done\ndata: ${JSON.stringify({
			type: "response.content_part.done",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "answer" },
		})}`,
		`event: response.output_item.done\ndata: ${JSON.stringify({
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				content: [{ type: "output_text", text: "answer" }],
			},
		})}`,
		`event: response.completed\ndata: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: "resp_1",
				model: "openai.gpt-5.6-sol",
				status: "completed",
				usage: {
					input_tokens: 3,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens: 1,
					output_tokens_details: { reasoning_tokens: 0 },
					total_tokens: 4,
				},
			},
		})}`,
	].join("\n\n");
	return new Response(`${events}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function encryptedReasoningRejection(): Response {
	return new Response(
		JSON.stringify({
			error: {
				message:
					"The encrypted content rsn_abc could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
				type: "invalid_request_error",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

describe("BedrockMantleDriver — encrypted-reasoning cross-deployment recovery", () => {
	// A thread that previously ran a gpt-5.6-sol turn on a DIFFERENT Mantle
	// deployment carries that deployment's encrypted reasoning. Replaying it to
	// this deployment is rejected ("could not be verified"). Layer 2: the driver
	// retries ONCE with all encrypted reasoning stripped, and the stripped request
	// succeeds. The history carries a foreign-origin thinking block whose
	// encrypted content must be gone from the retried request body.
	const crossHostParams: ChatParams = {
		model: "openai.gpt-5.6-sol",
		messages: [
			{ role: "user", content: "first question" },
			{
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: "",
						reasoning_encrypted_content: "ENC-foreign-origin",
						reasoning_origin: "MSI-site:us-west-2:openai_responses",
					},
					{ type: "text", text: "prior answer" },
				],
			},
			{ role: "user", content: "follow-up" },
		],
	};

	it("retries once with encrypted reasoning stripped on a deployment-mismatch rejection", async () => {
		const bodies: string[] = [];
		let call = 0;
		const captureFetch: typeof fetch = async (input, init) => {
			const req = new Request(input as RequestInfo, init);
			bodies.push(await req.clone().text());
			call++;
			// First call carries the foreign-origin encrypted reasoning and is
			// rejected; the stripped retry succeeds.
			return call === 1 ? encryptedReasoningRejection() : responsesSse();
		};

		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-5.6-sol",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			// This deployment's own identity; the history's block was minted on MSI,
			// so layer-1 origin matching already drops it — but assert the full retry
			// path by exercising a deployment whose siteId differs from the block's.
			siteId: "this-host:us-east-1",
		});

		const out = await collect(driver.chat(crossHostParams));

		expect(call).toBe(2); // one rejection, one stripped retry
		// Both requests must be free of the foreign encrypted blob: layer-1 origin
		// mismatch drops it on the first call, and the explicit strip drops it on
		// the retry. The turn self-heals into a text answer rather than failing.
		expect(bodies[0]).not.toContain("ENC-foreign-origin");
		expect(bodies[1]).not.toContain("ENC-foreign-origin");
		expect(out.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);
	});

	it("does not retry when the first request succeeds", async () => {
		let call = 0;
		const captureFetch: typeof fetch = async () => {
			call++;
			return responsesSse();
		};
		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-5.6-sol",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			siteId: "this-host:us-east-1",
		});
		await collect(driver.chat(crossHostParams));
		expect(call).toBe(1); // no retry on a clean first attempt
	});

	it("does not run the stripped retry for a non-encrypted-reasoning error", async () => {
		// A generic 400 (not the encrypted-reasoning family) must NOT trigger the
		// layer-2 stripped retry — the error propagates. A 400 is non-retryable by
		// the SDK, so the driver issues exactly one request and never rebuilds the
		// input with reasoning stripped.
		const bodies: string[] = [];
		const captureFetch: typeof fetch = async (input, init) => {
			const req = new Request(input as RequestInfo, init);
			bodies.push(await req.clone().text());
			return new Response(
				JSON.stringify({ error: { message: "model is overloaded", type: "server_error" } }),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		};
		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-5.6-sol",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			siteId: "this-host:us-east-1",
		});
		await expect(collect(driver.chat(crossHostParams))).rejects.toThrow();
		// Exactly one request: no stripped rebuild fired. The inline prior text still
		// replays (layer-1 already drops the foreign blob at build time, so its
		// absence is not a strip signal; the prior-text presence is the real tell).
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("prior answer");
	});
});

describe("BedrockMantleDriver — Responses cache_ttl mapping and SDK-local recovery (#293)", () => {
	const responsesParams = (cacheTtl: string): ChatParams => ({
		model: "openai.gpt-5.6-sol",
		messages: [{ role: "user", content: "hello" }],
		cache_ttl: cacheTtl,
	});

	// The operator config sets cache_ttl in the Anthropic vocabulary ("1h"/"5m").
	// On the Responses route the SDK accepts only "30m" for prompt_cache_options.ttl
	// (validated locally), so each configured value must land as "30m" on the wire —
	// the request must succeed, never a route failure.
	for (const configured of ["1h", "5m", "30m", "12h"]) {
		it(`sends prompt_cache_options.ttl "30m" for a configured cache_ttl "${configured}"`, async () => {
			const bodies: string[] = [];
			const captureFetch: typeof fetch = async (input, init) => {
				const req = new Request(input as RequestInfo, init);
				bodies.push(await req.clone().text());
				return responsesSse();
			};
			const driver = new BedrockMantleDriver({
				region: "us-east-1",
				model: "openai.gpt-5.6-sol",
				contextWindow: 272_000,
				providerMode: "openai_responses",
				fetch: captureFetch,
				credentials: fakeCredentials,
				siteId: "this-host:us-east-1",
			});

			const out = await collect(driver.chat(responsesParams(configured)));

			expect(bodies).toHaveLength(1); // one request, no local-rejection failure
			const body = JSON.parse(bodies[0] ?? "{}") as { prompt_cache_options?: { ttl?: string } };
			expect(body.prompt_cache_options?.ttl).toBe("30m");
			// The configured Anthropic-vocabulary lifetime never reaches the wire verbatim.
			if (configured !== "30m") expect(bodies[0]).not.toContain(`"ttl":"${configured}"`);
			expect(out.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);
		});
	}

	it("recovers from an SDK-local cache-ttl rejection without failing the turn", async () => {
		// Defense in depth: even if a cache-lifetime value reached the SDK that its
		// local schema rejects (AI_InvalidArgumentError, no 400), recovery must drop
		// the field, retry once, remember the route, and let the turn land. The SDK
		// rejects promptCacheOptions BEFORE any fetch, so the first (failing) attempt
		// never reaches captureFetch; only the recovered, field-dropped retry does.
		const bodies: string[] = [];
		const captureFetch: typeof fetch = async (input, init) => {
			const req = new Request(input as RequestInfo, init);
			bodies.push(await req.clone().text());
			return responsesSse();
		};
		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-5.6-sol",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			siteId: "this-host:us-east-1",
		});

		// Force a value the SDK schema rejects locally by recording a use-value
		// decision the quantizer would otherwise never produce. Use the public recovery
		// state the driver reads from before building the request.
		(
			driver as unknown as {
				cacheRecovery: {
					record: (r: string, rej: { field: string; supportedValue?: string }, o: unknown) => void;
				};
			}
		).cacheRecovery.record(
			"openai.gpt-5.6-sol",
			{ field: "prompt_cache_options.ttl", supportedValue: "1h" },
			{ validValues: ["1h"] },
		);

		const out = await collect(driver.chat(responsesParams("30m")));

		// The turn still lands with a text answer; recovery dropped the bad field.
		expect(out.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);
		expect(bodies.length).toBeGreaterThanOrEqual(1);
		// The final, successful request carries no rejected lifetime value.
		expect(bodies.at(-1)).not.toContain('"ttl":"1h"');
	});

	it("recovers from a 400 naming prompt_cache_options (whole object) and remembers the drop", async () => {
		const bodies: string[] = [];
		let calls = 0;
		const captureFetch: typeof fetch = async (input, init) => {
			const req = new Request(input as RequestInfo, init);
			bodies.push(await req.clone().text());
			calls++;
			if (calls === 1) {
				return new Response(
					JSON.stringify({
						error: {
							message: "prompt_cache_options is not supported on this model",
							code: "invalid_request_body",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			return responsesSse();
		};
		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-5.4",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			siteId: "this-host:us-east-1",
		});

		const first = await collect(driver.chat(responsesParams("1h")));
		const second = await collect(driver.chat(responsesParams("1h")));

		expect(first.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);
		expect(second.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);
		expect(bodies).toHaveLength(3);
		expect(JSON.parse(bodies[0] ?? "{}").prompt_cache_options).toEqual({ ttl: "30m" });
		expect(JSON.parse(bodies[1] ?? "{}").prompt_cache_options).toBeUndefined();
		expect(JSON.parse(bodies[2] ?? "{}").prompt_cache_options).toBeUndefined();
	});
});

describe("BedrockMantleDriver — route-prefix recovery (requirement 4)", () => {
	// On the mantle host the correct path prefix (`/v1` vs `/openai/v1`) is only on
	// the model card. A request on the wrong prefix is rejected with "model
	// <model-id> isn't supported on this route". The driver starts on the documented
	// default (`/openai/v1` for the openai_responses mode, preserving today's
	// working configs byte-identical) and, on that rejection, retries ONCE on the
	// other prefix and remembers the working prefix per route — never a route
	// failure, same recovery family as cache-field recovery.
	const routeError = () =>
		new Response(
			JSON.stringify({
				error: {
					type: "invalid_request_error",
					message: "model openai.gpt-5.6-sol isn't supported on this route",
				},
			}),
			{ status: 400, headers: { "content-type": "application/json" } },
		);

	it("recovers to the other prefix on 'isn't supported on this route' and remembers it", async () => {
		const urls: string[] = [];
		const captureFetch: typeof fetch = async (input, init) => {
			const req = new Request(input as RequestInfo, init);
			urls.push(new URL(req.url).pathname);
			// The default /openai/v1 route is rejected; the /v1 route succeeds.
			if (new URL(req.url).pathname.startsWith("/openai/v1")) return routeError();
			return responsesSse();
		};
		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: "openai.gpt-5.6-sol",
			contextWindow: 272_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			siteId: "this-host:us-east-1",
		});
		const out = await collect(driver.chat(baseParams));
		// First attempt hit /openai/v1 and was rejected; recovery retried on /v1.
		expect(urls.some((u) => u.startsWith("/openai/v1"))).toBe(true);
		expect(urls.some((u) => u.startsWith("/v1"))).toBe(true);
		expect(out.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);

		// A SECOND turn on the same route goes straight to /v1 (remembered), no re-reject.
		urls.length = 0;
		await collect(driver.chat(baseParams));
		expect(urls.every((u) => u.startsWith("/v1"))).toBe(true);
	});
});

describe("Responses reasoning summaries and always-reasoning guards (#374)", () => {
	type WireBody = {
		max_output_tokens?: number;
		reasoning?: { effort?: string; summary?: string | null };
	};
	const summaryRejection = () =>
		new Response(
			JSON.stringify({
				error: {
					message: "Unsupported parameter: 'reasoning.summary'",
					type: "invalid_request_error",
				},
			}),
			{ status: 400, headers: { "content-type": "application/json" } },
		);
	function makeDriver(opts: {
		model: string;
		reasoningSummaries?: boolean;
		respond?: (call: number) => Response;
	}) {
		const bodies: WireBody[] = [];
		let call = 0;
		const captureFetch: typeof fetch = async (input, init) => {
			const req = new Request(input as RequestInfo, init);
			bodies.push(JSON.parse(await req.clone().text()) as WireBody);
			call++;
			return opts.respond ? opts.respond(call) : responsesSse();
		};
		const driver = new BedrockMantleDriver({
			region: "us-east-1",
			model: opts.model,
			contextWindow: 1_000_000,
			providerMode: "openai_responses",
			fetch: captureFetch,
			credentials: fakeCredentials,
			...(opts.reasoningSummaries !== undefined && {
				reasoningSummaries: opts.reasoningSummaries,
			}),
		});
		return { driver, bodies };
	}
	const summarized = (model: string, extra: Partial<ChatParams> = {}): ChatParams => ({
		model,
		messages: [{ role: "user", content: "hello" }],
		effort: "low",
		thinking: { type: "adaptive", display: "summarized" },
		...extra,
	});

	it("sends reasoning.summary auto on a bedrock-runtime route for a summarized turn", async () => {
		const { driver, bodies } = makeDriver({ model: "amazon.ergo-1.0", reasoningSummaries: true });
		await drain(driver.chat(summarized("amazon.ergo-1.0")));
		expect(bodies).toHaveLength(1);
		expect(bodies[0]?.reasoning?.summary).toBe("auto");
	});

	it("never sends reasoning.summary on a Mantle-host route, even for a summarized turn", async () => {
		const { driver, bodies } = makeDriver({ model: "openai.gpt-5.6-sol" });
		await drain(driver.chat(summarized("openai.gpt-5.6-sol")));
		expect(bodies[0]?.reasoning?.summary ?? null).toBeNull();
		expect(bodies[0]?.reasoning?.effort).toBe("low");
	});

	it("omits reasoning.summary on a runtime route when the turn does not ask for it", async () => {
		const { driver, bodies } = makeDriver({ model: "amazon.ergo-1.0", reasoningSummaries: true });
		await drain(
			driver.chat({
				model: "amazon.ergo-1.0",
				messages: [{ role: "user", content: "hi" }],
				effort: "low",
			}),
		);
		expect(bodies[0]?.reasoning?.summary ?? null).toBeNull();
	});

	it("retries once without the summary on an unsupported-summary 400 and remembers it", async () => {
		const { driver, bodies } = makeDriver({
			model: "amazon.ergo-1.0",
			reasoningSummaries: true,
			respond: (call) => (call === 1 ? summaryRejection() : responsesSse()),
		});
		const out = await collect(driver.chat(summarized("amazon.ergo-1.0")));
		expect(bodies).toHaveLength(2);
		expect(bodies[0]?.reasoning?.summary).toBe("auto");
		expect(bodies[1]?.reasoning?.summary ?? null).toBeNull();
		expect(out.some((c) => c.type === "text" && c.content.includes("answer"))).toBe(true);
		// The next turn on the same route starts without the summary: no new rejection.
		await drain(driver.chat(summarized("amazon.ergo-1.0")));
		expect(bodies).toHaveLength(3);
		expect(bodies[2]?.reasoning?.summary ?? null).toBeNull();
	});

	it("retries at most once: a rejection on the summary-free retry propagates", async () => {
		const { driver, bodies } = makeDriver({
			model: "amazon.ergo-1.0",
			reasoningSummaries: true,
			respond: () => summaryRejection(),
		});
		await expect(collect(driver.chat(summarized("amazon.ergo-1.0")))).rejects.toThrow();
		expect(bodies).toHaveLength(2);
	});

	it("does not retry a different 400 on a summarized turn", async () => {
		const { driver, bodies } = makeDriver({
			model: "amazon.ergo-1.0",
			reasoningSummaries: true,
			respond: () =>
				new Response(JSON.stringify({ error: { message: "model is overloaded" } }), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		});
		await expect(collect(driver.chat(summarized("amazon.ergo-1.0")))).rejects.toThrow();
		expect(bodies).toHaveLength(1);
	});

	it("maps a disabled-thinking turn to low effort on Ergo, never none", async () => {
		const { driver, bodies } = makeDriver({ model: "amazon.ergo-1.0", reasoningSummaries: true });
		await drain(
			driver.chat({
				model: "amazon.ergo-1.0",
				messages: [{ role: "user", content: "hi" }],
				thinking: { type: "disabled" },
			}),
		);
		expect(bodies[0]?.reasoning?.effort).toBe("low");
	});

	it("keeps none on a disabled-thinking turn for a model that can switch reasoning off", async () => {
		const { driver, bodies } = makeDriver({ model: "openai.gpt-5.6-sol" });
		await drain(
			driver.chat({
				model: "openai.gpt-5.6-sol",
				messages: [{ role: "user", content: "hi" }],
				thinking: { type: "disabled" },
			}),
		);
		expect(bodies[0]?.reasoning?.effort).toBe("none");
	});

	for (const small of [100, 200, 800]) {
		it(`floors a ${small}-token internal-call cap to 4096 on Ergo (profile id too)`, async () => {
			const { driver, bodies } = makeDriver({ model: "us.amazon.ergo-1.0" });
			await drain(
				driver.chat({
					model: "us.amazon.ergo-1.0",
					messages: [{ role: "user", content: "title?" }],
					max_tokens: small,
				}),
			);
			expect(bodies[0]?.max_output_tokens).toBe(4096);
		});
	}

	it("leaves an ordinary cap above the floor unchanged on Ergo", async () => {
		const { driver, bodies } = makeDriver({ model: "amazon.ergo-1.0" });
		await drain(
			driver.chat({
				model: "amazon.ergo-1.0",
				messages: [{ role: "user", content: "x" }],
				max_tokens: 32_768,
			}),
		);
		expect(bodies[0]?.max_output_tokens).toBe(32_768);
	});

	it("does not floor a small cap on a model outside the always-reasoning list", async () => {
		const { driver, bodies } = makeDriver({ model: "openai.gpt-5.6-sol" });
		await drain(
			driver.chat({
				model: "openai.gpt-5.6-sol",
				messages: [{ role: "user", content: "x" }],
				max_tokens: 100,
			}),
		);
		expect(bodies[0]?.max_output_tokens).toBe(100);
	});

	it("buildMantleOpenAIOptions keeps the null summary pin unless a route opts in", () => {
		expect(buildMantleOpenAIOptions("low").reasoningSummary).toBe(null);
		expect(
			buildMantleOpenAIOptions("low", false, undefined, { reasoningSummary: "auto" })
				.reasoningSummary,
		).toBe("auto");
		expect(
			buildMantleOpenAIOptions(undefined, true, undefined, { alwaysReasoning: true })
				.reasoningEffort,
		).toBe("low");
		expect(
			buildMantleOpenAIOptions("high", false, undefined, { alwaysReasoning: true }).reasoningEffort,
		).toBe("high");
		expect(
			buildMantleOpenAIOptions("none", false, undefined, { alwaysReasoning: true }).reasoningEffort,
		).toBe("low");
	});
});
