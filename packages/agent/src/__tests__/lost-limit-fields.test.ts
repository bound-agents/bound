import { describe, expect, it } from "bun:test";
import {
	AnthropicDriver,
	BedrockMantleDriver,
	ChatGptOAuthDriver,
	GitHubCopilotDriver,
	type LLMBackend,
	LLMError,
	OpenAICompatibleDriver,
	OpenCodeGoDriver,
	UmansDriver,
} from "@bound/llm";
import { classifyRouteError, isPayloadTooLargeError, isRouteFailure } from "@bound/loop";
import { errorPayloadSchema } from "@bound/shared";
import { createUmansAccount } from "../../../llm/src/drivers/umans";
import { RouteHealth } from "../../../llm/src/route-health";
import { decideRateLimitPark } from "../rate-limit-park";
import { llmErrorRelayMetadata } from "../relay-processor";
import { remoteInferenceError } from "../relay-stream$";

// #990: limit codes and resets the SDKs drop. Every error comes from a real
// driver reading a response, and is checked locally and relayed.

const HOUR = 3_600_000;
const LIMIT = "Usage limit reached, resets in 2h";
const RESET = { resets_in_seconds: 7200 };

type Send = (response: () => Response) => Promise<LLMError>;

const sse = (frame: unknown) => () =>
	new Response(`data: ${JSON.stringify(frame)}\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});

async function failure(
	driver: LLMBackend,
	onText?: (text: string) => void,
	signal?: AbortSignal,
): Promise<LLMError> {
	try {
		for await (const chunk of driver.chat({
			threadId: "thread",
			messages: [{ role: "user", content: "hello" }],
			signal,
		})) {
			if (chunk.type === "text") onText?.(chunk.content);
		}
	} catch (error) {
		if (error instanceof LLMError) return error;
		throw error;
	}
	throw new Error("the stream ended without an error");
}

const fetchOf = (response: () => Response) => (async () => response()) as unknown as typeof fetch;

const compatible: Send = (response) =>
	failure(
		new OpenAICompatibleDriver({
			baseUrl: "https://provider.test/v1",
			apiKey: "test",
			model: "test",
			contextWindow: 128_000,
			fetch: fetchOf(response),
		}),
	);

const codex: Send = (response) =>
	failure(
		new ChatGptOAuthDriver({
			tokenManager: {
				getAccessToken: async () => ({ accessToken: "test", accountId: "test" }),
			} as never,
			model: "gpt-6-astra",
			contextWindow: 128_000,
			fetch: fetchOf(response),
		}),
	);

const goDriver = (protocol: "chat" | "responses" | "messages", response: () => Response) =>
	new OpenCodeGoDriver({
		apiKey: "test",
		model: "glm-test",
		contextWindow: 128_000,
		baseUrl: "https://provider.test/v1",
		...(protocol !== "chat" && { protocol }),
		fetch: fetchOf(response),
	});

const openCodeGo =
	(protocol: "chat" | "responses" | "messages"): Send =>
	(response) =>
		failure(goDriver(protocol, response));

const copilot =
	(endpoint: "/chat/completions" | "/responses" | "/v1/messages"): Send =>
	(response) =>
		failure(
			new GitHubCopilotDriver({
				tokenManager: { getAccessToken: async () => "test" } as never,
				model: "test-model",
				contextWindow: 128_000,
				account: { apiEndpoint: "https://api.copilot.test", login: "test" } as never,
				fetch: (async (input: RequestInfo | URL) => {
					const url = input instanceof Request ? input.url : String(input);
					return new URL(url).pathname === "/models"
						? Response.json({ data: [{ id: "test-model", supported_endpoints: [endpoint] }] })
						: response();
				}) as unknown as typeof fetch,
			}),
		);

const anthropic: Send = (response) =>
	failure(
		new AnthropicDriver({
			apiKey: "test",
			model: "test",
			contextWindow: 128_000,
			fetch: fetchOf(response),
		}),
	);

const umans: Send = (response) => {
	const account = createUmansAccount({ apiKey: "test", fetch: fetchOf(response) });
	account.usageCache = { value: {}, fetchedAt: Date.now() };
	return failure(new UmansDriver({ account, modelId: "umans-coder" }));
};

const mantle =
	(providerMode: "anthropic" | "openai_responses"): Send =>
	(response) =>
		failure(
			new BedrockMantleDriver({
				region: "us-east-1",
				model: providerMode === "anthropic" ? "anthropic.claude-sonnet-4-6" : "openai.gpt-5.4",
				contextWindow: 128_000,
				providerMode,
				credentials: async () => ({ accessKeyId: "test", secretAccessKey: "test" }),
				fetch: (async (input: RequestInfo | URL) => {
					const signature = input instanceof Request ? input.headers.get("authorization") : null;
					expect(signature).toStartWith("AWS4-HMAC-SHA256");
					return response();
				}) as unknown as typeof fetch,
			}),
		);

// Each surface with the fields its SDK needs to accept an error frame.
const surfaces: Array<[string, Send, Record<string, unknown>, Record<string, unknown>]> = [
	["OpenAI-compatible", compatible, {}, {}],
	["OpenCode Go chat", openCodeGo("chat"), {}, {}],
	[
		"OpenCode Go responses",
		openCodeGo("responses"),
		{ type: "error", sequence_number: 1 },
		{ type: "server_error" },
	],
	["OpenCode Go messages", openCodeGo("messages"), { type: "error" }, { type: "api_error" }],
	["ChatGPT OAuth", codex, { type: "error", sequence_number: 1 }, { type: "server_error" }],
	["Copilot chat", copilot("/chat/completions"), {}, {}],
	[
		"Copilot responses",
		copilot("/responses"),
		{ type: "error", sequence_number: 1 },
		{ type: "server_error" },
	],
	["Copilot messages", copilot("/v1/messages"), { type: "error" }, { type: "api_error" }],
	["direct Anthropic messages", anthropic, { type: "error" }, { type: "api_error" }],
	["Umans messages", umans, { type: "error" }, { type: "api_error" }],
	["Mantle messages", mantle("anthropic"), { type: "error" }, { type: "api_error" }],
	[
		"Mantle responses",
		mantle("openai_responses"),
		{ type: "error", sequence_number: 1 },
		{ type: "server_error" },
	],
];

/** The error as the requesting host rebuilds it from the wire. */
const relay = (error: LLMError) =>
	remoteInferenceError(
		errorPayloadSchema.parse(
			JSON.parse(
				JSON.stringify({ error: String(error), retriable: true, ...llmErrorRelayMetadata(error) }),
			),
		),
	);

function heldFor(error: unknown): number {
	const health = new RouteHealth(() => 0);
	health.recordFailure("route", {
		errorKind: classifyRouteError(error),
		retryAfterMs: (error as LLMError).retryAfterMs,
	});
	const state = health.getState("route");
	return state.status === "backoff" ? state.next_trial_at : 0;
}

function expectParked(error: LLMError, resetMs = 2 * HOUR) {
	for (const each of [error, relay(error)]) {
		expect(classifyRouteError(each)).toBe("rate_limit");
		expect(decideRateLimitPark(each, Date.now())).toMatchObject({ kind: "park" });
		expect(Math.abs(heldFor(each) - resetMs)).toBeLessThan(5_000);
	}
}

function expectNotParked(error: LLMError, kind: string) {
	for (const each of [error, relay(error)]) {
		expect(classifyRouteError(each)).toBe(kind as never);
		expect(decideRateLimitPark(each, Date.now())?.kind).not.toBe("park");
		expect(heldFor(each)).toBeLessThanOrEqual(30_000);
	}
}

describe.each(surfaces)("a limit the SDK strips, %s (#990)", (_name, send, root, inner) => {
	const frame = (top: object, error: object) =>
		sse({ ...root, ...top, error: { message: "Slow down", ...inner, ...error } });

	it("keeps a top-level code", async () => {
		for (const code of ["usage_limit_reached", "rate_limit_exceeded"]) {
			const error = await send(frame({ code }, {}));
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("rate_limit");
				expect(heldFor(each)).toBe(30_000);
			}
			expectParked(await send(frame({ code }, { message: "Slow down, resets in 2h" })));
		}
	});

	it("keeps a reset beside the code, wherever the two are", async () => {
		const code = "usage_limit_reached";
		expectParked(await send(frame({ code }, RESET)));
		expectParked(await send(frame({ code, ...RESET }, {})));
		expectParked(await send(frame({}, { code, ...RESET })));
		expectParked(await send(frame(RESET, { type: code })));
		expectParked(await send(frame({}, { type: code, resets_at: Date.now() / 1000 + 7200 })));
	});

	it("keeps a reset beside limit wording", async () => {
		expectParked(await send(frame({}, { message: "Usage limit reached", ...RESET })));
	});

	it("recognises a limit by its opening", async () => {
		expectParked(await send(frame({}, { message: LIMIT })));
	});

	it("does not park on repeated text", async () => {
		for (const text of [LIMIT, '{"code":"usage_limit_reached","resets_in_seconds":7200}']) {
			for (const quoted of [`Could not parse "${text}"`, `Could not parse: ${text}`]) {
				expectNotParked(await send(frame({}, { message: quoted })), "server");
				expectNotParked(await send(frame(RESET, { message: quoted, ...RESET })), "server");
			}
		}
	});

	it("leaves an oversized prompt oversized beside a top-level limit code", async () => {
		const field = root.type === "error" && !root.sequence_number ? "type" : "code";
		const error = await send(
			frame({ code: "usage_limit_reached", ...RESET }, { [field]: "context_length_exceeded" }),
		);
		expectNotParked(error, "payload_too_large");
	});
});

describe.each(surfaces.filter(([, , root]) => root.type === "error"))(
	"a rejected credential, %s (#990)",
	(_name, send, root) => {
		it.each([
			["authentication_error", "usage_limit_reached"],
			["permission_error", "rate_limit_exceeded"],
		])("takes no reset beside limit wording: %s", async (type) => {
			const message = "Usage limit reached";
			const error = await send(sse({ ...root, error: { type, message, ...RESET } }));
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("auth");
				expect((each as LLMError).retryAfterMs).toBeUndefined();
			}
		});

		it.each([
			["authentication_error", "usage_limit_reached"],
			["permission_error", "rate_limit_exceeded"],
		])("stays auth beside a top-level limit code: %s, %s", async (type, code) => {
			const error = await send(sse({ ...root, code, ...RESET, error: { type, message: "No" } }));
			for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe("auth");
		});
	},
);

// Each type an SDK maps to a status, with the class it has on its own.
const anthropicTypes: Array<[string, string]> = [
	["request_too_large", "payload_too_large"],
	["authentication_error", "auth"],
	["permission_error", "auth"],
	["not_found_error", "driver_bug"],
	["billing_error", "driver_bug"],
	["invalid_request_error", "driver_bug"],
	["overloaded_error", "rate_limit"],
];
const openAiTypes: Array<[string, string]> = [
	["authentication_error", "auth"],
	["permission_error", "auth"],
	["model_not_found", "driver_bug"],
	["invalid_request_error", "driver_bug"],
	["bad_request", "driver_bug"],
	["overloaded_error", "server"],
	["timeout_error", "server"],
];

describe.each(surfaces.filter(([, , root]) => root.type === "error"))(
	"an error type beside a limit code, %s (#990)",
	(_name, send, root) => {
		const isAnthropic = root.sequence_number === undefined;

		it.each(isAnthropic ? anthropicTypes : openAiTypes)(
			"keeps its class: %s",
			async (type, kind) => {
				for (const message of ["No", "Usage limit reached"]) {
					const error = { type, message };
					const frames = [
						{ ...root, code: "usage_limit_reached", error },
						{ ...root, code: "rate_limit_exceeded", ...RESET, error },
						// The error's own code decides over every type but this one.
						...(type === "request_too_large"
							? [{ ...root, error: { ...error, code: "usage_limit_reached", ...RESET } }]
							: []),
					];
					for (const frame of frames) expectNotParked(await send(sse(frame)), kind);
				}
			},
		);
	},
);

it.each([
	[400, "driver_bug"],
	[404, "driver_bug"],
	[413, "payload_too_large"],
	[503, "server"],
])("the code %i keeps its class beside a top-level limit code (#990)", async (code, kind) => {
	const frame = { code: "usage_limit_reached", ...RESET, error: { message: "No", code } };
	for (const send of [compatible, openCodeGo("chat")]) {
		expectNotParked(await send(sse(frame)), kind);
	}
});

describe("an error's own limit code beside another type (#990)", () => {
	const numbered = surfaces.filter(([, , root]) => root.sequence_number === 1);
	const typed = surfaces.filter(([name]) => name.endsWith("messages"));

	it.each(numbered)("parks where the SDK reads the code, %s", async (_name, send, root) => {
		const error = { type: "request_too_large", code: "usage_limit_reached", message: "No" };
		expectParked(await send(sse({ ...root, error: { ...error, ...RESET } })));
	});

	describe.each(typed)("%s", (_name, send, root) => {
		it.each(anthropicTypes.filter(([type]) => type !== "overloaded_error"))(
			"a throttle code leaves a first frame its class and adds no reset: %s",
			async (type, kind) => {
				const error = { type, code: "rate_limit_exceeded", message: "No", ...RESET };
				const result = await send(sse({ ...root, error }));
				expectNotParked(result, kind);
				expect(result.retryAfterMs).toBeUndefined();
			},
		);
	});
});

describe("a provider that sends the stream marker itself (#990)", () => {
	it.each(surfaces)("gets no stream rules for an HTTP error, %s", async (_name, send) => {
		const headers = { "x-bound-stream": "1" };
		const error = await send(() =>
			Response.json({ message: "Usage limit reached" }, { status: 500, headers }),
		);
		expect(error.statusCode).toBe(500);
		expectNotParked(error, "server");
	});
});

// The frames each protocol sends before the first text arrives.
const outputs: Array<[string, (response: () => Response) => LLMBackend, unknown[], object]> = [
	[
		"chat",
		(response) => goDriver("chat", response),
		[{ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" } }] }],
		{ code: "usage_limit_reached", ...RESET, error: { message: "Slow down" } },
	],
	[
		"responses",
		(response) => goDriver("responses", response),
		[
			{
				type: "response.created",
				sequence_number: 0,
				response: { id: "r", created_at: 1, model: "m" },
			},
			{
				type: "response.output_item.added",
				sequence_number: 1,
				output_index: 0,
				item: { type: "message", id: "i" },
			},
			{
				type: "response.output_text.delta",
				sequence_number: 2,
				output_index: 0,
				content_index: 0,
				item_id: "i",
				delta: "Hi",
			},
		],
		{
			type: "error",
			sequence_number: 3,
			code: "usage_limit_reached",
			...RESET,
			error: { type: "server_error", message: "Slow down" },
		},
	],
	[
		"messages",
		(response) => goDriver("messages", response),
		[
			{
				type: "message_start",
				message: {
					id: "m",
					type: "message",
					role: "assistant",
					model: "m",
					content: [],
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
		],
		{
			type: "error",
			code: "usage_limit_reached",
			...RESET,
			error: { type: "api_error", message: "Slow down" },
		},
	],
];

describe.each(outputs)("after output has started, %s (#990)", (_name, driver, output, limit) => {
	const encode = (frame: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`);

	/** A response that sends the output and then stays open. */
	function open() {
		let source: ReadableStreamDefaultController<Uint8Array> | undefined;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				source = controller;
				for (const frame of output) controller.enqueue(encode(frame));
			},
			cancel() {
				cancelled = true;
			},
		});
		const headers = { "content-type": "text/event-stream" };
		return {
			backend: driver(() => new Response(body, { headers })),
			source: () => source as ReadableStreamDefaultController<Uint8Array>,
			isCancelled: () => cancelled,
		};
	}

	it("keeps the code and reset of a limit", async () => {
		const { backend, source } = open();
		let text = "";
		const error = await failure(backend, (piece) => {
			text += piece;
			source().enqueue(encode(limit));
			source().close();
		});
		expect(text).toBe("Hi");
		expectParked(error);
	});

	it("reports a broken source as itself", async () => {
		const { backend, source } = open();
		const error = await failure(backend, () =>
			source().error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })),
		);
		expect(error.message).toContain("socket hang up");
		expectNotParked(error, "transport");
	});

	it("passes a cancellation on to the source", async () => {
		const { backend, isCancelled } = open();
		const abort = new AbortController();
		const result = await failure(backend, () => abort.abort(), abort.signal).catch((e) => e);
		expect(isCancelled()).toBe(true);
		expect(classifyRouteError(result)).not.toBe("rate_limit");
	});
});

// A Responses frame is numbered, and there a throttle code decides over the
// error's type in every position. The Anthropic and OpenAI chat SDKs give the type
// a status in a first frame only, and that status decides.
describe.each(["too_many_requests", "RateLimitReached", "throttling_exception"])(
	"the throttle code %s beside another error type (#990)",
	(code) => {
		const message = "Too many requests, resets in 2h";
		const after = (output: unknown[], frame: unknown) => () =>
			new Response([...output, frame].map((each) => `data: ${JSON.stringify(each)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		const outputOf = (protocol: string) => outputs.find(([name]) => name === protocol)?.[2] ?? [];

		describe.each(surfaces.filter(([, , root]) => root.sequence_number === 1))(
			"%s",
			(_name, send) => {
				it.each([
					"invalid_request_error",
					"not_found_error",
					"overloaded_error",
					"timeout_error",
					"invalid_api_key",
				])("is a limit in a first frame and after output: %s", async (type) => {
					const frame = { type: "error", sequence_number: 3, error: { type, code, message } };
					const first = await send(sse(frame));
					const later = await send(after(outputOf("responses"), frame));
					expect([first.statusCode, later.statusCode]).toEqual([429, 429]);
					expectParked(first);
					expectParked(later);
				});
			},
		);

		it.each(surfaces.filter(([name]) => name.endsWith("messages")))(
			"gives way to the type in a first frame only, %s",
			async (_name, send) => {
				const error = { type: "invalid_request_error", code, message };
				const frame = { type: "error", error };
				expectNotParked(await send(sse(frame)), "driver_bug");
				expectParked(await send(after(outputOf("messages"), frame)));
			},
		);

		it("gives way to the type in a first frame, Copilot chat", async () => {
			const error = { type: "invalid_request_error", code, message };
			expectNotParked(await copilot("/chat/completions")(sse({ error })), "driver_bug");
		});
	},
);

it.each([401, 403])("the code %i stays auth beside a top-level limit code (#990)", async (code) => {
	const frame = { code: "usage_limit_reached", ...RESET, error: { message: "No", code } };
	for (const send of [compatible, openCodeGo("chat")]) {
		const error = await send(sse(frame));
		for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe("auth");
	}
});

it("keeps a top-level code in response.failed (#990)", async () => {
	const frame = {
		type: "response.failed",
		sequence_number: 1,
		code: "usage_limit_reached",
		...RESET,
		response: { error: { message: "Slow down", code: "server_error" } },
	};
	const sends = [codex, openCodeGo("responses"), copilot("/responses"), mantle("openai_responses")];
	for (const send of sends) {
		expectParked(await send(sse(frame)));
	}
});

// The SDK keeps only the code of a response.failed error, so its type was lost.
describe("an oversized prompt named by the type in response.failed (#994)", () => {
	const failed = (error: object, top = {}) =>
		sse({
			type: "response.failed",
			sequence_number: 1,
			...top,
			response: { error: { type: "context_length_exceeded", message: "No", ...error } },
		});
	const routes: Array<[string, Send]> = [
		["ChatGPT OAuth", codex],
		["OpenCode Go", openCodeGo("responses")],
		["Copilot", copilot("/responses")],
		["Mantle", mantle("openai_responses")],
	];

	it.each(routes)("stays oversized beside a limit code, %s", async (_name, send) => {
		for (const code of ["usage_limit_reached", "rate_limit_exceeded", "too_many_requests"]) {
			expectNotParked(await send(failed({ code, ...RESET })), "payload_too_large");
			expectNotParked(
				await send(failed({ code }, { code: "usage_limit_reached", ...RESET })),
				"payload_too_large",
			);
		}
	});

	it.each(routes)("leaves a rejected credential alone, %s", async (_name, send) => {
		for (const code of ["authentication_error", "permission_error", "401", "403"]) {
			const error = await send(failed({ code }));
			for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe("auth");
		}
	});
});

describe("an oversized request body in a frame (#990)", () => {
	const genuine = [
		"Request body too large",
		"Request body too large for gpt-4 model. Max size: 8000 tokens.",
		"413 Request Entity Too Large",
		"PayloadTooLargeError: request entity too large",
		"Payload too large",
	];

	it.each(genuine)("is recognised by its opening: %s", async (message) => {
		for (const frame of [{ error: { message } }, { error: message }]) {
			const error = await compatible(sse(frame));
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("payload_too_large");
				expect(isRouteFailure(each)).toBe(false);
			}
		}
	});

	it.each(genuine)("is not one when repeated: %s", async (text) => {
		for (const message of [`Could not parse "${text}"`, `Could not parse: ${text}`]) {
			const error = await compatible(sse({ error: { message } }));
			for (const each of [error, relay(error)]) {
				expect(isPayloadTooLargeError(each)).toBe(false);
				expect(isRouteFailure(each)).toBe(true);
			}
			expectNotParked(error, "server");
		}
	});

	it("is still one with an HTTP 413, whatever the wording", async () => {
		const error = await compatible(() =>
			Response.json({ error: { message: "No" } }, { status: 413 }),
		);
		for (const each of [error, relay(error)]) expect(isPayloadTooLargeError(each)).toBe(true);
	});
});

describe.each(["model_not_supported", "no_available_model_endpoints"])(
	"a Copilot error that mentions %s (#990)",
	(name) => {
		const routes = surfaces.filter(([surface]) => surface.startsWith("Copilot"));

		it.each(routes)("keeps the reset of a limit, %s", async (_name, send, root, inner) => {
			const error = { ...inner, code: "usage_limit_reached", message: `Limit for ${name}` };
			expectParked(await send(sse({ ...root, error: { ...error, ...RESET } })));
			const http = {
				type: "error",
				error: { type: "usage_limit_reached", message: name, ...RESET },
			};
			expectParked(await send(() => Response.json(http, { status: 429 })));
		});

		it.each(routes)("takes no reset when it is not a limit, %s", async (_name, send) => {
			const body = { type: "error", error: { type: "api_error", message: `${name} "${LIMIT}"` } };
			for (const status of [400, 401, 500]) {
				const error = await send(() => Response.json(body, { status }));
				for (const each of [error, relay(error)]) {
					expect((each as LLMError).retryAfterMs).toBeUndefined();
					expect(decideRateLimitPark(each, Date.now())).toBeNull();
				}
			}
		});

		it("still ignores repeated text", async () => {
			const message = `Could not parse "${LIMIT}" for ${name}`;
			const error = await copilot("/responses")(
				sse({ type: "error", sequence_number: 1, error: { type: "invalid_request", message } }),
			);
			expect(error.message).toContain("is unavailable for this plan");
			expect(error.wordingIgnored).toBe(true);
			expectNotParked(error, "driver_bug");
		});
	},
);

// A regression guard: HTTP bodies with the same shape as a frame keep their status.
describe.each(surfaces)("an HTTP error, %s (#990)", (_name, send) => {
	it.each([
		[400, "driver_bug"],
		[401, "auth"],
		[500, "server"],
	])("%i keeps its class with limit wording and a top-level code", async (status, kind) => {
		const body = {
			type: "error",
			code: "usage_limit_reached",
			error: { type: "api_error", message: LIMIT },
		};
		const error = await send(() => Response.json(body, { status }));
		for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe(kind as never);
	});
});
