import { describe, expect, it } from "bun:test";
import { ChatGptOAuthDriver, type LLMBackend, LLMError, OpenAICompatibleDriver } from "@bound/llm";
import {
	classifyRouteError,
	isContextLengthExceededError,
	isQuotaCapMessage,
	isRouteFailure,
} from "@bound/loop";
import { mapError } from "../../../llm/src/bridge/errors";
import { RouteHealth } from "../../../llm/src/route-health";
import { decideRateLimitPark } from "../rate-limit-park";
import { llmErrorRelayMetadata } from "../relay-processor";
import { remoteInferenceError } from "../relay-stream$";

// #980: oversized prompts, extreme resets, and limits in frames the SDK
// rejects. Unless a test calls mapError itself, its error comes from a real
// driver reading a response.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OVERSIZED = "Your input exceeds the context window of this model. Please adjust your input.";
const LIMIT = "Usage limit reached, resets in 2h";

/** An SSE response; a string event is sent as it is, anything else as JSON. */
function sse(events: unknown[]): Response {
	const lines = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`);
	return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
}

async function failure(driver: LLMBackend): Promise<LLMError> {
	try {
		for await (const _ of driver.chat({ messages: [{ role: "user", content: "hello" }] })) {
			// Drain until the error surfaces.
		}
	} catch (error) {
		if (error instanceof LLMError) return error;
		throw error;
	}
	throw new Error("the stream ended without an error");
}

const fetchOf = (response: Response) => (async () => response) as unknown as typeof fetch;

const codex = (response: Response) =>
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

const compatible = (response: Response) =>
	failure(
		new OpenAICompatibleDriver({
			baseUrl: "https://provider.test/v1",
			apiKey: "test",
			model: "test",
			contextWindow: 128_000,
			fetch: fetchOf(response),
		} as never),
	);

const drivers: Array<[string, (response: Response) => Promise<LLMError>]> = [
	["ChatGPT OAuth", codex],
	["OpenAI-compatible", compatible],
];

const relay = (error: LLMError) =>
	remoteInferenceError({ error: String(error), ...llmErrorRelayMetadata(error) });

/** How long a route is held out after `error`. */
function heldFor(error: unknown): number {
	const health = new RouteHealth(() => 0);
	health.recordFailure("route", {
		errorKind: classifyRouteError(error),
		retryAfterMs: (error as LLMError).retryAfterMs,
	});
	const state = health.getState("route");
	return state.status === "backoff" ? state.next_trial_at : 0;
}

const created = { type: "response.created", response: { id: "r", created_at: 1, model: "m" } };
const output = [
	created,
	{ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "i" } },
	{ type: "response.output_text.delta", item_id: "i", delta: "Hello" },
];
const oversized = { code: "context_length_exceeded", message: OVERSIZED };

describe("an oversized prompt (#980)", () => {
	const expectOversized = (error: LLMError) => {
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("payload_too_large");
			expect(isContextLengthExceededError(each)).toBe(true);
			expect(isRouteFailure(each)).toBe(false);
			expect(decideRateLimitPark(each, Date.now())).toBeNull();
		}
	};

	it.each<[string, unknown[]]>([
		["an error frame", [{ type: "error", sequence_number: 1, ...oversized }]],
		["a nested error frame", [{ type: "error", sequence_number: 1, error: oversized }]],
		[
			"response.failed",
			[created, { type: "response.failed", sequence_number: 1, response: { error: oversized } }],
		],
		["an error after output", [...output, { type: "error", sequence_number: 9, ...oversized }]],
		["a rejected frame", [{ type: "error", error: oversized }]],
	])("is request-scoped in %s", async (_name, events) => {
		expectOversized(await codex(sse(events)));
	});

	it("is request-scoped by its wording alone", async () => {
		expectOversized(await compatible(sse([{ error: { message: OVERSIZED } }])));
		expectOversized(await compatible(sse([{ error: OVERSIZED }])));
		expectOversized(mapError(new Error(OVERSIZED), "p"));
	});

	it("is decided by the code, whatever the wording or the other fields say", async () => {
		const message = "Too large: weekly limit, resets in 2h";
		const code = "context_length_exceeded";
		expectOversized(await compatible(sse([{ error: { message, code } }])));
		expectOversized(await codex(sse([{ type: "error", error: { message, code } }])));
		expectOversized(await compatible(Response.json({ error: { message, code } }, { status: 400 })));
		expectOversized(await compatible(Response.json({ error: { message, code } }, { status: 500 })));
	});

	it.each([
		[401, "auth"],
		[402, "rate_limit"],
		[403, "auth"],
		[429, "rate_limit"],
		[500, "server"],
		[503, "server"],
	])("does not take over an HTTP %i that quotes the wording", async (status, kind) => {
		const error = await compatible(Response.json({ error: { message: OVERSIZED } }, { status }));
		expect(error.statusCode).toBe(status);
		expect(classifyRouteError(error)).toBe(kind as never);
		expect(isContextLengthExceededError(error)).toBe(false);
	});

	it.each([401, 403])("leaves an HTTP %i with the code to credential refresh", async (status) => {
		const error = await compatible(Response.json({ error: oversized }, { status }));
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("auth");
			expect(isContextLengthExceededError(each)).toBe(false);
			expect(isRouteFailure(each)).toBe(true);
		}
		expect(error.statusCode).toBe(status);
	});
});

describe("reset-backed waits (#980)", () => {
	const CAP = 32 * DAY;
	const limited = (error: Record<string, unknown>, headers: Record<string, string> = {}) =>
		compatible(
			Response.json(
				{ error: { message: "Usage limit reached", ...error } },
				{ status: 429, headers },
			),
		);

	it.each<[string, Record<string, unknown>, Record<string, string>]>([
		["resets_at in the year 2223", { resets_at: 8_000_000_000_000 }, {}],
		["resets_in_seconds", { resets_in_seconds: 9e9 }, {}],
		["Retry-After seconds", {}, { "retry-after": "6200000000" }],
		["a Retry-After date", {}, { "retry-after": "Fri, 01 Jan 2223 00:00:00 GMT" }],
		["a rate-limit header", {}, { "x-ratelimit-reset-tokens": "99999999h" }],
	])("are capped: %s", async (_name, body, headers) => {
		const error = await limited(body, headers);
		expect(classifyRouteError(error)).toBe("rate_limit");
		expect(heldFor(error)).toBe(CAP);
		expect(heldFor(relay(error))).toBe(CAP);
	});

	it.each([
		["weekly", 7 * DAY],
		["monthly", 31 * DAY],
	])("keep a %s reset exactly", async (_name, wait) => {
		const error = await limited({}, { "retry-after": String(wait / 1000) });
		expect(heldFor(error)).toBe(wait);
		expect(heldFor(relay(error))).toBe(wait);
		const before = Date.now();
		const dated = await limited({ resets_at: before + wait });
		expect(dated.resetsAt).toBe(before + wait);
		expect(Math.abs(heldFor(dated) - wait)).toBeLessThan(5_000);
	});

	it("use the normal schedule when the reset is not a number", () => {
		expect(heldFor(new LLMError("Throttled", "p", 429, undefined, Number.NaN))).toBe(30_000);
	});
});

describe.each(drivers)("a limit in a frame the SDK rejects, %s (#980)", (_driver, send) => {
	it.each<[string, unknown]>([
		["a text error", { error: LIMIT }],
		["a bare message", { message: LIMIT }],
		["a typed error without a code", { type: "error", error: { message: LIMIT } }],
		["a code that is not a limit code", { message: LIMIT, code: "1308" }],
		["a title and a message", { error: "Too Many Requests", message: LIMIT }],
		["a status", { error: "Slow down, resets in 2h", status: 429 }],
		["an apostrophe", { error: "You've reached your usage limit, resets in 2h" }],
		["a curly apostrophe", { error: "You\u2019ve reached your usage limit, resets in 2h" }],
		["capitals", { error: "YOU'VE REACHED YOUR USAGE LIMIT, resets in 2h" }],
		["no contraction", { error: "You have reached your 5-hour usage limit (resets in 2h)" }],
		["leading space", { error: `\n ${LIMIT}` }],
		["a rate limit", { error: "Rate limit exceeded! It resets in 2h" }],
		["too many requests", { message: "Too many requests \u2014 resets in 2h" }],
		["a message after another title", { error: "ServiceError", message: LIMIT }],
		["a reset after a limit title", { error: "Too Many Requests", message: "It resets in 2h" }],
		["a quotation after the limit", { error: `${LIMIT}. See "Plans" or 'Billing'` }],
		["a weekly limit (#984)", { error: "Weekly usage limit reached, resets in 2h" }],
		["a status and a quotation", { error: `Slow down: "${LIMIT}"`, status: 429 }],
		[
			"a throttle code",
			{ message: "Wait for 'gpt-6', resets in 2h", code: "too_many_requests_per_minute" },
		],
	])("parks until the reset: %s", async (_name, frame) => {
		const now = Date.now();
		const error = await send(sse([frame]));
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("rate_limit");
			expect(decideRateLimitPark(each, now)).toMatchObject({ kind: "park" });
			expect(Math.abs(heldFor(each) - 2 * HOUR)).toBeLessThan(5_000);
		}
		expect(error.message).toContain("resets in 2h");
		expect(error.message).not.toContain("Value:");
	});

	it.each<[string, unknown]>([
		["model text in a delta", { type: "response.output_text.delta", item_id: 1, delta: LIMIT }],
		["model text in a chunk", { choices: [{ delta: { content: LIMIT }, index: "x" }] }],
		["a message beside output", { choices: "x", message: LIMIT }],
		["an error beside output", { choices: "x", error: LIMIT }],
		["quoted text", { error: `Could not parse "${LIMIT}"` }],
		["quoted text that is cut off", { message: `Could not parse '${LIMIT}` }],
		["text in another field", { error: { message: 7, param: LIMIT } }],
		["a server status", { error: LIMIT, status: 500 }],
		["an auth status", { error: LIMIT, code: 401 }],
		["a plain-text line", LIMIT],
		["a cut-off chunk", `{"choices":[{"delta":{"content":"${LIMIT}`],
	])("does not park: %s", async (_name, frame) => {
		const error = await send(sse([frame]));
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).not.toBe("rate_limit");
			expect(decideRateLimitPark(each, Date.now())).toBeNull();
		}
	});

	// An uncoded limit counts only by how its message starts.
	it.each([
		"Your users' usage limit is reached, resets in 2h",
		"Le café's usage limit is reached, resets in 2h",
		"You&#39;ve reached your usage limit, resets in 2h",
		`We're sorry, I'm told you'd hit it, it's full and you'll wait, can't go on. ${LIMIT}`,
		`Sorry. ${LIMIT}`,
		`Error: ${LIMIT}`,
	])("gets the normal backoff with another opening: %s", async (message) => {
		const error = await send(sse([{ error: message }]));
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("server");
			expect(decideRateLimitPark(each, Date.now())).toBeNull();
			expect(heldFor(each)).toBe(30_000);
		}
	});

	it.each([
		OVERSIZED,
		"This model's maximum context length is 8192 tokens",
		"This model\u2019s maximum context length is 8192 tokens",
		"prompt is too long: 210000 tokens > 200000 maximum",
		"Input is too long for requested model.",
	])("is an oversized prompt by its opening: %s", async (message) => {
		const error = await send(sse([{ error: message }]));
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("payload_too_large");
		}
	});

	it.each([
		'Rate limit hit at "',
		"Rate limit hit at content'",
		"Rate limit hit at fields' ",
		"Rate limit hit at \u2019",
		"Rate limit hit at `",
		"Rate limit hit at \u00ab",
		"Rate limit hit at \u2033",
		"Rate limit hit at \u02ba",
		"Rate limit hit at %22",
		"Rate limit hit at \\x27",
		"Rate limit hit at &quot;",
		"Rate limit hit at [",
		"You've reached your usage limit at '",
		"You\u2019ve reached your usage limit at \u2018",
	])("takes no reset from a quotation after an opening: %s", async (opening) => {
		const error = await send(sse([{ error: `${opening}the window resets in 2h` }]));
		for (const each of [error, relay(error)]) {
			expect(classifyRouteError(each)).toBe("rate_limit");
			expect(decideRateLimitPark(each, Date.now())?.kind).toBe("terminal");
			expect(heldFor(each)).toBe(30_000);
		}
	});
});

/** Error text that only repeats `text`, by how it repeats it. */
const quotations = (text: string): Array<[string, string]> => {
	const json = JSON.stringify({ n: text });
	return [
		["nested JSON", `Bad JSON "${json}"`],
		["escaped JSON", `Bad JSON ${JSON.stringify(json)}`],
		["twice-escaped JSON", `Bad JSON ${JSON.stringify(JSON.stringify(json))}`],
		["JSON with a leading space in the value", `Bad JSON "{"n":" ${text}`],
		["JSON cut off in a later value", `Bad JSON "{"a":"b","n":"${text}`],
		["JSON in single quotes", `Bad JSON '{'n':'${text}'}'`],
		["a Python bytes literal", `Could not decode b'${text}'`],
		["backticks", `Could not parse \`${text}\``],
		["nested straight quotes", `Could not parse "he said "hi" and ${text}"`],
		["curly double quotes", `Could not parse \u201che said \u201chi\u201d and ${text}\u201d`],
		["curly single quotes", `Could not parse \u2018${text}\u2019`],
		[
			"nested curly single quotes",
			`Could not parse \u2018don\u2019t say \u2018hi\u2019, ${text}\u2019`,
		],
		["an unclosed curly single quote", `Could not parse \u2018${text}`],
		["an unclosed outer quote", `Could not parse "he said "hi" and ${text}`],
		["an unclosed quote around another kind", `Could not parse 'he said "hi" and ${text}`],
		["an unclosed quote around a possessive", `Could not parse "the users' ${text}`],
		["an unclosed second quote", `Could not parse "a" or "${text}`],
		["text after a quotation", `Could not parse "a". ${text}`],
		["a single quote after a letter", `Could not parse content'${text}'`],
		["a single quote after a digit", `Could not parse messages.0'${text}'`],
		["a curly single quote after a letter", `Could not parse content\u2019${text}\u2019`],
		["a curly single quote after a digit", `Could not parse messages.0\u2019${text}\u2019`],
		["a raw string", `Could not parse r'${text}'`],
		["a raw bytes literal", `Could not parse rb'${text}'`],
		["an SQL national string", `Could not parse N'${text}'`],
		["reversed guillemets", `Could not parse \u00bb${text}\u00ab`],
		["reversed single guillemets", `Could not parse \u203a${text}\u2039`],
		["a reversed-9 double quote", `Could not parse \u201f${text}\u201d`],
		["a reversed-9 single quote", `Could not parse \u201b${text}\u2019`],
		["corner brackets", `Could not parse \u300c${text}\u300d`],
		["fullwidth quotes", `Could not parse \uff02${text}\uff02`],
		["HTML-escaped double quotes", `Could not parse &quot;${text}&quot;`],
		["HTML-escaped single quotes", `Could not parse &#39;${text}&#39;`],
		["zero-padded HTML escapes", `Could not parse &#039;${text}&#039;`],
		["a literal \\u0022", `Could not parse \\u0022${text}\\u0022`],
		["acute accents", `Could not parse \u00b4${text}\u00b4`],
		["a quotation after apostrophes", `The model's reply can't be parsed: content'${text}'`],
		["a quote after a plural", `Could not parse the fields' ${text}'`],
		["double primes", `Could not parse \u2033${text}\u2033`],
		["URL escapes", `Could not parse %22${text}%22`],
		["a literal \\x27", `Could not parse \\x27${text}\\x27`],
		["square brackets", `Could not parse [${text}]`],
		["no quotation marks", `Could not parse: ${text}`],
	];
};

// The OpenAI-compatible SDK accepts a typed frame, so only Codex rejects both.
describe.each<[string, (message: string) => unknown, typeof drivers]>([
	["an untyped frame", (message) => ({ error: message }), drivers],
	["a typed frame", (message) => ({ type: "error", error: { message } }), drivers.slice(0, 1)],
])("repeated text in %s the SDK rejects (#980)", (_frame, frameOf, rejecting) => {
	const stream = (message: string) =>
		Promise.all(rejecting.map(([, send]) => send(sse([frameOf(message)]))));
	const rejected = (message: string) =>
		mapError(Object.assign(new Error("Type validation failed"), { value: frameOf(message) }), "p");

	it.each(quotations(LIMIT))("is not a limit: %s", async (_name, message) => {
		for (const error of [rejected(message), ...(await stream(message))]) {
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("server");
				expect(decideRateLimitPark(each, Date.now())).toBeNull();
			}
		}
	});

	it.each(quotations("This model's maximum context length is 8192 tokens"))(
		"is not an oversized prompt: %s",
		async (_name, message) => {
			for (const error of [rejected(message), ...(await stream(message))]) {
				for (const each of [error, relay(error)]) expect(classifyRouteError(each)).toBe("server");
			}
		},
	);

	it("gives no reset time", async () => {
		const size = rejected('Image limit reached by "the window resets in 2h"');
		expect(classifyRouteError(size)).toBe("server");
		const throttled = rejected('Too many requests, last one "the window resets in 2h"');
		expect(classifyRouteError(throttled)).toBe("rate_limit");
		expect(throttled.resetsAt).toBeUndefined();
		expect(decideRateLimitPark(throttled, Date.now())?.kind).toBe("terminal");
	});
});

describe("a reset after a quoted name in a rejected frame (#980)", () => {
	const quoted = ['"gpt-6"', "'gpt-6'", "`gpt-6`"];
	const messageOf = (name: string) => `Usage limit reached for ${name}, resets in 2h`;
	const errorsOf = async (frame: unknown) => [
		mapError(Object.assign(new Error("Type validation failed"), { value: frame }), "p"),
		await codex(sse([frame])),
	];

	it.each(
		["usage_limit_reached", "rate_limit_exceeded"].flatMap((code) =>
			quoted.map((name): [string, string] => [code, name]),
		),
	)("counts with the code %s: %s", async (code, name) => {
		const now = Date.now();
		const frame = { type: "error", error: { code, message: messageOf(name) } };
		for (const error of await errorsOf(frame)) {
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("rate_limit");
				expect(decideRateLimitPark(each, now)).toMatchObject({ kind: "park" });
				expect(Math.abs(heldFor(each) - 2 * HOUR)).toBeLessThan(5_000);
			}
		}
	});

	it("counts in another field beside a code", async () => {
		const error = { code: "usage_limit_reached", message: "Limit", detail: "Resets in 2h" };
		for (const each of await errorsOf({ type: "error", error })) {
			expect(decideRateLimitPark(each, Date.now())).toMatchObject({ kind: "park" });
			expect(Math.abs(heldFor(each) - 2 * HOUR)).toBeLessThan(5_000);
		}
	});

	it.each(quoted)("does not count without a code: %s", async (name) => {
		const frame = { type: "error", error: { message: messageOf(name) } };
		for (const error of await errorsOf(frame)) {
			for (const each of [error, relay(error)]) {
				expect(decideRateLimitPark(each, Date.now())?.kind).not.toBe("park");
				expect(heldFor(each)).toBe(30_000);
			}
		}
	});
});

describe("a limit code in a rejected frame that states a status (#980)", () => {
	const codes = [
		"usage_limit_reached",
		"insufficient_quota",
		"rate_limit_exceeded",
		"too_many_requests",
		"ThrottlingException",
	];
	const statuses = [400, 401, 403, 413, 500];
	const rows = codes.flatMap((code) => statuses.map((status): [string, number] => [code, status]));
	const rejected = (frame: unknown) =>
		mapError(Object.assign(new Error("Type validation failed"), { value: frame }), "p");
	const expectParked = (errors: LLMError[], now: number) => {
		for (const error of errors) {
			expect(error.statusCode).toBe(429);
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("rate_limit");
				expect(decideRateLimitPark(each, now)).toMatchObject({ kind: "park" });
				expect(Math.abs(heldFor(each) - 2 * HOUR)).toBeLessThan(5_000);
			}
		}
	};

	// A regression guard: typed frames were already limits before #980.
	it.each(rows)("decides over the status in a typed frame: %s, %i", async (code, status) => {
		const now = Date.now();
		const root = { type: "error", status, error: { code, message: LIMIT } };
		const nested = { type: "error", error: { code, status, message: LIMIT } };
		const streamed = [await codex(sse([root])), await codex(sse([nested]))];
		expectParked([rejected(root), rejected(nested), ...streamed], now);
	});

	it.each(rows)("decides over the status in an untyped frame: %s, %i", async (code, status) => {
		const now = Date.now();
		const frame = { code, status, error: LIMIT };
		expectParked([rejected(frame), await compatible(sse([frame]))], now);
	});

	it.each([
		[401, "auth"],
		[403, "auth"],
		[500, "server"],
	])("leaves a frame status %i without a limit code alone", async (status, kind) => {
		const frame = { type: "error", status, error: { code: "other", message: LIMIT } };
		for (const error of [rejected(frame), await codex(sse([frame]))]) {
			expect(error.statusCode).toBe(status);
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe(kind as never);
				expect(decideRateLimitPark(each, Date.now())).toBeNull();
			}
		}
	});
});

describe("limit wording that names a context window (#980)", () => {
	// A regression guard: these were already limits before #980.
	it.each([
		["Rate limit exceeded for the 1M context window, resets in 2h", "park"],
		["Usage limit exceeded for context window tier", "terminal"],
	])("is a limit in an accepted frame: %s", async (message, kind) => {
		const streamed = await compatible(sse([{ error: { message } }]));
		for (const error of [streamed, mapError(new Error(message), "p")]) {
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("rate_limit");
				expect(decideRateLimitPark(each, Date.now())?.kind).toBe(kind as never);
			}
		}
	});

	it.each(["", "the ", "your ", "this model's ", "the model\u2019s "])(
		"is an oversized prompt after only a determiner: '%s'",
		async (determiner) => {
			const message = `The request exceeds ${determiner}context window`;
			const error = await compatible(sse([{ error: { message } }]));
			for (const each of [error, relay(error)]) {
				expect(classifyRouteError(each)).toBe("payload_too_large");
			}
		},
	);
});

// A regression guard, like the test after it: neither parked before #980.
it("an invalid-request code beside a nested error does not park, ChatGPT OAuth (#980)", async () => {
	const frame = { type: "error", code: "invalid_request_error", error: { message: LIMIT } };
	const error = await codex(sse([frame]));
	for (const each of [error, relay(error)]) {
		expect(classifyRouteError(each)).toBe("server");
		expect(decideRateLimitPark(each, Date.now())).toBeNull();
	}
});

it("a rejected request with limit wording does not park, ChatGPT OAuth (#980)", async () => {
	const error = await codex(
		sse([{ type: "error", error: { type: "invalid_request_error", message: LIMIT } }]),
	);
	for (const each of [error, relay(error)]) {
		expect(classifyRouteError(each)).toBe("server");
		expect(decideRateLimitPark(each, Date.now())).toBeNull();
	}
});

describe("limit wordings (#980)", () => {
	it.each([
		["You have hit your weekly limits", true],
		["Monthly token limits exceeded", true],
		["GoUsageLimitError", true],
		["TooManyRequestsException", false],
		["too_many_requests_per_minute", false],
	])("%s is a rate limit", async (message, cap) => {
		const streamed = await compatible(sse([{ error: { message } }]));
		const reset = await compatible(sse([{ error: { message: `${message}, resets in 2h` } }]));
		const typed = await compatible(sse([{ error: { message: "Request refused", type: message } }]));
		expect(classifyRouteError(streamed)).toBe("rate_limit");
		expect(isQuotaCapMessage(streamed.message)).toBe(cap);
		expect(decideRateLimitPark(reset, Date.now())).toMatchObject({ kind: "park" });
		if (!message.includes(" ")) expect(classifyRouteError(typed)).toBe("rate_limit");
	});

	it("reads an exception reported only through its name", () => {
		const named = Object.assign(new Error("Please wait"), { name: "TooManyRequestsException" });
		expect(classifyRouteError(mapError(named, "p"))).toBe("rate_limit");
	});

	it.each(["Bad tool name: weekly_limits_report", "Bad tool name: usageLimitErrors"])(
		"is not a rate limit: %s",
		(message) => {
			expect(classifyRouteError(mapError(new Error(message), "p"))).toBe("server");
		},
	);
});
