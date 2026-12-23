import { describe, expect, it } from "bun:test";
import { OpenAICompatibleDriver } from "../drivers/openai-compatible";
import type { ChatParams, StreamChunk } from "../types";

// A minimal OpenAI-compatible /chat/completions SSE body: one content delta,
// a stop, then the [DONE] sentinel. Enough for the AI SDK to assemble a clean
// stream so chat() runs to completion without throwing.
function sseResponse(): Response {
	const body =
		'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n' +
		'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
		"data: [DONE]\n\n";
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

async function drain(it: AsyncIterable<StreamChunk>): Promise<void> {
	for await (const _ of it) {
		// consume — we only care about the captured request
	}
}

const baseParams: ChatParams = {
	model: "test-model",
	messages: [{ role: "user", content: "hello" }],
};

it("OpenAICompatibleDriver makes one provider request per chat attempt on a 429", async () => {
	let requests = 0;
	const throttle: typeof fetch = async () => {
		requests++;
		return Response.json(
			{ error: { message: "Rate limited" } },
			{ status: 429, headers: { "retry-after": "1" } },
		);
	};
	const driver = new OpenAICompatibleDriver({
		baseUrl: "https://example.test/v1",
		apiKey: "sk-test",
		model: "test-model",
		fetch: throttle,
	});

	const error = await drain(driver.chat(baseParams)).catch((error: unknown) => error);
	expect(requests).toBe(1);
	expect(error).toMatchObject({ statusCode: 429, retryAfterMs: 1000 });
});

describe("OpenAICompatibleDriver custom headers", () => {
	it("forwards additionalHeaders onto the outgoing request", async () => {
		let seen: Request | undefined;
		const captureFetch: typeof fetch = async (input, init) => {
			seen = new Request(input as RequestInfo, init);
			return sseResponse();
		};

		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			additionalHeaders: {
				"X-Custom-Header": "custom-value",
				"X-Org-Id": "org-42",
			},
			fetch: captureFetch,
		});

		await drain(driver.chat(baseParams));

		expect(seen).toBeDefined();
		expect(seen?.headers.get("X-Custom-Header")).toBe("custom-value");
		expect(seen?.headers.get("X-Org-Id")).toBe("org-42");
		// The apiKey-derived Authorization header must still be present.
		expect(seen?.headers.get("authorization")).toBe("Bearer sk-test");
	});

	it("omits additionalHeaders cleanly when none are configured", async () => {
		let seen: Request | undefined;
		const captureFetch: typeof fetch = async (input, init) => {
			seen = new Request(input as RequestInfo, init);
			return sseResponse();
		};

		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			fetch: captureFetch,
		});

		await drain(driver.chat(baseParams));

		expect(seen).toBeDefined();
		expect(seen?.headers.get("X-Custom-Header")).toBeNull();
		expect(seen?.headers.get("authorization")).toBe("Bearer sk-test");
	});
});

describe("OpenAICompatibleDriver reasoning effort", () => {
	it("threads params.effort into reasoning_effort on the wire body", async () => {
		let seenBody: Record<string, unknown> | undefined;
		const captureFetch: typeof fetch = async (_input, init) => {
			seenBody = init?.body ? JSON.parse(init.body as string) : undefined;
			return sseResponse();
		};

		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			providerName: "zai",
			fetch: captureFetch,
		});

		await drain(driver.chat({ ...baseParams, effort: "high" }));

		expect(seenBody).toBeDefined();
		expect(seenBody?.reasoning_effort).toBe("high");
	});

	it("passes 'max' straight through — z.ai supports it natively, unlike the mantle path", async () => {
		let seenBody: Record<string, unknown> | undefined;
		const captureFetch: typeof fetch = async (_input, init) => {
			seenBody = init?.body ? JSON.parse(init.body as string) : undefined;
			return sseResponse();
		};

		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			providerName: "zai",
			fetch: captureFetch,
		});

		await drain(driver.chat({ ...baseParams, effort: "max" }));

		expect(seenBody).toBeDefined();
		expect(seenBody?.reasoning_effort).toBe("max");
	});

	it("omits reasoning_effort entirely when effort is unset", async () => {
		let seenBody: Record<string, unknown> | undefined;
		const captureFetch: typeof fetch = async (_input, init) => {
			seenBody = init?.body ? JSON.parse(init.body as string) : undefined;
			return sseResponse();
		};

		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			providerName: "zai",
			fetch: captureFetch,
		});

		await drain(driver.chat(baseParams));

		expect(seenBody).toBeDefined();
		expect("reasoning_effort" in (seenBody ?? {})).toBe(false);
	});
});

describe("OpenAICompatibleDriver z.AI tool-argument streaming", () => {
	const toolParams: ChatParams = {
		...baseParams,
		tools: [
			{
				type: "function",
				function: { name: "lookup", description: "look up", parameters: { type: "object" } },
			},
		],
	};

	async function captureBody(providerName: string, params: ChatParams) {
		let seenBody: Record<string, unknown> | undefined;
		const captureFetch: typeof fetch = async (_input, init) => {
			seenBody = init?.body ? JSON.parse(init.body as string) : undefined;
			return sseResponse();
		};
		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			providerName,
			fetch: captureFetch,
		});
		await drain(driver.chat(params));
		return seenBody ?? {};
	}

	it("sets tool_stream: true on z.AI requests that carry tools", async () => {
		const body = await captureBody("zai", { ...toolParams, effort: "high" });
		expect(body.tool_stream).toBe(true);
		expect(body.reasoning_effort).toBe("high");
	});

	it("omits tool_stream when the z.AI request has no tools", async () => {
		const body = await captureBody("zai", baseParams);
		expect("tool_stream" in body).toBe(false);
	});

	it("never sends tool_stream to other OpenAI-compatible providers", async () => {
		const body = await captureBody("cerebras", toolParams);
		expect("tool_stream" in body).toBe(false);
	});
});

describe("OpenAICompatibleDriver tool-result media", () => {
	it("sends a tool-result image as a text placeholder, never as base64 in the tool message", async () => {
		const imageData = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0MjQyNDI=";
		let body: { messages: Array<{ role: string; content: unknown }> } | undefined;
		const captureFetch: typeof fetch = async (_input, init) => {
			body = JSON.parse(String(init?.body));
			return sseResponse();
		};
		const driver = new OpenAICompatibleDriver({
			baseUrl: "https://example.test/v1",
			apiKey: "sk-test",
			model: "test-model",
			contextWindow: 8192,
			fetch: captureFetch,
		});

		await drain(
			driver.chat({
				model: "test-model",
				messages: [
					{ role: "user", content: "look" },
					{
						role: "tool_call",
						content: [{ type: "tool_use", id: "c1", name: "read", input: { path: "a.png" } }],
					},
					{
						role: "tool_result",
						tool_use_id: "c1",
						content: [
							{ type: "text", text: "before" },
							{
								type: "image",
								source: { type: "file_ref", file_id: "f-7", media_type: "image/png" },
								description: "screenshot",
							},
							{ type: "text", text: "after" },
						],
					},
				],
				resolveFileRef: () => imageData,
			}),
		);

		const tool = body?.messages.find((m) => m.role === "tool");
		expect(typeof tool?.content).toBe("string");
		const content = tool?.content as string;
		expect(content).toContain("before");
		expect(content).toContain("after");
		expect(content).toContain("file_id=f-7 media_type=image/png");
		expect(content).toContain("provider takes text-only tool results");
		expect(JSON.stringify(body)).not.toContain(imageData);
	});
});
