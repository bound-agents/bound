import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AnthropicDriver } from "../drivers/anthropic";
import { BedrockDriver } from "../drivers/bedrock";
import { BedrockMantleDriver } from "../drivers/bedrock-mantle";
import type { CopilotAccountInfo } from "../drivers/github-copilot/auth-core";
import { GitHubCopilotDriver } from "../drivers/github-copilot/driver";
import type { CopilotTokenManager } from "../drivers/github-copilot/token-store";
import {
	bedrockCountTokensModelId,
	bedrockSupportsCountTokens,
	captureProviderRequest,
	forwardableHeaders,
	readTokenCount,
	toAnthropicCountTokensBody,
	toBedrockCountTokensBody,
} from "../drivers/token-count";
import { createUmansAccount, UmansDriver } from "../drivers/umans";
import type { ChatParams } from "../types";

interface Call {
	url: string;
	method: string;
	headers: Headers;
	body: Record<string, unknown>;
}

function recordingFetch(respond: (call: Call) => Response | Promise<Response>): {
	fetch: typeof fetch;
	calls: Call[];
} {
	const calls: Call[] = [];
	const fn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const req = new Request(input as RequestInfo | URL, init);
		const text = await req.text();
		const call: Call = {
			url: req.url,
			method: req.method,
			headers: req.headers,
			body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
		};
		calls.push(call);
		return respond(call);
	}) as unknown as typeof fetch;
	return { fetch: fn, calls };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const baseParams: ChatParams = {
	system: "You are terse.",
	messages: [{ role: "user", content: "hello there" }],
	tools: [
		{
			type: "function",
			function: {
				name: "lookup",
				description: "Look something up",
				parameters: { type: "object", properties: { q: { type: "string" } } },
			},
		},
	],
	max_tokens: 4096,
};

describe("token-count helpers", () => {
	it("toAnthropicCountTokensBody keeps only count_tokens fields", () => {
		const body = toAnthropicCountTokensBody({
			model: "claude-x",
			messages: [{ role: "user", content: "hi" }],
			system: [{ type: "text", text: "s" }],
			tools: [{ name: "t" }],
			thinking: { type: "enabled", budget_tokens: 1024 },
			max_tokens: 10,
			stream: true,
			temperature: 0.5,
		});
		expect(body).toEqual({
			model: "claude-x",
			messages: [{ role: "user", content: "hi" }],
			system: [{ type: "text", text: "s" }],
			tools: [{ name: "t" }],
			thinking: { type: "enabled", budget_tokens: 1024 },
		});
	});

	it("toAnthropicCountTokensBody rejects a body without messages/model", () => {
		expect(toAnthropicCountTokensBody({ model: "m" })).toBeNull();
		expect(toAnthropicCountTokensBody({ messages: [] })).toBeNull();
	});

	it("toBedrockCountTokensBody wraps converse fields and drops inferenceConfig", () => {
		expect(
			toBedrockCountTokensBody({
				messages: [{ role: "user", content: [{ text: "hi" }] }],
				system: [{ text: "s" }],
				toolConfig: { tools: [] },
				additionalModelRequestFields: { thinking: { type: "enabled" } },
				inferenceConfig: { maxTokens: 10 },
			}),
		).toEqual({
			input: {
				converse: {
					messages: [{ role: "user", content: [{ text: "hi" }] }],
					system: [{ text: "s" }],
					toolConfig: { tools: [] },
					additionalModelRequestFields: { thinking: { type: "enabled" } },
				},
			},
		});
		expect(toBedrockCountTokensBody({})).toBeNull();
	});

	it("bedrockCountTokensModelId strips inference-profile prefixes only", () => {
		expect(bedrockCountTokensModelId("us.anthropic.claude-opus-4-7")).toBe(
			"anthropic.claude-opus-4-7",
		);
		expect(bedrockCountTokensModelId("global.anthropic.claude-x")).toBe("anthropic.claude-x");
		expect(bedrockCountTokensModelId("anthropic.claude-x")).toBe("anthropic.claude-x");
		const arn = "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-x";
		expect(bedrockCountTokensModelId(arn)).toBe(arn);
	});

	it("bedrockSupportsCountTokens gates on Claude models", () => {
		expect(bedrockSupportsCountTokens("us.anthropic.claude-opus-4-7")).toBe(true);
		expect(bedrockSupportsCountTokens("amazon.nova-pro-v1:0")).toBe(false);
		expect(bedrockSupportsCountTokens("moonshotai.kimi-k2.5")).toBe(false);
	});

	it("forwardableHeaders keeps auth/version headers, drops SigV4 and length", () => {
		const out = forwardableHeaders(
			new Headers({
				"x-api-key": "k",
				"anthropic-version": "2023-06-01",
				"content-length": "99",
				"x-amz-date": "20261203T000000Z",
				authorization: "AWS4-HMAC-SHA256 Credential=AKID/20261203/us-east-1/bedrock/aws4_request",
			}),
		);
		expect(out.get("x-api-key")).toBe("k");
		expect(out.get("anthropic-version")).toBe("2023-06-01");
		expect(out.get("content-length")).toBeNull();
		expect(out.get("x-amz-date")).toBeNull();
		expect(out.get("authorization")).toBeNull();
		expect(out.get("content-type")).toBe("application/json");
		const bearer = forwardableHeaders(new Headers({ authorization: "Bearer tok" }));
		expect(bearer.get("authorization")).toBe("Bearer tok");
	});

	it("readTokenCount reads a non-negative number and rejects everything else", async () => {
		expect(await readTokenCount(json({ input_tokens: 42 }), "input_tokens")).toBe(42);
		expect(await readTokenCount(json({ input_tokens: 42 }, 500), "input_tokens")).toBeNull();
		expect(await readTokenCount(json({ input_tokens: "42" }), "input_tokens")).toBeNull();
		expect(await readTokenCount(json({ input_tokens: -1 }), "input_tokens")).toBeNull();
		expect(await readTokenCount(new Response("not json"), "input_tokens")).toBeNull();
	});

	it("captureProviderRequest records the first matching request and never sends it", async () => {
		const captured = await captureProviderRequest(
			async (f) => {
				await f("https://example.test/other", { method: "POST", body: "{}" }).catch(() => {});
				await f("https://example.test/messages", {
					method: "POST",
					headers: { "x-api-key": "k" },
					body: JSON.stringify({ model: "m", messages: [] }),
				});
			},
			(url) => url.endsWith("/messages"),
		);
		expect(captured?.url).toBe("https://example.test/messages");
		expect(captured?.headers.get("x-api-key")).toBe("k");
		expect(captured?.body).toEqual({ model: "m", messages: [] });
	});

	it("captureProviderRequest returns null when nothing matches", async () => {
		const captured = await captureProviderRequest(
			async () => {},
			() => true,
		);
		expect(captured).toBeNull();
	});
});

describe("AnthropicDriver.countTokens", () => {
	function driver(fetchImpl: typeof fetch) {
		return new AnthropicDriver({
			apiKey: "sk-test",
			model: "claude-sonnet-4-6",
			contextWindow: 200_000,
			baseUrl: "https://anthropic.test/v1",
			fetch: fetchImpl,
		});
	}

	it("posts the SDK-built Messages body to /messages/count_tokens and returns input_tokens", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1234 }));
		const n = await driver(fetch).countTokens(baseParams);
		expect(n).toBe(1234);
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.method).toBe("POST");
		expect(call.url).toBe("https://anthropic.test/v1/messages/count_tokens");
		expect(call.headers.get("x-api-key")).toBe("sk-test");
		expect(call.headers.get("anthropic-version")).toBeTruthy();
		expect(call.body.model).toBe("claude-sonnet-4-6");
		expect(Array.isArray(call.body.messages)).toBe(true);
		expect(JSON.stringify(call.body.system)).toContain("You are terse.");
		expect(JSON.stringify(call.body.tools)).toContain("lookup");
		// Generation-only fields never reach the count endpoint.
		expect(call.body.max_tokens).toBeUndefined();
		expect(call.body.stream).toBeUndefined();
	});

	it("forwards extended-thinking config", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 10 }));
		await driver(fetch).countTokens({
			...baseParams,
			max_tokens: 8000,
			thinking: { type: "enabled", budget_tokens: 2048 },
		});
		expect(calls[0]?.body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
	});

	it("returns null on a 4xx/5xx", async () => {
		for (const status of [400, 404, 429, 500, 529]) {
			const { fetch } = recordingFetch(() => json({ error: { type: "x" } }, status));
			expect(await driver(fetch).countTokens(baseParams)).toBeNull();
		}
	});

	it("returns null on a transport failure", async () => {
		const failing = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		expect(await driver(failing).countTokens(baseParams)).toBeNull();
	});

	it("returns null when the signal is already aborted", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1 }));
		const ac = new AbortController();
		ac.abort();
		expect(await driver(fetch).countTokens(baseParams, { signal: ac.signal })).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it("returns null on the namespace placeholder without a network call", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1 }));
		const ns = new AnthropicDriver({ apiKey: "k", fetch });
		expect(await ns.countTokens(baseParams)).toBeNull();
		expect(calls).toHaveLength(0);
	});
});

describe("BedrockDriver.countTokens", () => {
	const savedToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
	beforeEach(() => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bearer";
	});
	afterEach(() => {
		if (savedToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
		else process.env.AWS_BEARER_TOKEN_BEDROCK = savedToken;
	});

	function driver(model: string, fetchImpl: typeof fetch) {
		return new BedrockDriver({
			region: "us-east-1",
			model,
			contextWindow: 200_000,
			fetch: fetchImpl,
		});
	}

	it("posts {input:{converse}} to /model/{baseModelId}/count-tokens and returns inputTokens", async () => {
		const { fetch, calls } = recordingFetch(() => json({ inputTokens: 777 }));
		const n = await driver("us.anthropic.claude-sonnet-4-6", fetch).countTokens(baseParams);
		expect(n).toBe(777);
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.method).toBe("POST");
		expect(call.url).toBe(
			"https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-sonnet-4-6/count-tokens",
		);
		expect(call.headers.get("authorization")).toBe("Bearer test-bearer");
		const converse = (call.body.input as { converse: Record<string, unknown> }).converse;
		expect(Array.isArray(converse.messages)).toBe(true);
		expect(JSON.stringify(converse.system)).toContain("You are terse.");
		expect(JSON.stringify(converse.toolConfig)).toContain("lookup");
		expect(converse.inferenceConfig).toBeUndefined();
	});

	it("forwards Anthropic thinking via additionalModelRequestFields", async () => {
		const { fetch, calls } = recordingFetch(() => json({ inputTokens: 1 }));
		await driver("anthropic.claude-opus-4-6", fetch).countTokens({
			...baseParams,
			max_tokens: 8000,
			thinking: { type: "enabled", budget_tokens: 2048 },
		});
		const converse = (calls[0]?.body.input as { converse: Record<string, unknown> }).converse;
		expect(JSON.stringify(converse.additionalModelRequestFields)).toContain("2048");
	});

	it("returns null for a model without CountTokens support, without a network call", async () => {
		const { fetch, calls } = recordingFetch(() => json({ inputTokens: 1 }));
		expect(await driver("amazon.nova-pro-v1:0", fetch).countTokens(baseParams)).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it("returns null on a 4xx/5xx or transport failure", async () => {
		for (const status of [400, 403, 500]) {
			const { fetch } = recordingFetch(() => json({ message: "nope" }, status));
			expect(await driver("anthropic.claude-x", fetch).countTokens(baseParams)).toBeNull();
		}
		const failing = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		expect(await driver("anthropic.claude-x", failing).countTokens(baseParams)).toBeNull();
	});

	it("SigV4-signs the count request when no bearer token is configured", async () => {
		delete process.env.AWS_BEARER_TOKEN_BEDROCK;
		const seen: Request[] = [];
		const realFetch = globalThis.fetch;
		const savedKey = process.env.AWS_ACCESS_KEY_ID;
		const savedSecret = process.env.AWS_SECRET_ACCESS_KEY;
		process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
		process.env.AWS_SECRET_ACCESS_KEY = "secret";
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			seen.push(new Request(input as RequestInfo | URL, init));
			return json({ inputTokens: 5 });
		}) as unknown as typeof fetch;
		try {
			// No fetch override: the production SigV4 path signs via aws4fetch and
			// delegates to the global fetch.
			const d = new BedrockDriver({
				region: "us-west-2",
				model: "anthropic.claude-x",
				contextWindow: 1,
			});
			expect(await d.countTokens(baseParams)).toBe(5);
			const req = seen.find((r) => r.url.endsWith("/count-tokens"));
			expect(req?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
			expect(req?.headers.get("authorization")).toContain("/us-west-2/bedrock/");
		} finally {
			globalThis.fetch = realFetch;
			if (savedKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
			else process.env.AWS_ACCESS_KEY_ID = savedKey;
			if (savedSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
			else process.env.AWS_SECRET_ACCESS_KEY = savedSecret;
		}
	});
});

describe("BedrockDriver.countTokens Mantle fallback", () => {
	const savedToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
	beforeEach(() => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bearer";
	});
	afterEach(() => {
		if (savedToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
		else process.env.AWS_BEARER_TOKEN_BEDROCK = savedToken;
	});

	function driver(fetchImpl: typeof fetch) {
		return new BedrockDriver({
			region: "us-east-1",
			model: "us.anthropic.claude-opus-4-8",
			contextWindow: 200_000,
			fetch: fetchImpl,
		});
	}

	for (const status of [400, 404]) {
		it(`falls back to Mantle /anthropic/v1/messages/count_tokens on a runtime ${status}`, async () => {
			const { fetch, calls } = recordingFetch((call) =>
				call.url.endsWith("/count-tokens")
					? json({ message: "model not supported" }, status)
					: json({ input_tokens: 321 }),
			);
			expect(await driver(fetch).countTokens(baseParams)).toBe(321);
			expect(calls).toHaveLength(2);
			const mantle = calls[1];
			expect(mantle.url).toBe(
				"https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages/count_tokens",
			);
			expect(mantle.headers.get("x-api-key")).toBe("test-bearer");
			expect(mantle.headers.get("anthropic-version")).toBe("2023-06-01");
			expect(mantle.body.model).toBe("anthropic.claude-opus-4-8");
			expect(Array.isArray(mantle.body.messages)).toBe(true);
			expect(JSON.stringify(mantle.body.system)).toContain("You are terse.");
			expect(JSON.stringify(mantle.body.tools)).toContain("lookup");
			expect(mantle.body.max_tokens).toBeUndefined();
		});
	}

	it("does not fall back on other runtime errors", async () => {
		const { fetch, calls } = recordingFetch(() => json({ message: "throttled" }, 429));
		expect(await driver(fetch).countTokens(baseParams)).toBeNull();
		expect(calls).toHaveLength(1);
	});

	it("returns null when the Mantle fallback also fails", async () => {
		for (const status of [400, 404, 405, 500]) {
			const { fetch, calls } = recordingFetch(() => json({ message: "nope" }, status));
			expect(await driver(fetch).countTokens(baseParams)).toBeNull();
			if (status === 400 || status === 404) expect(calls).toHaveLength(2);
		}
	});
});

describe("BedrockMantleDriver.countTokens", () => {
	const credentials = async () => ({ accessKeyId: "AKIDTEST", secretAccessKey: "secret" });
	function driver(
		model: string,
		fetchImpl: typeof fetch,
		providerMode: "anthropic" | "openai_responses" = "anthropic",
	) {
		return new BedrockMantleDriver({
			region: "us-west-2",
			model,
			contextWindow: 200_000,
			providerMode,
			fetch: fetchImpl,
			credentials,
		});
	}

	it("posts a SigV4-signed Messages count body and returns input_tokens", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 99 }));
		expect(await driver("anthropic.claude-sonnet-5", fetch).countTokens(baseParams)).toBe(99);
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.url).toBe(
			"https://bedrock-mantle.us-west-2.api.aws/anthropic/v1/messages/count_tokens",
		);
		expect(call.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
		expect(call.headers.get("anthropic-version")).toBe("2023-06-01");
		expect(call.headers.get("x-api-key")).toBeNull();
		expect(call.body.model).toBe("anthropic.claude-sonnet-5");
		expect(JSON.stringify(call.body.system)).toContain("You are terse.");
		expect(JSON.stringify(call.body.tools)).toContain("lookup");
		expect(call.body.max_tokens).toBeUndefined();
	});

	it("counts Claude on the Mantle Anthropic base even from an openai_responses driver", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 7 }));
		expect(
			await driver("anthropic.claude-haiku-4-5", fetch, "openai_responses").countTokens(baseParams),
		).toBe(7);
		expect(calls[0]?.url).toBe(
			"https://bedrock-mantle.us-west-2.api.aws/anthropic/v1/messages/count_tokens",
		);
	});

	it("returns null for non-Claude models without a network call", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1 }));
		expect(
			await driver("openai.gpt-5.5", fetch, "openai_responses").countTokens(baseParams),
		).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it("returns null on 400/404/405 and transport failure", async () => {
		for (const status of [400, 404, 405]) {
			const { fetch } = recordingFetch(() => json({ message: "nope" }, status));
			expect(await driver("anthropic.claude-opus-5", fetch).countTokens(baseParams)).toBeNull();
		}
		const failing = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		expect(await driver("anthropic.claude-opus-5", failing).countTokens(baseParams)).toBeNull();
	});

	it("returns null when the signal is already aborted", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1 }));
		const ac = new AbortController();
		ac.abort();
		expect(
			await driver("anthropic.claude-opus-5", fetch).countTokens(baseParams, { signal: ac.signal }),
		).toBeNull();
		expect(calls).toHaveLength(0);
	});
});

describe("UmansDriver.countTokens", () => {
	function driver(fetchImpl: typeof fetch, modelId: string | null = "claude-opus-4-7") {
		const account = createUmansAccount({
			apiKey: "umans-key",
			baseUrl: "https://umans.test",
			fetch: fetchImpl,
		});
		return new UmansDriver({ account, ...(modelId !== null && { modelId }) });
	}

	it("posts the Messages count body to {base}/v1/messages/count_tokens", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 55 }));
		expect(await driver(fetch).countTokens(baseParams)).toBe(55);
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.url).toBe("https://umans.test/v1/messages/count_tokens");
		expect(call.headers.get("x-api-key")).toBe("umans-key");
		expect(call.headers.get("anthropic-version")).toBe("2023-06-01");
		expect(call.body.model).toBe("claude-opus-4-7");
		expect(JSON.stringify(call.body.system)).toContain("You are terse.");
		expect(call.body.reasoning_effort).toBeUndefined();
	});

	it("returns null on 4xx and transport failure", async () => {
		for (const status of [400, 404, 405, 429]) {
			const { fetch } = recordingFetch(() => json({ error: "x" }, status));
			expect(await driver(fetch).countTokens(baseParams)).toBeNull();
		}
		const failing = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		expect(await driver(failing).countTokens(baseParams)).toBeNull();
	});

	it("returns null for the namespace placeholder and an aborted signal without a network call", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1 }));
		expect(await driver(fetch, null).countTokens(baseParams)).toBeNull();
		const ac = new AbortController();
		ac.abort();
		expect(await driver(fetch).countTokens(baseParams, { signal: ac.signal })).toBeNull();
		expect(calls).toHaveLength(0);
	});
});

describe("GitHubCopilotDriver.countTokens", () => {
	const account: CopilotAccountInfo = {
		chatEnabled: true,
		copilotPlan: "individual",
		apiEndpoint: "https://api.copilot.test",
	};
	const tokenManager = {
		getAccessToken: async () => "ghu_abc",
	} as unknown as CopilotTokenManager;

	function driver(fetchImpl: typeof fetch, model: string | null = "claude-sonnet-5") {
		return new GitHubCopilotDriver({
			tokenManager,
			...(model !== null && { model }),
			contextWindow: 200_000,
			account,
			fetch: fetchImpl,
		});
	}

	for (const model of ["claude-sonnet-5", "gpt-6.2-sol", "gemini-4-neon"]) {
		it(`posts an Anthropic count body to {api}/v1/messages/count_tokens for ${model}`, async () => {
			const { fetch, calls } = recordingFetch(() => json({ input_tokens: 4242 }));
			expect(await driver(fetch, model).countTokens(baseParams)).toBe(4242);
			expect(calls).toHaveLength(1);
			const call = calls[0];
			expect(call.url).toBe("https://api.copilot.test/v1/messages/count_tokens");
			expect(call.headers.get("authorization")).toBe("Bearer ghu_abc");
			expect(call.headers.get("copilot-integration-id")).toBe("copilot-developer-cli");
			expect(call.headers.get("anthropic-version")).toBe("2023-06-01");
			expect(call.headers.get("x-api-key")).toBeNull();
			expect(call.headers.get("x-initiator")).toBe("user");
			expect(call.body.model).toBe(model);
			expect(JSON.stringify(call.body.system)).toContain("You are terse.");
			expect(JSON.stringify(call.body.tools)).toContain("lookup");
			expect(call.body.max_tokens).toBeUndefined();
		});
	}

	it("returns null on 400/404/405 and transport failure", async () => {
		for (const status of [400, 404, 405]) {
			const { fetch } = recordingFetch(() => json({ error: "x" }, status));
			expect(await driver(fetch).countTokens(baseParams)).toBeNull();
		}
		const failing = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		expect(await driver(failing).countTokens(baseParams)).toBeNull();
	});

	it("returns null for auto, the namespace, and an aborted signal without a network call", async () => {
		const { fetch, calls } = recordingFetch(() => json({ input_tokens: 1 }));
		expect(await driver(fetch, "auto").countTokens(baseParams)).toBeNull();
		expect(await driver(fetch, null).countTokens(baseParams)).toBeNull();
		const ac = new AbortController();
		ac.abort();
		expect(await driver(fetch).countTokens(baseParams, { signal: ac.signal })).toBeNull();
		expect(calls).toHaveLength(0);
	});
});
