import { describe, expect, it } from "bun:test";
import { LLMError } from "../types";
import {
	assertDecisionQuestions,
	buildSystemOneBody,
	parseSystemOneResponse,
	postSystemOne,
	systemOneUrl,
} from "./system-one";

const QUESTIONS = {
	wants_refund: {
		type: "noul" as const,
		instructions: "Does the user want a refund?",
		criteria: { true: "asks for a refund", false: "no refund request" },
	},
	queue: {
		type: "choice" as const,
		instructions: "Which queue?",
		criteria: { billing: "billing and refunds", technical: "technical", other: null },
	},
	urgency: {
		type: "score" as const,
		instructions: "How urgent?",
		criteria: ["low", "mid", "high"],
	},
};

const RESPONSE = {
	model: "jev-1.14",
	answers: {
		wants_refund: { type: "noul", noul: 0.98 },
		queue: {
			type: "choice",
			choice: "billing",
			probabilities: { billing: 0.9, technical: 0.03, other: 0.07 },
			confidence: 0.86,
		},
		urgency: {
			type: "score",
			score: 1.7,
			legend: { "0": "low", "1": "mid", "2": "high" },
			probabilities: { "0": 0.05, "1": 0.2, "2": 0.75 },
			confidence: 0.7,
		},
	},
	usage: { input_tokens: 120, output_tokens: 16, cache_read_input_tokens: 40 },
	id: "chatdecisions-1",
};

describe("System One wire helpers", () => {
	it("builds the { model, state, questions } body", () => {
		expect(buildSystemOneBody("jev-1.14", { state: "s", questions: QUESTIONS })).toEqual({
			model: "jev-1.14",
			state: "s",
			questions: QUESTIONS,
		});
	});

	it("appends /systemone only when the base does not already end in it", () => {
		expect(systemOneUrl("https://x.example/v1/")).toBe("https://x.example/v1/systemone");
		expect(systemOneUrl("https://x.example/v1/systemone")).toBe("https://x.example/v1/systemone");
	});

	it("parses noul, choice, and score answers by id with usage", () => {
		const result = parseSystemOneResponse(RESPONSE, {
			providerName: "p",
			model: "fallback",
			questionIds: Object.keys(QUESTIONS),
		});
		expect(result.model).toBe("jev-1.14");
		expect(result.id).toBe("chatdecisions-1");
		expect(result.answers.wants_refund).toEqual({ type: "noul", noul: 0.98 });
		expect(result.answers.queue).toMatchObject({
			type: "choice",
			choice: "billing",
			confidence: 0.86,
		});
		expect(result.answers.urgency).toMatchObject({ type: "score", score: 1.7 });
		expect(result.usage).toEqual({
			input_tokens: 120,
			output_tokens: 16,
			cache_read_tokens: 40,
			cache_write_tokens: null,
		});
	});

	it("unwraps a { data: { result } } envelope and leaves refused questions absent", () => {
		const result = parseSystemOneResponse(
			{ data: { result: { answers: { wants_refund: { type: "noul", noul: 0.1 } } } } },
			{ providerName: "p", model: "m", questionIds: ["wants_refund", "queue"] },
		);
		expect(result.model).toBe("m");
		expect(Object.keys(result.answers)).toEqual(["wants_refund"]);
	});

	it("throws when no question was answered or answers are missing", () => {
		expect(() =>
			parseSystemOneResponse(
				{ answers: {} },
				{ providerName: "p", model: "m", questionIds: ["a"] },
			),
		).toThrow(LLMError);
		expect(() =>
			parseSystemOneResponse({ usage: {} }, { providerName: "p", model: "m", questionIds: ["a"] }),
		).toThrow("no answers object");
	});

	it("rejects an empty question map", () => {
		expect(() => assertDecisionQuestions({ state: "s", questions: {} }, "p")).toThrow(
			"at least one question",
		);
	});

	it("posts JSON and maps a non-2xx status to an LLMError with retry-after", async () => {
		let seen: { url: string; init?: RequestInit } | undefined;
		const fetchOk = (async (url: string, init?: RequestInit) => {
			seen = { url, init };
			return new Response(JSON.stringify(RESPONSE), { status: 200 });
		}) as unknown as typeof fetch;
		const result = await postSystemOne({
			providerName: "p",
			url: "https://x.example/systemone",
			model: "jev-1.14",
			params: { state: "s", questions: QUESTIONS },
			headers: { Authorization: "Bearer k" },
			fetch: fetchOk,
		});
		expect(result.answers.queue?.type).toBe("choice");
		expect(seen?.url).toBe("https://x.example/systemone");
		const headers = new Headers(seen?.init?.headers);
		expect(headers.get("authorization")).toBe("Bearer k");
		expect(JSON.parse(String(seen?.init?.body)).model).toBe("jev-1.14");

		const fetch429 = (async () =>
			new Response("slow down", {
				status: 429,
				headers: { "retry-after": "2" },
			})) as unknown as typeof fetch;
		const err = await postSystemOne({
			providerName: "p",
			url: "u",
			model: "m",
			params: { state: "s", questions: QUESTIONS },
			headers: {},
			fetch: fetch429,
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LLMError);
		expect((err as LLMError).statusCode).toBe(429);
		expect((err as LLMError).retryAfterMs).toBe(2000);
	});
});
