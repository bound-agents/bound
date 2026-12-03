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
