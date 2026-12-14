/**
 * Bedrock encrypted-reasoning replay on OpenAI models (#696).
 *
 * A Bedrock namespace serves `openai.*` models over the Responses protocol on
 * bedrock-runtime (`BedrockMantleDriver` in `openai_responses` mode), so those
 * routes mint and replay OpenAI encrypted reasoning. Two Bedrock accounts on
 * one host and region (e.g. `bedrock-main` and `bedrock-share`) are distinct
 * deployments: one account's blob is rejected by the other with "encrypted
 * reasoning was created for a different account or provider". The deployment
 * identity carries the backend id so a foreign account's blob is dropped before
 * the request is built, and that rejection wording triggers the one
 * strip-and-retry.
 *
 * The Converse driver never sends encrypted reasoning (the Converse wire has no
 * field for it), and Anthropic signature replay is unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BedrockDriver } from "../drivers/bedrock";
import { BedrockMantleDriver } from "../drivers/bedrock-mantle";
import type { ChatParams, LLMMessage } from "../types";

const SITE = "site-a";
const REGION = "us-east-1";
const MODEL = "openai.gpt-6.2-sol";
const RUNTIME_RESPONSES = `https://bedrock-runtime.${REGION}.amazonaws.com/openai/v1`;
const fakeCredentials = async () => ({
	accessKeyId: "AKIDEXAMPLE",
	secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
	sessionToken: "SESSION",
});

function openAiError(message: string): Response {
	return new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});
}
const DIFFERENT_ACCOUNT = "encrypted reasoning was created for a different account or provider";

function history(blocks: Array<{ enc: string; origin?: string }>): LLMMessage[] {
	return [
		{ role: "user", content: "ask" },
		{
			role: "assistant",
			content: [
				...blocks.map((b) => ({
					type: "thinking" as const,
					thinking: "",
					reasoning_encrypted_content: b.enc,
					...(b.origin && { reasoning_origin: b.origin }),
				})),
				{ type: "text" as const, text: "prior" },
			],
		},
		{ role: "user", content: "next" },
	];
}

async function run(
	driver: { chat(p: ChatParams): AsyncIterable<unknown> },
	params: Partial<ChatParams>,
): Promise<{ error?: unknown }> {
	try {
		for await (const _ of driver.chat({ messages: [], ...params } as ChatParams)) {
			// drain
		}
		return {};
	} catch (error) {
		return { error };
	}
}

function runtimeResponsesDriver(
	backendId: string,
	respond: (call: number) => Response,
	bodies: string[],
): BedrockMantleDriver {
	let call = 0;
	return new BedrockMantleDriver({
		region: REGION,
		model: MODEL,
		contextWindow: 1_000_000,
		providerMode: "openai_responses",
		baseUrl: RUNTIME_RESPONSES,
		credentials: fakeCredentials,
		siteId: SITE,
		originDetail: backendId,
		fetch: async (input, init) => {
			bodies.push(await new Request(input as RequestInfo, init).clone().text());
			call++;
			return respond(call);
		},
	});
}

const originOf = (backendId: string) =>
	`${SITE}:bedrock-mantle:${REGION}:openai_responses:${backendId}`;

describe("Bedrock OpenAI encrypted-reasoning provenance (#696)", () => {
	it("drops a blob minted by another Bedrock account on the same host and region", async () => {
		const bodies: string[] = [];
		const d = runtimeResponsesDriver("bedrock-share", () => openAiError("Malformed"), bodies);
		await run(d, {
			model: MODEL,
			messages: history([
				{ enc: "ENC-main", origin: originOf("bedrock-main") },
				{ enc: "ENC-share", origin: originOf("bedrock-share") },
			]),
		});
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).not.toContain("ENC-main");
		expect(bodies[0]).toContain("ENC-share");
	});

	it("drops encrypted reasoning minted under a chatgpt-oauth origin", async () => {
		const bodies: string[] = [];
		const d = runtimeResponsesDriver("bedrock-main", () => openAiError("Malformed"), bodies);
		await run(d, {
			model: MODEL,
			messages: history([{ enc: "ENC-codex", origin: "codex-host:chatgpt-oauth:codex-work" }]),
		});
		expect(bodies[0]).not.toContain("ENC-codex");
		expect(bodies[0]).toContain("prior");
	});

	it("retries once with encrypted reasoning stripped on the different-account rejection", async () => {
		const bodies: string[] = [];
		const d = runtimeResponsesDriver(
			"bedrock-main",
			(call) => (call === 1 ? openAiError(DIFFERENT_ACCOUNT) : openAiError("Malformed")),
			bodies,
		);
		// An unstamped (legacy) blob survives layer 1 and reaches the wire.
		const { error } = await run(d, { model: MODEL, messages: history([{ enc: "ENC-legacy" }]) });
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toContain("ENC-legacy");
		expect(bodies[1]).not.toContain("ENC-legacy");
		expect(bodies[1]).toContain("prior");
		expect(String((error as Error).message)).toContain("Malformed");
	});

	it("does not retry an unrelated rejection", async () => {
		const bodies: string[] = [];
		const d = runtimeResponsesDriver("bedrock-main", () => openAiError("Malformed"), bodies);
		await run(d, { model: MODEL, messages: history([{ enc: "ENC-legacy" }]) });
		expect(bodies).toHaveLength(1);
	});
});

describe("Bedrock Converse reasoning replay (#696)", () => {
	const savedToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
	beforeEach(() => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "test-token";
	});
	afterEach(() => {
		if (savedToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
		else process.env.AWS_BEARER_TOKEN_BEDROCK = savedToken;
	});

	function converseDriver(model: string, bodies: string[]): BedrockDriver {
		return new BedrockDriver({
			region: REGION,
			model,
			contextWindow: 100_000,
			siteId: SITE,
			fetch: (async (_url: unknown, init?: RequestInit) => {
				bodies.push(String(init?.body ?? ""));
				return new Response(JSON.stringify({ message: "Malformed input request" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});
	}

	it("never sends replayed OpenAI encrypted reasoning on the Converse wire", async () => {
		const bodies: string[] = [];
		const model = "openai.gpt-oss-120b-1:0";
		await run(converseDriver(model, bodies), {
			model,
			messages: history([{ enc: "ENC-codex", origin: "codex-host:chatgpt-oauth" }]),
		});
		expect(bodies[0]).not.toContain("ENC-codex");
		expect(bodies[0]).toContain("prior");
	});

	it("keeps Anthropic signature replay unchanged", async () => {
		const bodies: string[] = [];
		const model = "us.anthropic.claude-sonnet-4-6";
		await run(converseDriver(model, bodies), {
			model,
			messages: [
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "reasoned", signature: "SIG-1" },
						{ type: "text", text: "prior" },
					],
				},
				{ role: "user", content: "next" },
			],
		});
		expect(bodies[0]).toContain("SIG-1");
		expect(bodies[0]).toContain("reasoned");
	});
});
