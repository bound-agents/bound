import { describe, expect, it } from "bun:test";
import { CopilotCatalog, isCopilotDecisionEntry, resolveRoute } from "./github-copilot/catalog";
import { OpenCodeGoDriver } from "./opencode-go";

const ANSWER_BODY = {
	model: "jev-1.14",
	answers: { ok: { type: "noul", noul: 0.75 } },
	usage: { input_tokens: 50, output_tokens: 3 },
};

interface Seen {
	url: string;
	headers: Headers;
	body: Record<string, unknown> | undefined;
}

function recordingFetch(respond: (url: string) => Response, seen: Seen[]): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const raw = init?.body;
		seen.push({
			url,
			headers: new Headers(init?.headers),
			body: typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : undefined,
		});
		return respond(url);
	}) as typeof fetch;
}

const json = (value: unknown) =>
	new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

const PARAMS = {
	threadId: "thread-1",
	state: "the customer wants a refund",
	questions: { ok: { type: "noul" as const, instructions: "Refund requested?" } },
};

describe("OpenCodeGoDriver.decide", () => {
	it("posts System One to the published base URL with bearer, bound UA, and session headers", async () => {
		const seen: Seen[] = [];
		const driver = new OpenCodeGoDriver({
			apiKey: "sk-test",
			model: "jev-1.14",
			contextWindow: 128_000,
			protocol: "systemone",
			apiBaseUrl: "https://opencode.ai/inference/go/systemone/v1",
			fetch: recordingFetch(() => json(ANSWER_BODY), seen),
		});
		expect(driver.capabilities()).toMatchObject({ modality: "decision", tool_use: false });
		const result = await driver.decide(PARAMS);
		expect(result.answers.ok).toEqual({ type: "noul", noul: 0.75 });
		expect(result.usage.input_tokens).toBe(50);
		expect(seen[0]?.url).toBe("https://opencode.ai/inference/go/systemone/v1/systemone");
		expect(seen[0]?.headers.get("authorization")).toBe("Bearer sk-test");
		expect(seen[0]?.headers.get("user-agent")).toBe("bound");
		expect(seen[0]?.headers.get("x-opencode-session")).toBe("thread-1");
		expect(seen[0]?.body).toEqual({
			model: "jev-1.14",
			state: PARAMS.state,
			questions: PARAMS.questions,
		});
	});

	it("rejects chat() on a decision backend and decide() on a chat backend", async () => {
		const decision = new OpenCodeGoDriver({
			apiKey: "k",
			model: "jev-1.14",
			protocol: "systemone",
			fetch: recordingFetch(() => json(ANSWER_BODY), []),
		});
		const iterate = async () => {
			for await (const _ of decision.chat({
				threadId: "t",
				messages: [{ role: "user", content: "hi" }],
			})) {
				// drain
			}
		};
		await expect(iterate()).rejects.toThrow("is a decision model");

		const chat = new OpenCodeGoDriver({
			apiKey: "k",
			model: "glm-5",
			fetch: recordingFetch(() => json(ANSWER_BODY), []),
		});
		await expect(chat.decide(PARAMS)).rejects.toThrow("is a chat model");
	});
});

describe("Copilot decision routing", () => {
	it("routes a decisions-type entry and a /v1/systemone-only entry to systemone", async () => {
		const catalog = new CopilotCatalog({
			apiEndpoint: "https://api.example",
			fetch: (async () =>
				json({
					data: [
						{
							id: "microsoft-decision-1",
							capabilities: { type: "decisions" },
							supported_endpoints: ["/v1/systemone"],
						},
						{ id: "gpt-4.1", supported_endpoints: ["/chat/completions"] },
					],
				})) as unknown as typeof fetch,
		});
		const decision = await catalog.getEntry("microsoft-decision-1");
		const chat = await catalog.getEntry("gpt-4.1");
		expect(isCopilotDecisionEntry(decision)).toBe(true);
		expect(resolveRoute("microsoft-decision-1", decision)).toBe("systemone");
		expect(isCopilotDecisionEntry(chat)).toBe(false);
		expect(resolveRoute("gpt-4.1", chat)).toBe("chat");
		expect(isCopilotDecisionEntry({ id: "x", supportedEndpoints: ["/v1/systemone"] })).toBe(true);
	});
});
