/**
 * Provider token-counting support (#383).
 *
 * Anthropic (`POST /v1/messages/count_tokens`) and Bedrock Runtime
 * (`POST /model/{modelId}/count-tokens`) expose free endpoints that return the
 * exact input-token count for a request. The count is only meaningful when the
 * counted body matches the body `chat()` would send, so the drivers do not
 * re-implement the AI SDK's wire conversion. Instead they drive the same
 * `streamText` call through a capturing `fetch` that records the outgoing
 * request and refuses to send it (`captureProviderRequest`), then reshape that
 * body for the count endpoint.
 *
 * Token counting is advisory. Every failure (capture miss, transport error,
 * non-2xx, malformed body, unsupported model) resolves `null`, so a caller
 * falls back to its local estimator and the turn never fails on a count.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import type { ModelMessage, ToolSet } from "ai";
import { streamText } from "ai";
import type { ChatParams } from "../types";

export interface CapturedProviderRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

/** Sentinel thrown by the capturing fetch so the SDK never sends the request. */
class RequestCaptured extends Error {
	constructor() {
		super("bound: provider request captured for token counting (not sent)");
		this.name = "RequestCaptured";
	}
}

/**
 * Run `drive` with a fetch that captures the first request whose URL satisfies
 * `match`, then aborts it. `drive` must consume the SDK stream to completion
 * (errors included); its own failure is swallowed because the capture sentinel
 * always surfaces as one. Returns `null` when nothing matching was captured or
 * the body was not JSON.
 */
export async function captureProviderRequest(
	drive: (captureFetch: typeof fetch) => Promise<void>,
	match: (url: string) => boolean,
): Promise<CapturedProviderRequest | null> {
	let captured: CapturedProviderRequest | null = null;
	const captureFetch = (async (
		input: Parameters<typeof fetch>[0],
		init?: RequestInit,
	): Promise<Response> => {
		const request = new Request(input as RequestInfo | URL, init);
		if (captured === null && match(request.url)) {
			const text = await request.text();
			try {
				const body = JSON.parse(text) as unknown;
				if (body && typeof body === "object" && !Array.isArray(body)) {
					captured = {
						url: request.url,
						headers: new Headers(request.headers),
						body: body as Record<string, unknown>,
					};
				}
			} catch {
				// Non-JSON body: nothing usable to count.
			}
		}
		throw new RequestCaptured();
	}) as unknown as typeof fetch;
	try {
		await drive(captureFetch);
	} catch {
		// Expected: the SDK surfaces the capture sentinel as a stream error.
	}
	return captured;
}

/** Copy request headers that authenticate/version the call; drop body-specific ones. */
export function forwardableHeaders(source: Headers): Headers {
	const out = new Headers();
	source.forEach((value, key) => {
		const k = key.toLowerCase();
		if (k === "content-length" || k === "content-type" || k === "accept") return;
		if (k.startsWith("x-amz-") || k === "host") return;
		if (k === "authorization" && !/^bearer\s/i.test(value)) return;
		out.set(key, value);
	});
	out.set("content-type", "application/json");
	out.set("accept", "application/json");
	return out;
}

/** Fields `POST /v1/messages/count_tokens` accepts out of a Messages request. */
const ANTHROPIC_COUNT_FIELDS = [
	"model",
	"messages",
	"system",
	"tools",
	"tool_choice",
	"thinking",
	"mcp_servers",
] as const;

/** Reshape a captured Anthropic Messages body into a count_tokens body. */
export function toAnthropicCountTokensBody(
	body: Record<string, unknown>,
): Record<string, unknown> | null {
	if (!Array.isArray(body.messages) || typeof body.model !== "string") return null;
	const out: Record<string, unknown> = {};
	for (const field of ANTHROPIC_COUNT_FIELDS) {
		if (body[field] !== undefined) out[field] = body[field];
	}
	return out;
}

/** Fields the Bedrock `ConverseTokensRequest` accepts out of a Converse body. */
const BEDROCK_COUNT_FIELDS = [
	"messages",
	"system",
	"toolConfig",
	"additionalModelRequestFields",
] as const;

/** Reshape a captured Bedrock Converse body into a CountTokens body. */
export function toBedrockCountTokensBody(
	body: Record<string, unknown>,
): Record<string, unknown> | null {
	if (!Array.isArray(body.messages)) return null;
	const converse: Record<string, unknown> = {};
	for (const field of BEDROCK_COUNT_FIELDS) {
		if (body[field] !== undefined) converse[field] = body[field];
	}
	return { input: { converse } };
}

/**
 * Bedrock CountTokens takes a foundation-model id; strip the cross-region
 * inference-profile prefix (`us.`, `eu.`, `apac.`, `global.`, …) so a profile
 * id counts against its base model. ARNs and bare ids pass through.
 */
export function bedrockCountTokensModelId(modelId: string): string {
	if (modelId.startsWith("arn:")) return modelId;
	return modelId.replace(/^(us|eu|apac|ap|jp|au|ca|us-gov|global)\./, "");
}

/**
 * Bedrock CountTokens supports Anthropic Claude models; everything else is
 * reported unsupported without a network call.
 */
export function bedrockSupportsCountTokens(modelId: string): boolean {
	return modelId.includes("anthropic.claude");
}

/**
 * Anthropic Messages `count_tokens` serves Claude models on every surface that
 * exposes it except where a route proxies other vendors (Copilot), which skips
 * this gate. Mantle answers 400/405 for non-Claude ids, so those resolve `null`
 * without a network call.
 */
export function anthropicCountTokensSupported(modelId: string): boolean {
	return /claude/i.test(modelId);
}

export interface AnthropicMessagesCountRequest {
	modelId: string;
	/** Bridge-converted messages, exactly as the driver's `chat()` builds them. */
	messages: ModelMessage[];
	/** Top-level system prompt when the driver passes it outside `messages`. */
	system?: string;
	tools?: ToolSet;
	toolChoice?: ChatParams["tool_choice"];
	maxOutputTokens?: number;
	/** `providerOptions.anthropic` (thinking config etc.) as `chat()` sends it. */
	anthropicOptions?: Record<string, unknown>;
	/** Anthropic Messages base URL; the SDK appends `/messages`. */
	baseUrl: string;
	/** Transport for the count POST (auth/signing lives here). */
	fetch: typeof fetch;
	/** Extra headers for the count POST (e.g. `x-api-key`). */
	headers?: Record<string, string>;
	signal?: AbortSignal;
}

/**
 * Count input tokens against an Anthropic Messages-compatible
 * `POST {baseUrl}/messages/count_tokens` (Copilot, Bedrock Mantle, umans). The
 * Messages body is built by the same AI SDK Anthropic conversion the drivers use
 * for `chat()` (captured, never sent), trimmed to the count fields, and posted
 * through `fetch` with `anthropic-version: 2023-06-01` plus `headers`. Any
 * failure resolves `null`.
 */
export async function countAnthropicMessagesTokens(
	req: AnthropicMessagesCountRequest,
): Promise<number | null> {
	const { signal } = req;
	if (signal?.aborted) return null;
	const base = req.baseUrl.replace(/\/$/, "");
	try {
		const captured = await captureProviderRequest(
			async (captureFetch) => {
				const provider = createAnthropic({
					apiKey: "bound-capture",
					baseURL: base,
					fetch: captureFetch,
				});
				const result = streamText({
					model: provider.languageModel(req.modelId),
					messages: req.messages,
					allowSystemInMessages: true,
					...(req.system && { system: req.system }),
					...(req.tools && { tools: req.tools }),
					...(req.maxOutputTokens && { maxOutputTokens: req.maxOutputTokens }),
					...(req.toolChoice && req.tools && { toolChoice: req.toolChoice }),
					maxRetries: 0,
					onError: () => {},
					...(signal && { abortSignal: signal }),
					...(req.anthropicOptions && {
						providerOptions: { anthropic: req.anthropicOptions as never },
					}),
				});
				for await (const _ of result.fullStream) {
					// drain: the capture sentinel ends the stream
				}
			},
			(url) => new URL(url).pathname.endsWith("/messages"),
		);
		if (!captured || signal?.aborted) return null;
		const body = toAnthropicCountTokensBody(captured.body);
		if (!body) return null;
		const headers = new Headers({
			"content-type": "application/json",
			accept: "application/json",
			"anthropic-version": "2023-06-01",
		});
		const beta = captured.headers.get("anthropic-beta");
		if (beta) headers.set("anthropic-beta", beta);
		for (const [k, v] of Object.entries(req.headers ?? {})) headers.set(k, v);
		const res = await req.fetch(`${base}/messages/count_tokens`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			...(signal && { signal }),
		});
		return await readTokenCount(res, "input_tokens");
	} catch {
		return null;
	}
}

/** Read a non-negative integer field from a JSON response, or null. */
export async function readTokenCount(res: Response, field: string): Promise<number | null> {
	if (!res.ok) return null;
	try {
		const json = (await res.json()) as Record<string, unknown> | null;
		const value = json?.[field];
		return typeof value === "number" && Number.isFinite(value) && value >= 0
			? Math.round(value)
			: null;
	} catch {
		return null;
	}
}
