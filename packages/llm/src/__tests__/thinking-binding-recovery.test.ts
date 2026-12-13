import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AnthropicDriver, withAnthropicThinkingBinding } from "../drivers/anthropic";
import { BedrockDriver, buildConverseThinkingBinding } from "../drivers/bedrock";
import { BedrockMantleDriver } from "../drivers/bedrock-mantle";
import {
	isThinkingBindingControlRejection,
	isThinkingSignatureBindingRejection,
	THINKING_BINDING_BETA,
	ThinkingBindingState,
	withThinkingBindingRecovery,
} from "../drivers/thinking-binding-recovery";
import type { ChatParams, StreamChunk } from "../types";

// #650: signed thinking blocks are bound to the prefix that minted them, and
// Bound rewrites earlier context between turns. Requests ask the provider to
// drop a mismatched block, and a stale-signature 400 retries once stripped.

const SIGNATURE_REJECTION =
	'messages.3.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block". That setting requires the `thinking-binding-controls-2026-08-01` value in the `anthropic-beta` header.';

function anthropicSse(): Response {
	const events = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-fable-5-2",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 10, output_tokens: 1 },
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
			delta: { type: "text_delta", text: "ok" },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 2 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	].join("");
	return new Response(events, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function badRequest(message: string): Response {
	return new Response(
		JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

async function collect(it: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
	const out: StreamChunk[] = [];
	for await (const c of it) out.push(c);
	return out;
}

function textOf(chunks: StreamChunk[]): string {
	return chunks
		.filter((c): c is Extract<StreamChunk, { type: "text" }> => c.type === "text")
		.map((c) => c.content)
		.join("");
}

// A replayed signed thinking block whose prefix has since been rewritten.
const replayParams: ChatParams = {
	model: "claude-fable-5-2",
	thinking: { type: "adaptive", display: "summarized" },
	messages: [
		{ role: "user", content: "first question" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "earlier reasoning", signature: "sig-earlier" },
				{ type: "text", text: "earlier answer" },
			],
		},
		{ role: "user", content: "follow-up" },
	],
};

interface Captured {
	headers: Headers;
	body: string;
}

function capturingFetch(responses: Array<() => Response>, captured: Captured[]): typeof fetch {
	let i = 0;
	return (async (input: unknown, init?: RequestInit) => {
		// The SigV4 fetch hands a signed Request; plain drivers pass (url, init).
		if (input instanceof Request) {
			captured.push({ headers: input.headers, body: await input.clone().text() });
		} else {
			captured.push({
				headers: new Headers(init?.headers),
				body: typeof init?.body === "string" ? init.body : "",
			});
		}
		const make = responses[Math.min(i, responses.length - 1)] as () => Response;
		i++;
		return make();
	}) as typeof fetch;
}

describe("thinking-binding classifiers", () => {
	it("recognizes the stale-signature 400 and not other errors", () => {
		const err = { statusCode: 400, responseBody: JSON.stringify({ message: SIGNATURE_REJECTION }) };
		expect(isThinkingSignatureBindingRejection(err)).toBe(true);
		expect(
			isThinkingSignatureBindingRejection({ statusCode: 500, message: SIGNATURE_REJECTION }),
		).toBe(false);
		expect(
			isThinkingSignatureBindingRejection({ statusCode: 400, message: "max_tokens too big" }),
		).toBe(false);
	});

	it("separates a rejected binding control from the signature rejection that names it", () => {
		expect(
			isThinkingBindingControlRejection({
				statusCode: 400,
				message: `Unexpected value(s) \`${THINKING_BINDING_BETA}\` for the \`anthropic-beta\` header.`,
			}),
		).toBe(true);
		expect(
			isThinkingBindingControlRejection({
				statusCode: 400,
				message: "thinking.block_binding: Extra inputs are not permitted",
			}),
		).toBe(true);
		expect(
			isThinkingBindingControlRejection({ statusCode: 400, message: SIGNATURE_REJECTION }),
		).toBe(false);
	});
});

describe("withThinkingBindingRecovery", () => {
	it("does not retry once content has been delivered", async () => {
		let runs = 0;
		const stream = withThinkingBindingRecovery<string>({
			routeId: "r",
			state: new ThinkingBindingState(),
			controlsApplicable: true,
			run: async function* () {
				runs++;
				yield "content";
				throw Object.assign(new Error(SIGNATURE_REJECTION), { statusCode: 400 });
			},
		});
		const out: string[] = [];
		await expect(
			(async () => {
				for await (const c of stream) out.push(c);
			})(),
		).rejects.toThrow("Invalid `signature`");
		expect(runs).toBe(1);
		expect(out).toEqual(["content"]);
	});
});

describe("buildConverseThinkingBinding", () => {
	it("moves adaptive thinking into additionalModelRequestFields with drop_block and the beta", () => {
		const out = buildConverseThinkingBinding(
			{ type: "adaptive", display: "summarized", maxReasoningEffort: "high" },
			true,
		);
		expect(out.reasoningConfig).toEqual({ maxReasoningEffort: "high" });
		expect(out.additionalModelRequestFields).toEqual({
			anthropic_beta: [THINKING_BINDING_BETA],
			thinking: {
				type: "adaptive",
				display: "summarized",
				block_binding: { prefix_mismatch_behavior: "drop_block" },
			},
		});
	});

	it("leaves enabled/disabled thinking and disabled controls on the SDK path", () => {
		const enabled = { type: "enabled" as const, budgetTokens: 1024 };
		expect(buildConverseThinkingBinding(enabled, true)).toEqual({ reasoningConfig: enabled });
		const adaptive = { type: "adaptive" as const };
		expect(buildConverseThinkingBinding(adaptive, false)).toEqual({ reasoningConfig: adaptive });
	});
});

describe("withAnthropicThinkingBinding", () => {
	it("adds blockBinding to adaptive thinking only", () => {
		expect(
			withAnthropicThinkingBinding({ thinking: { type: "adaptive" }, effort: "high" }, true),
		).toEqual({
			thinking: { type: "adaptive", blockBinding: { prefixMismatchBehavior: "drop_block" } },
			effort: "high",
		});
		const enabled = { thinking: { type: "enabled" as const, budgetTokens: 10 } };
		expect(withAnthropicThinkingBinding(enabled, true)).toBe(enabled);
	});
});

describe("AnthropicDriver thinking binding (#650)", () => {
	const make = (fetch: typeof fetch) =>
		new AnthropicDriver({ apiKey: "k", model: "claude-fable-5-2", contextWindow: 200000, fetch });

	it("sends drop_block and the binding beta on a request that replays signed thinking", async () => {
		const captured: Captured[] = [];
		const chunks = await collect(make(capturingFetch([anthropicSse], captured)).chat(replayParams));
		expect(textOf(chunks)).toBe("ok");
		expect(captured).toHaveLength(1);
		const body = JSON.parse(captured[0]?.body ?? "{}");
		expect(body.thinking).toMatchObject({
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		expect(captured[0]?.headers.get("anthropic-beta")).toContain(THINKING_BINDING_BETA);
		expect(captured[0]?.body).toContain("sig-earlier");
	});

	it("retries once with replayed thinking removed after a stale-signature 400", async () => {
		const captured: Captured[] = [];
		const driver = make(
			capturingFetch([() => badRequest(SIGNATURE_REJECTION), anthropicSse], captured),
		);
		const chunks = await collect(driver.chat(replayParams));
		expect(textOf(chunks)).toBe("ok");
		expect(captured).toHaveLength(2);
		expect(captured[0]?.body).toContain("sig-earlier");
		expect(captured[1]?.body).not.toContain("sig-earlier");
		expect(captured[1]?.body).not.toContain("earlier reasoning");
		// The inline text of the same assistant turn still replays.
		expect(captured[1]?.body).toContain("earlier answer");
	});

	it("remembers a route that rejects the binding control and stops sending it", async () => {
		const captured: Captured[] = [];
		const driver = make(
			capturingFetch(
				[
					() =>
						badRequest(
							`Unexpected value(s) \`${THINKING_BINDING_BETA}\` for the anthropic-beta header`,
						),
					anthropicSse,
				],
				captured,
			),
		);
		expect(textOf(await collect(driver.chat(replayParams)))).toBe("ok");
		expect(textOf(await collect(driver.chat(replayParams)))).toBe("ok");
		expect(captured).toHaveLength(3);
		expect(captured[0]?.body).toContain("block_binding");
		expect(captured[1]?.body).not.toContain("block_binding");
		expect(captured[2]?.body).not.toContain("block_binding");
		expect(captured[2]?.headers.get("anthropic-beta") ?? "").not.toContain(THINKING_BINDING_BETA);
	});
});

describe("BedrockMantleDriver anthropic mode thinking binding (#650)", () => {
	const fakeCredentials = async () => ({
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
		sessionToken: "SESSION",
	});
	const make = (fetch: typeof fetch) =>
		new BedrockMantleDriver({
			region: "us-east-1",
			model: "anthropic.claude-fable-5-2",
			contextWindow: 200000,
			providerMode: "anthropic",
			credentials: fakeCredentials,
			fetch,
		});
	const mantleParams: ChatParams = {
		...replayParams,
		model: "anthropic.claude-fable-5-2",
		// A developer message before an assistant turn exercises the
		// mid-conversation system path the Mantle anthropic mode enables.
		messages: [
			replayParams.messages[0] as ChatParams["messages"][number],
			{ role: "developer", content: "stay brief" },
			...replayParams.messages.slice(1),
		],
	};

	it("sends drop_block and the binding beta on a request that replays signed thinking", async () => {
		const captured: Captured[] = [];
		await collect(make(capturingFetch([anthropicSse], captured)).chat(mantleParams));
		const beta = captured[0]?.headers.get("anthropic-beta") ?? "";
		expect(beta).toContain(THINKING_BINDING_BETA);
		expect(JSON.parse(captured[0]?.body ?? "{}").thinking).toEqual({
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
	});

	it("retries once with replayed thinking removed after a stale-signature 400", async () => {
		const captured: Captured[] = [];
		const driver = make(
			capturingFetch([() => badRequest(SIGNATURE_REJECTION), anthropicSse], captured),
		);
		expect(textOf(await collect(driver.chat(mantleParams)))).toBe("ok");
		expect(captured).toHaveLength(2);
		expect(captured[1]?.body).not.toContain("sig-earlier");
	});
});

// The incident route: Bedrock Converse via @ai-sdk/amazon-bedrock. The SDK
// rebuilds `additionalModelRequestFields.thinking` from `reasoningConfig.type`,
// so these tests read the request body the SDK actually builds. An SDK upgrade
// that drops `block_binding` or the beta fails here rather than in production.
describe("BedrockDriver Converse thinking binding (#650)", () => {
	const savedToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
	beforeEach(() => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "test-token";
	});
	afterEach(() => {
		if (savedToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
		else process.env.AWS_BEARER_TOKEN_BEDROCK = savedToken;
	});

	const model = "us.anthropic.claude-fable-5-2";
	const converseParams: ChatParams = { ...replayParams, model, effort: "high" };
	const converseReject = (message: string) => () =>
		new Response(JSON.stringify({ message }), {
			status: 400,
			headers: { "content-type": "application/json", "x-amzn-errortype": "ValidationException" },
		});

	async function drive(responses: Array<() => Response>): Promise<Captured[]> {
		const captured: Captured[] = [];
		const driver = new BedrockDriver({
			region: "us-east-1",
			model,
			contextWindow: 1_000_000,
			fetch: capturingFetch(responses, captured),
		});
		try {
			for await (const _ of driver.chat(converseParams)) {
				// drain
			}
		} catch {
			// The final stub 400s; only the captured request bodies matter.
		}
		return captured;
	}

	it("sends thinking.block_binding and the binding beta in additionalModelRequestFields", async () => {
		const captured = await drive([converseReject("stub")]);
		expect(captured).toHaveLength(1);
		const body = JSON.parse(captured[0]?.body ?? "{}");
		const extra = body.additionalModelRequestFields as Record<string, unknown>;
		expect(extra.anthropic_beta).toEqual([THINKING_BINDING_BETA]);
		expect(extra.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		// The replayed signed block is still sent on the first attempt.
		expect(captured[0]?.body).toContain("sig-earlier");
	});

	it("resends once with replayed thinking stripped after a stale-signature 400", async () => {
		const captured = await drive([converseReject(SIGNATURE_REJECTION), converseReject("stub")]);
		expect(captured).toHaveLength(2);
		expect(captured[0]?.body).toContain("sig-earlier");
		expect(captured[1]?.body).not.toContain("sig-earlier");
		expect(captured[1]?.body).not.toContain("earlier reasoning");
		expect(captured[1]?.body).toContain("earlier answer");
		// The binding control still rides on the stripped retry.
		const retry = JSON.parse(captured[1]?.body ?? "{}");
		expect(retry.additionalModelRequestFields.thinking.block_binding).toEqual({
			prefix_mismatch_behavior: "drop_block",
		});
	});
});
