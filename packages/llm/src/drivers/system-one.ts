/**
 * System One decision wire protocol, shared by every driver that serves decision
 * models (`opencode-go`, `github-copilot`).
 *
 * Request: `POST …/systemone` with `{ model, state, questions }`, where
 * `questions` is an object keyed by caller ids and each value is a `noul`,
 * `choice`, `score`, or `box` question. Response: one JSON body (no streaming)
 * `{ model, answers: { <id>: {type, …} }, usage: { input_tokens, output_tokens }, id }`.
 * Answers are read by id, never by key order. A question the model refused
 * comes back absent.
 */

import { isRecord } from "../is-record";
import {
	type DecisionAnswer,
	type DecisionParams,
	type DecisionResult,
	type DecisionUsage,
	LLMError,
} from "../types";

export interface PostSystemOneOptions {
	providerName: string;
	url: string;
	model: string;
	params: DecisionParams;
	headers: Record<string, string>;
	fetch: typeof fetch;
}

/** `{ model, state, questions }` — the System One request body. */
export function buildSystemOneBody(model: string, params: DecisionParams): Record<string, unknown> {
	return { model, state: params.state, questions: params.questions };
}

/** Join a base URL and the `/systemone` path, keeping a base that already ends in it. */
export function systemOneUrl(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return trimmed.endsWith("/systemone") ? trimmed : `${trimmed}/systemone`;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function numberRecord(value: unknown): Record<string, number> | undefined {
	if (!isRecord(value)) return undefined;
	const out: Record<string, number> = {};
	for (const [key, raw] of Object.entries(value)) {
		const n = asNumber(raw);
		if (n !== undefined) out[key] = n;
	}
	return out;
}

/** One raw answer → a typed {@link DecisionAnswer}, or null when malformed. */
function parseAnswer(raw: unknown): DecisionAnswer | null {
	if (!isRecord(raw) || typeof raw.type !== "string") return null;
	const confidence = asNumber(raw.confidence);
	switch (raw.type) {
		case "noul": {
			const noul = asNumber(raw.noul);
			return noul === undefined ? null : { type: "noul", noul };
		}
		case "choice": {
			if (typeof raw.choice !== "string") return null;
			return {
				type: "choice",
				choice: raw.choice,
				probabilities: numberRecord(raw.probabilities) ?? {},
				...(confidence !== undefined && { confidence }),
			};
		}
		case "score": {
			const score = asNumber(raw.score);
			if (score === undefined) return null;
			const probabilities = numberRecord(raw.probabilities);
			return {
				type: "score",
				score,
				...(isRecord(raw.legend) && { legend: raw.legend }),
				...(probabilities !== undefined && { probabilities }),
				...(confidence !== undefined && { confidence }),
			};
		}
		case "box":
			return { ...raw, type: "box" };
		default:
			return null;
	}
}

function parseUsage(raw: unknown): DecisionUsage {
	const usage = isRecord(raw) ? raw : {};
	const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {};
	const cacheRead =
		asNumber(usage.cache_read_input_tokens) ??
		asNumber(usage.cache_read_tokens) ??
		asNumber(details.cached_tokens);
	const cacheWrite =
		asNumber(usage.cache_creation_input_tokens) ?? asNumber(usage.cache_write_tokens);
	return {
		input_tokens: asNumber(usage.input_tokens) ?? 0,
		output_tokens: asNumber(usage.output_tokens) ?? 0,
		cache_read_tokens: cacheRead ?? null,
		cache_write_tokens: cacheWrite ?? null,
	};
}

/**
 * Parse a System One response body. Throws an `LLMError` when the body carries
 * no `answers` object, or when NONE of the asked questions came back with a
 * well-formed answer (a fully refused call is a provider failure, not a result).
 */
export function parseSystemOneResponse(
	json: unknown,
	options: { providerName: string; model: string; questionIds: string[] },
): DecisionResult {
	// Some gateways wrap the payload as `{ data: { result: {...} } }`.
	const body =
		isRecord(json) && isRecord(json.data) && isRecord(json.data.result) ? json.data.result : json;
	if (!isRecord(body) || !isRecord(body.answers)) {
		throw new LLMError(
			`${options.providerName} System One response carried no answers object`,
			options.providerName,
		);
	}
	const answers: Record<string, DecisionAnswer> = {};
	for (const id of options.questionIds) {
		const parsed = parseAnswer(body.answers[id]);
		if (parsed) answers[id] = parsed;
	}
	if (options.questionIds.length > 0 && Object.keys(answers).length === 0) {
		throw new LLMError(
			`${options.providerName} System One response answered none of the questions (${options.questionIds.join(", ")})`,
			options.providerName,
		);
	}
	return {
		model: typeof body.model === "string" && body.model ? body.model : options.model,
		answers,
		usage: parseUsage(body.usage),
		...(typeof body.id === "string" && body.id && { id: body.id }),
	};
}

function retryAfterMs(res: Response): number | undefined {
	const header = res.headers.get("retry-after");
	if (!header) return undefined;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const at = Date.parse(header);
	return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** Validate the question map before it reaches the wire. */
export function assertDecisionQuestions(params: DecisionParams, providerName: string): string[] {
	const ids = Object.keys(params.questions ?? {});
	if (ids.length === 0) {
		throw new LLMError("decide() requires at least one question", providerName);
	}
	for (const id of ids) {
		if (!id.trim()) throw new LLMError("decide() question ids must be non-blank", providerName);
	}
	return ids;
}

/** POST one System One call and parse the answers. */
export async function postSystemOne(options: PostSystemOneOptions): Promise<DecisionResult> {
	const questionIds = assertDecisionQuestions(options.params, options.providerName);
	let res: Response;
	try {
		res = await options.fetch(options.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				...options.headers,
			},
			body: JSON.stringify(buildSystemOneBody(options.model, options.params)),
			...(options.params.signal && { signal: options.params.signal }),
		});
	} catch (err) {
		if (err instanceof Error && err.name === "AbortError") throw err;
		throw new LLMError(
			`${options.providerName} System One request failed: ${err instanceof Error ? err.message : String(err)}`,
			options.providerName,
			undefined,
			err instanceof Error ? err : undefined,
		);
	}
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new LLMError(
			`${options.providerName} System One request failed: HTTP ${res.status}${text ? ` ${text.slice(0, 500)}` : ""}`,
			options.providerName,
			res.status,
			undefined,
			retryAfterMs(res),
		);
	}
	let json: unknown;
	try {
		json = await res.json();
	} catch (err) {
		throw new LLMError(
			`${options.providerName} System One response was not JSON`,
			options.providerName,
			res.status,
			err instanceof Error ? err : undefined,
		);
	}
	return parseSystemOneResponse(json, {
		providerName: options.providerName,
		model: options.model,
		questionIds,
	});
}

/** The `LLMError` a decision-only backend throws from `chat()`. */
export function decisionOnlyChatError(providerName: string, modelId: string): LLMError {
	return new LLMError(
		`Model "${modelId}" is a decision model (System One); it answers decide() calls and cannot serve chat inference`,
		providerName,
	);
}

/** The `LLMError` a chat-only backend throws from `decide()`. */
export function chatOnlyDecideError(providerName: string, modelId: string): LLMError {
	return new LLMError(
		`Model "${modelId}" is a chat model; decide() requires a decision model (System One)`,
		providerName,
	);
}
