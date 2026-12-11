import { describe, expect, it } from "bun:test";
import type { DecisionParams, StreamChunk } from "../../types";
import type { CopilotAccountInfo } from "./auth-core";
import {
	appendReasoningOpaque,
	GitHubCopilotDriver,
	injectReasoningOpaque,
	MAX_REASONING_OPAQUE_CHARS,
	messagesHaveImages,
	resolveReasoningEffort,
} from "./driver";
import type { CopilotTokenManager } from "./token-store";

const account: CopilotAccountInfo = {
	chatEnabled: true,
	copilotPlan: "individual",
	apiEndpoint: "https://api.individual.githubcopilot.com",
};

const tokenManager = {
	getAccessToken: async () => "ghu_abc",
} as unknown as CopilotTokenManager;

/** A minimal Anthropic Messages SSE the @ai-sdk/anthropic parser accepts. */
function messagesSse(): Response {
	const events = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4.5",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 3, output_tokens: 0 },
			},
		})}`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "hi" },
		})}`,
		`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 1 },
		})}`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
	].join("\n\n");
	return new Response(`${events}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/** A minimal /responses SSE the @ai-sdk/openai Responses parser accepts. */
function responsesSse(modelId: string): Response {
	const events = [
		`event: response.created\ndata: ${JSON.stringify({
			type: "response.created",
			response: { id: "resp_1", created_at: 0, model: modelId },
		})}`,
		`event: response.completed\ndata: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: "resp_1",
				model: modelId,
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

/** A chat-completions SSE the @ai-sdk/openai .chat parser accepts. */
function chatSse(modelId: string): Response {
	const events = [
		JSON.stringify({
			id: "c1",
			object: "chat.completion.chunk",
			model: modelId,
			choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
		}),
		JSON.stringify({
			id: "c1",
			object: "chat.completion.chunk",
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
		}),
		"[DONE]",
	]
		.map((d) => `data: ${d}`)
		.join("\n\n");
	return new Response(`${events}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/**
 * A fake fetch that answers the control-plane routes (/models, /auto) and routes
 * inference by URL + records every request for assertions.
 */
function makeFetch(opts: {
	catalog?: unknown[];
	auto?: { session_token: string; selected_model: { id: string }; expires_at: number };
	requests: Request[];
}): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		opts.requests.push(req);
		const url = new URL(req.url);
		if (url.pathname.endsWith("/models")) {
			return new Response(JSON.stringify({ data: opts.catalog ?? [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (url.pathname.endsWith("/auto")) {
			return new Response(JSON.stringify(opts.auto ?? {}), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (url.pathname.endsWith("/v1/messages")) return messagesSse();
		if (url.pathname.endsWith("/responses")) return responsesSse("gpt-5.6");
		if (url.pathname.endsWith("/chat/completions")) return chatSse("gpt-4.1");
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
	for await (const _ of stream) {
		// consume
	}
}

async function collectChunks(stream: AsyncIterable<unknown>): Promise<unknown[]> {
	const chunks: unknown[] = [];
	for await (const c of stream) chunks.push(c);
	return chunks;
}

function doneChunk(chunks: unknown[]): { type: "done"; cost_usd?: number } | undefined {
	return chunks.find(
		(c): c is { type: "done"; cost_usd?: number } =>
			typeof c === "object" && c !== null && (c as { type?: string }).type === "done",
	);
}

/** Find the single inference request among all recorded requests. */
function inferenceRequest(requests: Request[]): Request {
	const inf = requests.find((r) => {
		const p = new URL(r.url).pathname;
		return (
			p.endsWith("/v1/messages") || p.endsWith("/responses") || p.endsWith("/chat/completions")
		);
	});
	if (!inf) throw new Error("no inference request issued");
	return inf;
}

describe("messagesHaveImages", () => {
	it("detects image and file_ref content blocks", () => {
		expect(messagesHaveImages([{ role: "user", content: "hi" }])).toBe(false);
		expect(
			messagesHaveImages([
				{
					role: "user",
					content: [
						{ type: "text", text: "look" },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
					],
				},
			]),
		).toBe(true);
		expect(
			messagesHaveImages([
				{
					role: "user",
					content: [
						{
							type: "image",
							source: { type: "file_ref", file_id: "f1", media_type: "image/png" },
						},
					],
				},
			]),
		).toBe(true);
	});
});

describe("GitHubCopilotDriver routing", () => {
	it("routes a claude-* model over the Anthropic Messages endpoint with the Bearer and integration id", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [
					{ id: "claude-sonnet-4.5", supported_endpoints: ["/v1/messages", "/chat/completions"] },
				],
				requests,
			}),
		});
		await drain(driver.chat({ messages: [{ role: "user", content: "hi" }] }));
		const inf = inferenceRequest(requests);
		expect(new URL(inf.url).pathname).toBe("/v1/messages");
		expect(inf.headers.get("authorization")).toBe("Bearer ghu_abc");
		expect(inf.headers.get("copilot-integration-id")).toBe("copilot-developer-cli");
		expect(inf.headers.get("x-api-key")).toBeNull();
		// Latest message is a user turn → initiator user.
		expect(inf.headers.get("x-initiator")).toBe("user");
	});

	it("routes a gpt-5.x model over the Responses endpoint", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [{ id: "gpt-5.6", supported_endpoints: ["/responses"] }],
				requests,
			}),
		});
		await drain(driver.chat({ messages: [{ role: "user", content: "hi" }] }));
		expect(new URL(inferenceRequest(requests).url).pathname).toBe("/responses");
	});

	it("stamps the messages route's cost with the 1h cache-write subset at cache_write_1h_price", async () => {
		// The messages route is tagged usageProvider: "anthropic", so the bridge
		// extracts the 1h/5m split from providerMetadata.anthropic.usage.cache_creation
		// and stampCost prices the 1h subset at cache_write_1h_price.
		const requests: Request[] = [];
		// A messages SSE whose message_start usage carries a cache_creation split:
		// 1000 cache-write tokens total, 600 of them 1h.
		const splitMessagesSse = () => {
			const events = [
				`event: message_start\ndata: ${JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_1",
						type: "message",
						role: "assistant",
						model: "claude-haiku-5.5",
						content: [],
						stop_reason: null,
						usage: {
							input_tokens: 3,
							output_tokens: 0,
							cache_creation_input_tokens: 1000,
							cache_creation: {
								ephemeral_1h_input_tokens: 600,
								ephemeral_5m_input_tokens: 400,
							},
						},
					},
				})}`,
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				})}`,
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "hi" },
				})}`,
				`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
				`event: message_delta\ndata: ${JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { output_tokens: 1 },
				})}`,
				`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
			].join("\n\n");
			return new Response(`${events}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			requests.push(req);
			const url = new URL(req.url);
			if (url.pathname.endsWith("/models")) {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "claude-haiku-5.5",
								supported_endpoints: ["/v1/messages"],
								billing: {
									token_prices: {
										batch_size: 1_000_000,
										default: {
											input_price: 10,
											output_price: 50,
											cache_read_price: 1,
											cache_write_price: 12.5,
											cache_write_1h_price: 20,
										},
									},
								},
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.pathname.endsWith("/v1/messages")) return splitMessagesSse();
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "claude-haiku-5.5",
			contextWindow: 200000,
			account,
			fetch: fetchImpl,
		});
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		const done = doneChunk(chunks) as
			| {
					type: "done";
					cost_usd?: number;
					usage: {
						input_tokens: number;
						output_tokens: number;
						cache_read_tokens: number | null;
						cache_write_tokens: number | null;
						cache_write_1h_tokens?: number | null;
					};
			  }
			| undefined;
		// The split rode through to the done usage: 600 of the 1000 cache-write tokens.
		expect(done?.usage.cache_write_tokens).toBe(1000);
		expect(done?.usage.cache_write_1h_tokens).toBe(600);
		// Cost derives from the reported usage so it is independent of how the
		// anthropic adapter reports input_tokens. The 1h subset (600) prices at
		// cache_write_1h_price (20) and the remaining 400 at cache_write_price (12.5);
		// if the split were dropped the whole 1000 would price at 12.5 and this would
		// fail. Units: USD = tokens * price / batch_size(1e6) / 100.
		const u = done?.usage;
		const expected =
			((u?.input_tokens ?? 0) * 10 +
				(u?.output_tokens ?? 0) * 50 +
				(u?.cache_read_tokens ?? 0) * 1 +
				400 * 12.5 +
				600 * 20) /
			1_000_000 /
			100;
		expect(done?.cost_usd).toBeCloseTo(expected, 14);
	});

	it("stamps done.cost_usd from the catalog pricing for a fixed model", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [
					{
						id: "gpt-5.6",
						supported_endpoints: ["/responses"],
						billing: {
							token_prices: {
								batch_size: 1_000_000,
								default: { input_price: 100, output_price: 800 },
							},
						},
					},
				],
				requests,
			}),
		});
		// responsesSse reports input_tokens: 3, output_tokens: 1.
		// USD = (3*100 + 1*800) / 1e6 / 100 = 1100 / 1e8.
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		const done = doneChunk(chunks) as
			| {
					cost_usd?: number;
					cost_breakdown?: { input: number; output: number; cacheRead: number; cacheWrite: number };
			  }
			| undefined;
		expect(done?.cost_usd).toBeCloseTo(1100 / 1e8, 14);
		// The stamped parts are each component at its own rate and sum to cost_usd.
		expect(done?.cost_breakdown?.input).toBeCloseTo(300 / 1e8, 14);
		expect(done?.cost_breakdown?.output).toBeCloseTo(800 / 1e8, 14);
		expect(done?.cost_breakdown?.cacheRead).toBe(0);
		expect(done?.cost_breakdown?.cacheWrite).toBe(0);
	});

	it("stamps done.cost_usd from the selected model's catalog price when model is auto", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "auto",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				auto: {
					session_token: "sess_1",
					selected_model: { id: "gpt-5.6" },
					expires_at: Date.now() / 1000 + 3600,
				},
				catalog: [
					{
						id: "gpt-5.6",
						supported_endpoints: ["/responses"],
						billing: {
							token_prices: {
								batch_size: 1_000_000,
								default: { input_price: 100, output_price: 800 },
							},
							auto_discount: 0.5,
						},
					},
				],
				requests,
			}),
		});
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		const done = doneChunk(chunks);
		// auto route applies the 0.5 auto_discount: (1100 / 1e8) * 0.5.
		expect(done?.cost_usd).toBeCloseTo((1100 / 1e8) * 0.5, 14);
	});

	it("leaves done.cost_usd unset when the catalog has no pricing for the model", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [{ id: "gpt-5.6", supported_endpoints: ["/responses"] }],
				requests,
			}),
		});
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		const done = doneChunk(chunks);
		expect(done?.cost_usd).toBeUndefined();
	});

	it("routes a gpt-4.1 model over chat completions and uses the name heuristic when absent from the catalog", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			account,
			fetch: makeFetch({ catalog: [], requests }),
		});
		await drain(driver.chat({ messages: [{ role: "user", content: "hi" }] }));
		expect(new URL(inferenceRequest(requests).url).pathname).toBe("/chat/completions");
	});

	it("surfaces a chat-route reasoning_opaque delta as a thinking chunk carrying the opaque blob", async () => {
		// LIVE SSE SHAPE (captured against Copilot /chat/completions for gemini-4-neon,
		// 2026-11-22): the model's reasoning rides in a non-standard `delta.reasoning_opaque`
		// field @ai-sdk/openai .chat drops entirely. A turn that spends its whole output
		// budget on reasoning then surfaces NOTHING — recorded as a silent success. The
		// driver must lift reasoning_opaque into a thinking chunk so the output is visible
		// and the loop's degenerate-turn guard sees thinking present.
		const reasoningOpaqueChatSse = () => {
			const events = [
				JSON.stringify({
					id: "c1",
					object: "chat.completion.chunk",
					model: "gemini-4-neon",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								content: null,
								reasoning_opaque: "OPAQUE-REASONING-BLOB",
							},
							finish_reason: null,
						},
					],
				}),
				JSON.stringify({
					id: "c1",
					object: "chat.completion.chunk",
					model: "gemini-4-neon",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: {
						prompt_tokens: 59,
						completion_tokens: 131,
						total_tokens: 190,
						completion_tokens_details: { reasoning_tokens: 120 },
					},
				}),
				"[DONE]",
			]
				.map((d) => `data: ${d}`)
				.join("\n\n");
			return new Response(`${events}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const requests: Request[] = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			requests.push(req);
			const url = new URL(req.url);
			if (url.pathname.endsWith("/models")) {
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.pathname.endsWith("/chat/completions")) return reasoningOpaqueChatSse();
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gemini-4-neon",
			contextWindow: 700_000,
			account,
			fetch: fetchImpl,
		});
		const chunks = (await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		)) as Array<Record<string, unknown>>;
		expect(new URL(inferenceRequest(requests).url).pathname).toBe("/chat/completions");
		const thinking = chunks.find(
			(c) => c.type === "thinking" && c.reasoning_encrypted_content === "OPAQUE-REASONING-BLOB",
		);
		expect(thinking).toBeDefined();
	});

	it("sets x-initiator agent when the latest message is a tool result", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			account,
			fetch: makeFetch({ catalog: [], requests }),
		});
		await drain(
			driver.chat({
				messages: [
					{ role: "user", content: "run it" },
					{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
					{
						role: "tool_result",
						content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }],
					},
				],
			}),
		);
		expect(inferenceRequest(requests).headers.get("x-initiator")).toBe("agent");
	});

	it("resolves model:auto to the selected model, routes it, and carries the session token", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "auto",
			contextWindow: 200000,
			account,
			now: () => 0,
			fetch: makeFetch({
				catalog: [{ id: "mai-code-2-flash", supported_endpoints: ["/responses"] }],
				auto: {
					session_token: "sess-xyz",
					selected_model: { id: "mai-code-2-flash" },
					expires_at: 3600,
				},
				requests,
			}),
		});
		await drain(
			driver.chat({ threadId: "t-1", messages: [{ role: "user", content: "pick one" }] }),
		);
		// The /auto call happened.
		expect(requests.some((r) => new URL(r.url).pathname.endsWith("/auto"))).toBe(true);
		const inf = inferenceRequest(requests);
		expect(new URL(inf.url).pathname).toBe("/responses");
		expect(inf.headers.get("copilot-session-token")).toBe("sess-xyz");
	});

	it("reports vision + prompt_caching capabilities", () => {
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
			fetch: makeFetch({ requests: [] }),
		});
		const caps = driver.capabilities();
		expect(caps.vision).toBe(true);
		expect(caps.prompt_caching).toBe(true);
		expect(caps.tool_use).toBe(true);
		expect(caps.max_context).toBe(200000);
	});

	it("reports extended_thinking true when the configured model routes to messages", () => {
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
			fetch: makeFetch({ requests: [] }),
		});
		expect(driver.capabilities().extended_thinking).toBe(true);
	});

	it("reports extended_thinking false when the configured model routes to responses or chat", () => {
		const responses = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 200000,
			account,
			fetch: makeFetch({ requests: [] }),
		});
		expect(responses.capabilities().extended_thinking).toBe(false);
		const chat = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			account,
			fetch: makeFetch({ requests: [] }),
		});
		expect(chat.capabilities().extended_thinking).toBe(false);
	});
});

describe("GitHubCopilotDriver system prompt (Messages route)", () => {
	it("sends the system text in the request body on a Claude turn with a system prompt", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [{ id: "claude-sonnet-4.5", supported_endpoints: ["/v1/messages"] }],
				requests,
			}),
		});
		// Before the fix this threw synchronously: streamText rejects a role:"system"
		// message without allowSystemInMessages, so the request never left.
		await drain(
			driver.chat({
				system: "You are a careful assistant.",
				messages: [{ role: "user", content: "hi" }],
			}),
		);
		const inf = inferenceRequest(requests);
		expect(new URL(inf.url).pathname).toBe("/v1/messages");
		const body = JSON.parse(await inf.text()) as {
			system?: Array<{ type?: string; text?: string; cache_control?: unknown }> | string;
		};
		const systemText =
			typeof body.system === "string"
				? body.system
				: (body.system ?? []).map((b) => b.text ?? "").join("");
		expect(systemText).toContain("You are a careful assistant.");
	});

	it("carries cache_control on the system block when caching is enabled", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [{ id: "claude-sonnet-4.5", supported_endpoints: ["/v1/messages"] }],
				requests,
			}),
		});
		await drain(
			driver.chat({
				system: "You are a careful assistant.",
				cache_ttl: "5m",
				messages: [{ role: "user", content: "hi" }],
			}),
		);
		const inf = inferenceRequest(requests);
		const body = JSON.parse(await inf.text()) as {
			system?: Array<{ type?: string; text?: string; cache_control?: unknown }>;
		};
		expect(Array.isArray(body.system)).toBe(true);
		const block = (body.system ?? []).find((b) => (b.text ?? "").includes("careful"));
		expect(block?.cache_control).toBeDefined();
	});
});

describe("GitHubCopilotDriver reasoning effort (Responses route)", () => {
	async function responsesBody(
		params: Parameters<GitHubCopilotDriver["chat"]>[0],
		catalog: unknown[],
	): Promise<Record<string, unknown>> {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 200000,
			account,
			fetch: makeFetch({ catalog, requests }),
		});
		await drain(driver.chat(params));
		const inf = inferenceRequest(requests);
		expect(new URL(inf.url).pathname).toBe("/responses");
		return JSON.parse(await inf.text()) as Record<string, unknown>;
	}

	const gpt56Catalog = [
		{
			id: "gpt-5.6",
			supported_endpoints: ["/responses"],
			capabilities: {
				supports: { reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"] },
			},
		},
	];

	it("forwards reasoning.effort when the model advertises the value", async () => {
		const body = await responsesBody(
			{ model: "gpt-5.6", effort: "high", messages: [{ role: "user", content: "hi" }] },
			gpt56Catalog,
		);
		const reasoning = body.reasoning as { effort?: string } | undefined;
		expect(reasoning?.effort).toBe("high");
		// store:false + encrypted_content ride inline so replayed reasoning works.
		expect(body.store).toBe(false);
		expect(body.include).toContain("reasoning.encrypted_content");
	});

	it("omits reasoning.effort when no effort is requested", async () => {
		const body = await responsesBody(
			{ model: "gpt-5.6", messages: [{ role: "user", content: "hi" }] },
			gpt56Catalog,
		);
		const reasoning = body.reasoning as { effort?: string } | undefined;
		expect(reasoning?.effort).toBeUndefined();
	});

	it("drops an effort the model does not advertise", async () => {
		const body = await responsesBody(
			{ model: "gpt-5.6", effort: "none", messages: [{ role: "user", content: "hi" }] },
			[
				{
					id: "gpt-5.6",
					supported_endpoints: ["/responses"],
					// list omits "none" → unlisted value dropped
					capabilities: { supports: { reasoning_effort: ["low", "medium", "high"] } },
				},
			],
		);
		const reasoning = body.reasoning as { effort?: string } | undefined;
		expect(reasoning?.effort).toBeUndefined();
	});

	it("maps effort:max to the highest advertised level when max is absent", async () => {
		const body = await responsesBody(
			{ model: "gpt-5.6", effort: "max", messages: [{ role: "user", content: "hi" }] },
			[
				{
					id: "gpt-5.6",
					supported_endpoints: ["/responses"],
					capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] } },
				},
			],
		);
		const reasoning = body.reasoning as { effort?: string } | undefined;
		expect(reasoning?.effort).toBe("xhigh");
	});

	it("maps thinking disabled to effort:none when the model advertises none", async () => {
		const body = await responsesBody(
			{
				model: "gpt-5.6",
				thinking: { type: "disabled" },
				messages: [{ role: "user", content: "hi" }],
			},
			gpt56Catalog,
		);
		const reasoning = body.reasoning as { effort?: string } | undefined;
		expect(reasoning?.effort).toBe("none");
	});

	it("sends prompt_cache_options with mode=implicit and ttl=30m on the Responses route when caching is requested (R-MC14, obj2)", async () => {
		// §3.3 Request: the Responses route sends the protocol's OWN cache-lifetime
		// field. Copilot's Responses endpoint requires `mode` alongside `ttl`
		// (omitting it 400s with "Invalid value: ''. Supported values are: 'implicit'
		// and 'explicit'."). This route sends no explicit breakpoints, so `implicit`
		// matches the wire contract.
		const body = await responsesBody(
			{ model: "gpt-5.6", cache_ttl: "1h", messages: [{ role: "user", content: "hi" }] },
			gpt56Catalog,
		);
		const cacheOpts = body.prompt_cache_options as { mode?: string; ttl?: string } | undefined;
		expect(cacheOpts).toEqual({ mode: "implicit", ttl: "30m" });
	});

	it("recovers from a 400 rejecting prompt_cache_options on Responses, retries once without it, and remembers for the route (R-MC14)", async () => {
		const requests: Request[] = [];
		let responsesCalls = 0;
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.4-nano",
			contextWindow: 128_000,
			account,
			fetch: makeResponsesFetch({
				requests,
				catalog: [
					{
						id: "gpt-5.4-nano",
						supported_endpoints: ["/responses"],
						capabilities: { supports: { tool_calls: true } },
					},
				],
				inference: () => {
					responsesCalls++;
					if (responsesCalls === 1) {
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
					return responsesSse("gpt-5.4-nano");
				},
			}),
		});

		// Turn 1: first request carries prompt_cache_options and 400s; driver retries
		// once without it and succeeds.
		await drain(
			driver.chat({
				model: "gpt-5.4-nano",
				cache_ttl: "1h",
				messages: [{ role: "user", content: "hi" }],
			}),
		);
		// Turn 2: route remembers the drop, so prompt_cache_options is omitted up front.
		await drain(
			driver.chat({
				model: "gpt-5.4-nano",
				cache_ttl: "1h",
				messages: [{ role: "user", content: "again" }],
			}),
		);

		const infReqs = requests.filter((r) => new URL(r.url).pathname.endsWith("/responses"));
		expect(infReqs).toHaveLength(3);
		const first = JSON.parse(await infReqs[0].clone().text()) as {
			prompt_cache_options?: unknown;
		};
		const retry = JSON.parse(await infReqs[1].clone().text()) as {
			prompt_cache_options?: unknown;
		};
		const secondTurn = JSON.parse(await infReqs[2].clone().text()) as {
			prompt_cache_options?: unknown;
		};
		expect(first.prompt_cache_options).toEqual({ mode: "implicit", ttl: "30m" });
		expect(retry.prompt_cache_options).toBeUndefined();
		expect(secondTurn.prompt_cache_options).toBeUndefined();
	});

	it("omits prompt_cache_options when no caching is requested (Responses route)", async () => {
		const body = await responsesBody(
			{ model: "gpt-5.6", messages: [{ role: "user", content: "hi" }] },
			gpt56Catalog,
		);
		expect(body.prompt_cache_options).toBeUndefined();
	});
});

describe("GitHubCopilotDriver reasoning effort (Chat route)", () => {
	it("forwards reasoning_effort on chat completions when the model advertises it", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gemini-2.5-pro",
			contextWindow: 128000,
			account,
			fetch: makeFetch({
				catalog: [
					{
						id: "gemini-2.5-pro",
						supported_endpoints: ["/chat/completions"],
						capabilities: { supports: { reasoning_effort: ["low", "medium", "high"] } },
					},
				],
				requests,
			}),
		});
		await drain(
			driver.chat({
				model: "gemini-2.5-pro",
				effort: "medium",
				messages: [{ role: "user", content: "hi" }],
			}),
		);
		const inf = inferenceRequest(requests);
		expect(new URL(inf.url).pathname).toBe("/chat/completions");
		const body = JSON.parse(await inf.text()) as { reasoning_effort?: string };
		expect(body.reasoning_effort).toBe("medium");
	});

	it("omits reasoning_effort on chat completions when no effort resolves", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			account,
			fetch: makeFetch({ catalog: [], requests }),
		});
		await drain(driver.chat({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] }));
		const inf = inferenceRequest(requests);
		const body = JSON.parse(await inf.text()) as { reasoning_effort?: string };
		expect(body.reasoning_effort).toBeUndefined();
	});
});

describe("messagesHaveImages document file_ref", () => {
	it("detects an image-media document file_ref as a vision request", () => {
		// A document part whose source is a file_ref resolving to image media is a
		// vision request even though its block type is "document", not "image".
		expect(
			messagesHaveImages([
				{
					role: "user",
					content: [
						{
							type: "document",
							source: { type: "file_ref", file_id: "f1", media_type: "image/png" },
						} as unknown as ContentBlock,
					],
				},
			]),
		).toBe(true);
	});

	it("does not treat a non-image document file_ref as a vision request", () => {
		// A document file_ref resolving to a PDF is not a vision request.
		expect(
			messagesHaveImages([
				{
					role: "user",
					content: [
						{
							type: "document",
							source: { type: "file_ref", file_id: "f1", media_type: "application/pdf" },
						} as unknown as ContentBlock,
					],
				},
			]),
		).toBe(false);
	});
});

describe("resolveReasoningEffort", () => {
	it("passes a canonical effort through when the model advertises no list", () => {
		// No advertised reasoning_effort list: only the canonical low/medium/high
		// are allowed through.
		expect(resolveReasoningEffort({ effort: "medium" }, undefined)).toBe("medium");
		expect(resolveReasoningEffort({ effort: "low" }, [])).toBe("low");
	});

	it("drops a non-canonical effort when the model advertises no list", () => {
		// "xhigh" is not in the canonical trio and there is no advertised list to
		// validate it against, so it is omitted from the wire.
		expect(resolveReasoningEffort({ effort: "xhigh" }, undefined)).toBeUndefined();
	});

	it("returns undefined when no effort is requested and thinking is not disabled", () => {
		expect(resolveReasoningEffort({}, ["low", "medium", "high"])).toBeUndefined();
	});

	it("does not map thinking:disabled to none when the model omits none", () => {
		// disabled only maps to "none" when the model lists "none"; absent that, and
		// with no explicit effort, nothing is forwarded.
		expect(
			resolveReasoningEffort({ thinking: { type: "disabled" } }, ["low", "medium", "high"]),
		).toBeUndefined();
	});

	it("returns undefined for effort:max when no weaker tier is advertised", () => {
		// "max" with neither "max" nor any weaker ranked level listed resolves to
		// nothing rather than inventing a tier.
		expect(resolveReasoningEffort({ effort: "max" }, ["unknown-tier"])).toBeUndefined();
	});
});

describe("GitHubCopilotDriver auto selection from array content", () => {
	it("extracts the last user text from array content for the /auto prompt", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "auto",
			contextWindow: 200000,
			account,
			now: () => 0,
			fetch: makeFetch({
				catalog: [{ id: "mai-code-2-flash", supported_endpoints: ["/responses"] }],
				auto: {
					session_token: "sess-xyz",
					selected_model: { id: "mai-code-2-flash" },
					expires_at: 3600,
				},
				requests,
			}),
		});
		// The last user turn carries array content with text blocks; lastUserText
		// must join them into the /auto prompt rather than sending an empty string.
		await drain(
			driver.chat({
				threadId: "t-arr",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "first line" },
							{ type: "text", text: "second line" },
						],
					},
				],
			}),
		);
		const auto = requests.find((r) => new URL(r.url).pathname.endsWith("/auto"));
		if (!auto) throw new Error("no /auto request issued");
		const body = JSON.parse(await auto.text()) as { prompt?: string };
		expect(body.prompt).toBe("first line\nsecond line");
	});
});

describe("GitHubCopilotDriver account resolution", () => {
	it("throws when constructed with neither an account nor a resolver", async () => {
		// The default resolver must refuse rather than silently proceed without a
		// validated endpoint.
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			fetch: makeFetch({ requests: [] }),
		});
		await expect(
			drain(driver.chat({ messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow(/requires account or resolveAccount/);
	});

	it("resets endpoint state after a failed account lookup so the next turn retries", async () => {
		let calls = 0;
		const resolveAccount = async (): Promise<CopilotAccountInfo> => {
			calls++;
			if (calls === 1) throw new Error("transient account lookup failure");
			return account;
		};
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			resolveAccount,
			fetch: makeFetch({ catalog: [], requests: [] }),
		});
		// First turn fails in the endpoint resolver; the driver must clear its cached
		// endpoint promise so a second turn re-resolves rather than replaying the
		// rejected promise forever.
		await expect(
			drain(driver.chat({ messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow(/transient account lookup failure/);
		await drain(driver.chat({ messages: [{ role: "user", content: "hi" }] }));
		expect(calls).toBe(2);
	});
});

describe("GitHubCopilotDriver error mapping", () => {
	/** A fake fetch that answers control routes but returns a 4xx on inference. */
	function erroringFetch(opts: {
		requests: Request[];
		inferenceBody: unknown;
		auto?: { session_token: string; selected_model: { id: string }; expires_at: number };
	}): typeof fetch {
		return (async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			opts.requests.push(req);
			const url = new URL(req.url);
			if (url.pathname.endsWith("/models")) {
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.pathname.endsWith("/auto")) {
				return new Response(JSON.stringify(opts.auto ?? {}), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			// Inference route (chat completions / responses): a 400 with a plan error.
			return new Response(JSON.stringify(opts.inferenceBody), {
				status: 400,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;
	}

	it("rewrites a model_not_supported 400 into an actionable plan error", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			account,
			fetch: erroringFetch({
				requests,
				inferenceBody: { error: { message: "model_not_supported", code: "model_not_supported" } },
			}),
		});
		// A 400 whose message names model_not_supported must surface as the
		// actionable "unavailable for this plan" message, not the raw API error.
		await expect(
			drain(driver.chat({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow(/unavailable for this plan/);
	});

	it("passes a non-plan 400 through unchanged", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128000,
			account,
			fetch: erroringFetch({
				requests,
				inferenceBody: { error: { message: "context length exceeded" } },
			}),
		});
		// A 400 that is not a plan/model problem is not rewritten with the plan hint.
		await expect(
			drain(driver.chat({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] })),
		).rejects.not.toThrow(/unavailable for this plan/);
	});

	it("invalidates the auto-session on a 4xx so the next turn re-resolves", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "auto",
			contextWindow: 200000,
			account,
			now: () => 0,
			fetch: erroringFetch({
				requests,
				inferenceBody: { error: { message: "no_available_model_endpoints" } },
				auto: {
					session_token: "sess-1",
					selected_model: { id: "mai-code-2-flash" },
					expires_at: 3600,
				},
			}),
		});
		// The inference 4xx is a session error on an auto turn: the cached session is
		// invalidated, so a second turn issues a fresh /auto request.
		await expect(
			drain(driver.chat({ threadId: "t-inv", messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow();
		await expect(
			drain(driver.chat({ threadId: "t-inv", messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow();
		const autoCalls = requests.filter((r) => new URL(r.url).pathname.endsWith("/auto")).length;
		expect(autoCalls).toBe(2);
	});
});

/** A /responses SSE whose assistant turn carries an encrypted-reasoning item. */
function responsesSseWithEncryptedReasoning(modelId: string): Response {
	const events = [
		`event: response.created\ndata: ${JSON.stringify({
			type: "response.created",
			response: { id: "resp_1", created_at: 0, model: modelId },
		})}`,
		`event: response.output_item.added\ndata: ${JSON.stringify({
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "reasoning", id: "rs_1", summary: [] },
		})}`,
		`event: response.output_item.done\ndata: ${JSON.stringify({
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC-copilot" },
		})}`,
		`event: response.output_item.added\ndata: ${JSON.stringify({
			type: "response.output_item.added",
			output_index: 1,
			item: { type: "message", id: "msg_1", role: "assistant", content: [] },
		})}`,
		`event: response.content_part.added\ndata: ${JSON.stringify({
			type: "response.content_part.added",
			item_id: "msg_1",
			output_index: 1,
			content_index: 0,
			part: { type: "output_text", text: "" },
		})}`,
		`event: response.output_text.delta\ndata: ${JSON.stringify({
			type: "response.output_text.delta",
			item_id: "msg_1",
			output_index: 1,
			content_index: 0,
			delta: "answer",
		})}`,
		`event: response.output_text.done\ndata: ${JSON.stringify({
			type: "response.output_text.done",
			item_id: "msg_1",
			output_index: 1,
			content_index: 0,
			text: "answer",
		})}`,
		`event: response.output_item.done\ndata: ${JSON.stringify({
			type: "response.output_item.done",
			output_index: 1,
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
				model: modelId,
				status: "completed",
				usage: {
					input_tokens: 3,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens: 1,
					output_tokens_details: { reasoning_tokens: 1 },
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

function copilotEncryptedReasoningRejection(): Response {
	return new Response(
		JSON.stringify({
			error: { message: "invalid encrypted reasoning", type: "invalid_request_error" },
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

/**
 * A fetch that answers /models with a responses-route gpt-5.6 entry and lets the
 * caller script the inference response(s). `inference(call)` returns the Response
 * for the Nth inference request (1-indexed).
 */
function makeResponsesFetch(opts: {
	requests: Request[];
	inference: (call: number) => Response;
}): typeof fetch {
	let call = 0;
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		opts.requests.push(req);
		const url = new URL(req.url);
		if (url.pathname.endsWith("/models")) {
			return new Response(
				JSON.stringify({ data: [{ id: "gpt-5.6", supported_endpoints: ["/responses"] }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.pathname.endsWith("/responses")) {
			call++;
			return opts.inference(call);
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
}

describe("GitHubCopilotDriver encrypted-reasoning provenance (cross-provider, responses route)", () => {
	// gpt-5.6 is reached here over the /responses route, which mints OpenAI
	// encrypted reasoning (include: ["reasoning.encrypted_content"]). The same
	// model id can be served by bedrock-mantle / chatgpt-oauth on other hosts;
	// their encrypted blobs don't cross-decrypt into Copilot.
	const siteId = "copilot-host";
	const mintedOrigin = `${siteId}:github-copilot`;

	it("stamps minted encrypted reasoning with this deployment's origin", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 700_000,
			account,
			siteId,
			fetch: makeResponsesFetch({
				requests,
				inference: () => responsesSseWithEncryptedReasoning("gpt-5.6"),
			}),
		});
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		const thinking = (chunks as Array<Record<string, unknown>>).find(
			(c) => c.type === "thinking" && c.reasoning_encrypted_content,
		);
		expect(thinking?.reasoning_encrypted_content).toBe("ENC-copilot");
		expect(thinking?.reasoning_origin).toBe(mintedOrigin);
	});

	it("appends originDetail so a second account on this host mints a distinct origin", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 700_000,
			account,
			siteId,
			originDetail: "copilot-work",
			fetch: makeResponsesFetch({
				requests,
				inference: () => responsesSseWithEncryptedReasoning("gpt-5.6"),
			}),
		});
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		const thinking = (chunks as Array<Record<string, unknown>>).find(
			(c) => c.type === "thinking" && c.reasoning_encrypted_content,
		);
		expect(thinking?.reasoning_origin).toBe(`${mintedOrigin}:copilot-work`);
	});

	it("drops a replayed block minted by ANOTHER Copilot account on this host", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 700_000,
			account,
			siteId,
			originDetail: "copilot-work",
			fetch: makeResponsesFetch({ requests, inference: () => responsesSse("gpt-5.6") }),
		});
		await drain(
			driver.chat({
				messages: [
					{ role: "user", content: "ask" },
					{
						role: "assistant",
						content: [
							{
								type: "thinking",
								thinking: "",
								reasoning_encrypted_content: "ENC-personal",
								reasoning_origin: `${mintedOrigin}:copilot`,
							},
							{
								type: "thinking",
								thinking: "",
								reasoning_encrypted_content: "ENC-work",
								reasoning_origin: `${mintedOrigin}:copilot-work`,
							},
							{ type: "text", text: "prior" },
						],
					},
					{ role: "user", content: "next" },
				],
			}),
		);
		const body = await inferenceRequest(requests).clone().text();
		expect(body).not.toContain("ENC-personal");
		expect(body).toContain("ENC-work");
	});

	it("drops a replayed block whose origin was minted on a DIFFERENT provider", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 700_000,
			account,
			siteId,
			fetch: makeResponsesFetch({ requests, inference: () => responsesSse("gpt-5.6") }),
		});
		await drain(
			driver.chat({
				messages: [
					{ role: "user", content: "ask" },
					{
						role: "assistant",
						content: [
							{
								type: "thinking",
								thinking: "",
								reasoning_encrypted_content: "ENC-from-codex",
								reasoning_origin: "codex-host:chatgpt-oauth",
							},
							{ type: "text", text: "prior" },
						],
					},
					{ role: "user", content: "next" },
				],
			}),
		);
		const body = await inferenceRequest(requests).clone().text();
		expect(body).not.toContain("ENC-from-codex");
	});

	it("retries once with encrypted reasoning stripped on a provider rejection", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 700_000,
			account,
			siteId,
			fetch: makeResponsesFetch({
				requests,
				inference: (call) =>
					call === 1
						? copilotEncryptedReasoningRejection()
						: responsesSseWithEncryptedReasoning("gpt-5.6"),
			}),
		});
		const chunks = await collectChunks(
			driver.chat({
				messages: [
					{ role: "user", content: "ask" },
					{
						role: "assistant",
						content: [
							{
								type: "thinking",
								thinking: "",
								reasoning_encrypted_content: "ENC-local",
								reasoning_origin: mintedOrigin,
							},
							{ type: "text", text: "prior" },
						],
					},
					{ role: "user", content: "next" },
				],
			}),
		);
		const inferenceReqs = requests.filter((r) => new URL(r.url).pathname.endsWith("/responses"));
		expect(inferenceReqs).toHaveLength(2);
		const firstBody = await inferenceReqs[0].clone().text();
		const retryBody = await inferenceReqs[1].clone().text();
		// Same-origin blob rides the first request (layer-1 keeps it), then the
		// rejection forces the layer-2 strip.
		expect(firstBody).toContain("ENC-local");
		expect(retryBody).not.toContain("ENC-local");
		expect(chunks.some((c) => (c as { type?: string }).type === "text")).toBe(true);
	});
});

describe("GitHubCopilotDriver.refreshAuth (#285, R-RT13)", () => {
	it("delegates to the token manager's forceRefresh and returns its result", async () => {
		let calls = 0;
		const stub = {
			getAccessToken: async () => "ghu_abc",
			forceRefresh: async () => {
				calls++;
				return true;
			},
		} as unknown as CopilotTokenManager;
		const driver = new GitHubCopilotDriver({
			tokenManager: stub,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
		});
		expect(await driver.refreshAuth()).toBe(true);
		expect(calls).toBe(1);
	});

	it("propagates a failed refresh (false) so the loop backs off and advises re-login", async () => {
		const stub = {
			getAccessToken: async () => "ghu_abc",
			forceRefresh: async () => false,
		} as unknown as CopilotTokenManager;
		const driver = new GitHubCopilotDriver({
			tokenManager: stub,
			model: "claude-sonnet-4.5",
			contextWindow: 200000,
			account,
		});
		expect(await driver.refreshAuth()).toBe(false);
	});
});

describe("GitHubCopilotDriver discoverModels (requirement 6)", () => {
	it("maps catalog limits to DiscoveredModel with max_context = min(ctx, prompt + output)", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "grok-4.7",
			contextWindow: 500000,
			account,
			fetch: makeFetch({
				catalog: [
					{
						id: "grok-4.7",
						supported_endpoints: ["/responses"],
						capabilities: {
							limits: {
								max_prompt_tokens: 372000,
								max_output_tokens: 128000,
								max_context_window_tokens: 500000,
							},
							supports: { tool_calls: true, vision: true },
						},
					},
				],
				requests,
			}),
		});
		const models = await driver.discoverModels();
		const grok = models.find((m) => m.providerModelId === "grok-4.7");
		expect(grok).toBeDefined();
		// prompt 372000 + output 128000 = 500000 <= ctx 500000 → 500000.
		expect(grok?.capabilities?.max_context).toBe(500000);
		expect(grok?.maxOutputTokens).toBe(128000);
		expect(grok?.capabilities?.tool_use).toBe(true);
		expect(grok?.capabilities?.vision).toBe(true);
	});

	it("caps max_context at max_context_window_tokens when prompt + output exceeds it", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "big",
			contextWindow: 200000,
			account,
			fetch: makeFetch({
				catalog: [
					{
						id: "big",
						supported_endpoints: ["/chat/completions"],
						capabilities: {
							limits: {
								max_prompt_tokens: 190000,
								max_output_tokens: 64000,
								max_context_window_tokens: 200000,
							},
						},
					},
				],
				requests,
			}),
		});
		const models = await driver.discoverModels();
		// 190000 + 64000 = 254000 > 200000 → capped at 200000.
		expect(models.find((m) => m.providerModelId === "big")?.capabilities?.max_context).toBe(200000);
	});

	it("degrades to an empty lineup when the catalog fetch fails (R-MC6, never throws)", async () => {
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "grok-4.7",
			contextWindow: 500000,
			account,
			// A fetch that 500s on /models; CopilotCatalog.load() swallows to an empty map.
			fetch: (async (input: RequestInfo | URL) => {
				const url = new URL(new Request(input).url);
				if (url.pathname.endsWith("/models")) return new Response("boom", { status: 500 });
				return new Response("not found", { status: 404 });
			}) as typeof fetch,
		});
		const models = await driver.discoverModels();
		expect(models).toEqual([]);
	});
});

describe("#340 chat-route reasoning_opaque cap", () => {
	const done: StreamChunk = {
		type: "done",
		usage: {
			input_tokens: 1,
			output_tokens: 64000,
			cache_write_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		},
		finish_reason: "length",
	};
	async function* source(): AsyncIterable<StreamChunk> {
		yield done;
	}
	async function collect(it: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
		const out: StreamChunk[] = [];
		for await (const c of it) out.push(c);
		return out;
	}

	it("accumulates deltas within the cap", () => {
		const collected = { reasoningOpaque: "", scan: null };
		appendReasoningOpaque(collected, "abc");
		appendReasoningOpaque(collected, "def");
		expect(collected.reasoningOpaque).toBe("abcdef");
	});

	it("drops the whole blob past the cap, logs the drop, and keeps a thinking marker", async () => {
		const collected = { reasoningOpaque: "", scan: null } as {
			reasoningOpaque: string;
			scan: Promise<void> | null;
			droppedChars?: number;
		};
		const delta = "f9/3/+f57/".repeat(1024);
		while ((collected.droppedChars ?? 0) === 0) appendReasoningOpaque(collected, delta);
		appendReasoningOpaque(collected, delta);
		expect(collected.reasoningOpaque).toBe("");
		expect(collected.droppedChars).toBeGreaterThan(MAX_REASONING_OPAQUE_CHARS);

		const warnings: Array<{ msg: string; ctx: unknown }> = [];
		const logger = { warn: (msg: string, ctx?: unknown) => warnings.push({ msg, ctx }) };
		const chunks = await collect(injectReasoningOpaque(source(), collected, "origin", logger));
		expect(chunks).toHaveLength(2);
		const thinking = chunks[0];
		expect(thinking.type).toBe("thinking");
		if (thinking.type === "thinking") {
			expect(thinking.reasoning_encrypted_content).toBeUndefined();
			expect(thinking.content).toContain("reasoning dropped");
		}
		expect(chunks[1]).toEqual(done);
		expect(warnings).toHaveLength(1);
		expect(warnings[0].msg).toContain("Dropped oversized chat-route reasoning_opaque");
		expect(warnings[0].ctx).toMatchObject({
			chars: collected.droppedChars,
			finishReason: "length",
		});
	});
});

describe("GitHubCopilotDriver OpenAI Responses refusal", () => {
	/** A /responses SSE that streams a model refusal: the @ai-sdk/openai Responses
	 * parser sets hasRefusal from refusal.done and maps the terminal finish to
	 * "content-filter". */
	function responsesRefusalSse(modelId: string): Response {
		const events = [
			`event: response.created\ndata: ${JSON.stringify({
				type: "response.created",
				response: { id: "resp_r", created_at: 0, model: modelId },
			})}`,
			`event: response.incomplete\ndata: ${JSON.stringify({
				type: "response.incomplete",
				response: {
					id: "resp_r",
					model: modelId,
					status: "incomplete",
					incomplete_details: { reason: "content_filter" },
					usage: {
						input_tokens: 5,
						input_tokens_details: { cached_tokens: 0 },
						output_tokens: 7,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: 12,
					},
				},
			})}`,
		].join("\n\n");
		return new Response(`${events}\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}

	it("classifies a Responses-route refusal as an openai model-declined outcome", async () => {
		const requests: Request[] = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			requests.push(req);
			const url = new URL(req.url);
			if (url.pathname.endsWith("/models")) {
				return new Response(
					JSON.stringify({ data: [{ id: "gpt-5.6", supported_endpoints: ["/responses"] }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.pathname.endsWith("/responses")) return responsesRefusalSse("gpt-5.6");
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-5.6",
			contextWindow: 200000,
			account,
			fetch: fetchImpl,
		});
		const chunks = await collectChunks(
			driver.chat({ messages: [{ role: "user", content: "hi" }] }),
		);
		expect(new URL(inferenceRequest(requests).url).pathname).toBe("/responses");
		const done = chunks.find(
			(
				c,
			): c is {
				type: "done";
				finish_reason?: string;
				declined?: { vendor?: string; category?: unknown; substitutable?: boolean };
			} => typeof c === "object" && c !== null && (c as { type?: string }).type === "done",
		);
		expect(done).toBeDefined();
		expect(done?.finish_reason).toBe("content-filter");
		expect(done?.declined).toBeDefined();
		expect(done?.declined?.vendor).toBe("openai");
		expect(done?.declined?.category).toBeNull();
		expect(done?.declined?.substitutable).toBe(true);
	});
});

describe("GitHubCopilotDriver decide()", () => {
	const PARAMS: DecisionParams = {
		threadId: "thread-1",
		state: "the customer wants a refund",
		questions: { ok: { type: "noul", instructions: "Refund requested?" } },
	};
	const ANSWER = {
		model: "microsoft-decision-1",
		answers: { ok: { type: "noul", noul: 0.75 } },
		usage: { input_tokens: 50, output_tokens: 3 },
	};

	/** Answers /models with `catalog` and /v1/systemone with ANSWER; records every request. */
	function decisionFetch(requests: Request[], catalog: unknown[] = []): typeof fetch {
		return (async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			requests.push(req);
			const path = new URL(req.url).pathname;
			if (path.endsWith("/models")) {
				return new Response(JSON.stringify({ data: catalog }), {
					headers: { "content-type": "application/json" },
				});
			}
			if (path === "/v1/systemone") {
				return new Response(JSON.stringify(ANSWER), {
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
	}

	function systemOneRequest(requests: Request[]): Request {
		const req = requests.find((r) => new URL(r.url).pathname === "/v1/systemone");
		if (!req) throw new Error("no /v1/systemone request issued");
		return req;
	}

	it("posts System One to ${apiEndpoint}/v1/systemone with the Copilot headers", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "microsoft-decision-1",
			contextWindow: 64_000,
			decision: true,
			// A trailing slash on the account endpoint must not double up in the URL.
			account: { ...account, apiEndpoint: `${account.apiEndpoint}/` },
			fetch: decisionFetch(requests),
		});
		expect(driver.capabilities()).toMatchObject({ modality: "decision", tool_use: false });
		const result = await driver.decide(PARAMS);
		expect(result.answers.ok).toEqual({ type: "noul", noul: 0.75 });
		expect(result.usage.input_tokens).toBe(50);

		const req = systemOneRequest(requests);
		expect(req.url).toBe("https://api.individual.githubcopilot.com/v1/systemone");
		expect(req.method).toBe("POST");
		expect(req.headers.get("authorization")).toBe("Bearer ghu_abc");
		expect(req.headers.get("copilot-integration-id")).toBe("copilot-developer-cli");
		expect(req.headers.get("x-github-api-version")).toBeTruthy();
		expect(req.headers.get("openai-intent")).toBeTruthy();
		expect(req.headers.get("user-agent")).toBe("bound");
		expect(req.headers.get("x-initiator")).toBe("agent");
		expect(req.headers.get("copilot-vision-request")).toBeNull();
		expect(req.headers.get("x-api-key")).toBeNull();
		expect(await req.json()).toEqual({
			model: "microsoft-decision-1",
			state: PARAMS.state,
			questions: PARAMS.questions,
		});
		// A decision-flagged driver never consults the catalog to route decide().
		expect(requests.some((r) => new URL(r.url).pathname.endsWith("/models"))).toBe(false);
	});

	it("serves decide() on an unflagged driver whose catalog entry routes to systemone", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "microsoft-decision-1",
			contextWindow: 64_000,
			account,
			fetch: decisionFetch(requests, [
				{ id: "microsoft-decision-1", supported_endpoints: ["/v1/systemone"] },
			]),
		});
		const result = await driver.decide(PARAMS);
		expect(result.answers.ok).toEqual({ type: "noul", noul: 0.75 });
		expect(systemOneRequest(requests).url).toBe(
			"https://api.individual.githubcopilot.com/v1/systemone",
		);
	});

	it("rejects decide() on a chat model without calling System One", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "gpt-4.1",
			contextWindow: 128_000,
			account,
			fetch: decisionFetch(requests, [
				{ id: "gpt-4.1", supported_endpoints: ["/chat/completions"] },
			]),
		});
		await expect(driver.decide(PARAMS)).rejects.toThrow("is a chat model");
		expect(requests.some((r) => new URL(r.url).pathname === "/v1/systemone")).toBe(false);
	});

	it("rejects decide() on the namespace instance", async () => {
		const driver = new GitHubCopilotDriver({
			tokenManager,
			contextWindow: 128_000,
			account,
			fetch: decisionFetch([]),
		});
		await expect(driver.decide(PARAMS)).rejects.toThrow("not directly invokable");
	});

	it("chat() fails fast on a decision-flagged driver", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "microsoft-decision-1",
			contextWindow: 64_000,
			decision: true,
			account,
			fetch: decisionFetch(requests),
		});
		await expect(
			drain(driver.chat({ messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow("is a decision model");
		expect(requests.some((r) => new URL(r.url).pathname === "/v1/systemone")).toBe(false);
	});

	it("chat() fails fast when the catalog routes the model to systemone", async () => {
		const requests: Request[] = [];
		const driver = new GitHubCopilotDriver({
			tokenManager,
			model: "microsoft-decision-1",
			contextWindow: 64_000,
			account,
			fetch: decisionFetch(requests, [
				{
					id: "microsoft-decision-1",
					capabilities: { type: "decisions" },
					supported_endpoints: ["/v1/systemone"],
				},
			]),
		});
		await expect(
			drain(driver.chat({ messages: [{ role: "user", content: "hi" }] })),
		).rejects.toThrow("is a decision model");
		const inference = requests.filter((r) => !new URL(r.url).pathname.endsWith("/models"));
		expect(inference).toEqual([]);
	});
});
