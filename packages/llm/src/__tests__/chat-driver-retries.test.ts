import { describe, expect, it } from "bun:test";
import { AnthropicDriver } from "../drivers/anthropic";
import { BedrockDriver } from "../drivers/bedrock";
import { BedrockMantleDriver } from "../drivers/bedrock-mantle";
import { ChatGptOAuthDriver } from "../drivers/chatgpt-oauth/driver";
import type { TokenManager } from "../drivers/chatgpt-oauth/token-store";
import { GitHubCopilotDriver } from "../drivers/github-copilot/driver";
import type { CopilotTokenManager } from "../drivers/github-copilot/token-store";
import { createUmansAccount, UmansDriver } from "../drivers/umans";
import { type LLMBackend, LLMError } from "../types";

const messages = [{ role: "user", content: "hello" }] as const;
const contextWindow = 128_000;
const region = "us-east-1";

const cases: Array<[string, (fetch: typeof globalThis.fetch) => LLMBackend]> = [
	[
		"Anthropic Messages",
		(fetch) =>
			new AnthropicDriver({ apiKey: "test", model: "claude-sonnet-4-6", contextWindow, fetch }),
	],
	[
		"Bedrock Converse",
		(fetch) =>
			new BedrockDriver({ region, model: "anthropic.claude-sonnet-4-6", contextWindow, fetch }),
	],
	...(["anthropic", "openai_responses"] as const).map((providerMode): (typeof cases)[number] => [
		`Bedrock Mantle ${providerMode}`,
		(fetch) =>
			new BedrockMantleDriver({
				region,
				model: providerMode === "anthropic" ? "anthropic.claude-sonnet-4-6" : "openai.gpt-5.4",
				providerMode,
				contextWindow,
				fetch,
				credentials: async () => ({ accessKeyId: "test", secretAccessKey: "test" }),
			}),
	]),
	[
		"ChatGPT OAuth",
		(fetch) =>
			new ChatGptOAuthDriver({
				tokenManager: {
					getAccessToken: async () => ({ accessToken: "test", accountId: "test" }),
				} as unknown as TokenManager,
				model: "gpt-6-astra",
				contextWindow,
				fetch,
			}),
	],
	...["claude-sonnet-4.5", "gpt-5.6", "gpt-4.1"].map((model): (typeof cases)[number] => [
		`GitHub Copilot ${model}`,
		(fetch) =>
			new GitHubCopilotDriver({
				tokenManager: { getAccessToken: async () => "test" } as unknown as CopilotTokenManager,
				account: {
					chatEnabled: true,
					copilotPlan: "individual",
					apiEndpoint: "https://api.individual.githubcopilot.com",
				},
				model,
				contextWindow,
				fetch,
			}),
	]),
	[
		"Umans Messages",
		(fetch) => {
			const account = createUmansAccount({ apiKey: "test", fetch });
			account.usageCache = { value: {}, fetchedAt: Date.now() };
			return new UmansDriver({ account, modelId: "umans-coder" });
		},
	],
];

async function drainChat(driver: LLMBackend): Promise<void> {
	for await (const _ of driver.chat({ messages: [...messages] })) {
		// Consume until the HTTP failure surfaces.
	}
}

describe.each(cases)("%s chat retry ownership", (_name, createDriver) => {
	it.each([429, 503])("sends one inference request on HTTP %i", async (status) => {
		const paths: string[] = [];
		const fetch: typeof globalThis.fetch = async (input) => {
			const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
			if (path.endsWith("/models")) return Response.json({ data: [] });
			paths.push(path);
			return Response.json(
				{ message: "Try again", error: { type: "rate_limit_error", message: "Try again" } },
				{ status, headers: { "retry-after": "1" } },
			);
		};
		const savedToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
		if (_name === "Bedrock Converse") process.env.AWS_BEARER_TOKEN_BEDROCK = "test";
		try {
			const err = await drainChat(createDriver(fetch)).catch((error: unknown) => error);
			expect(paths).toHaveLength(1);
			expect(err).toBeInstanceOf(LLMError);
			expect(err).toMatchObject({ statusCode: status, retryAfterMs: 1000 });
			expect((err as Error).message).not.toContain("Failed after");
		} finally {
			if (_name === "Bedrock Converse") {
				if (savedToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
				else process.env.AWS_BEARER_TOKEN_BEDROCK = savedToken;
			}
		}
	});
});
