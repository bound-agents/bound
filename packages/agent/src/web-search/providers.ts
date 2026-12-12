/**
 * Thin HTTP adapters for the built-in web search providers (#169b).
 *
 * Exa, Firecrawl, Parallel, and TinyFish expose MCP endpoints that answer a
 * single JSON-RPC `tools/call` over HTTP, with or without an API key. Tavily
 * is a plain REST endpoint that requires a key. Every adapter returns the same
 * normalized `{ url, title?, content?, published? }` shape. Requests carry
 * Bound's own `User-Agent`; no adapter impersonates another client.
 */
import { getBuildInfo, type WebSearchProviderId } from "@bound/shared";

/** One normalized search hit. */
export interface WebSearchResult {
	url: string;
	title?: string;
	content?: string;
	/** Publication date as reported by the provider (ISO 8601 when parseable). */
	published?: string;
}

/** What the service's guarded transport returns for one provider request. */
interface WebSearchHttpResponse {
	status: number;
	headers: Headers;
	text: string;
}

/** POST a JSON body through the service's SSRF- and policy-guarded transport. */
export type WebSearchHttp = (request: {
	url: string;
	headers: Record<string, string>;
	body: unknown;
	accept?: string;
}) => Promise<WebSearchHttpResponse>;

/**
 * `blocked`: this host's network policy refused the provider's host. Never
 * cools the provider down (nothing is wrong with it), but random mode moves on.
 */
export type WebSearchErrorKind = "rate_limit" | "quota" | "auth" | "blocked" | "failed";

/** Thrown by the guarded transport when the network policy refuses a host. */
export class WebSearchBlockedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WebSearchBlockedError";
	}
}

/** A provider failure, classified for the service's cooldown/failover policy. */
export class WebSearchProviderError extends Error {
	constructor(
		readonly provider: WebSearchProviderId,
		readonly kind: WebSearchErrorKind,
		message: string,
		/** Cooldown the provider asked for (`Retry-After`), when it named one. */
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = "WebSearchProviderError";
	}
}

export interface WebSearchProviderAdapter {
	id: WebSearchProviderId;
	/** True when the provider answers without an API key. */
	keyless: boolean;
	search(
		query: string,
		apiKey: string | undefined,
		http: WebSearchHttp,
	): Promise<WebSearchResult[]>;
}

/** Results requested from each provider. */
const WEB_SEARCH_RESULT_COUNT = 8;

/** Bound's own client identity for search provider requests. */
function webSearchUserAgent(): string {
	return `bound/${getBuildInfo().version} (+https://github.com/bound-agents/bound)`;
}

/** Parse a `Retry-After` header (delta-seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
	const at = Date.parse(trimmed);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** Throw a classified error for a non-2xx provider response. */
function checkStatus(provider: WebSearchProviderId, response: WebSearchHttpResponse): void {
	const { status } = response;
	if (status >= 200 && status < 300) return;
	const detail = response.text.trim().slice(0, 300);
	const suffix = detail ? `: ${detail}` : "";
	if (status === 429) {
		throw new WebSearchProviderError(
			provider,
			"rate_limit",
			`HTTP 429 rate limited${suffix}`,
			parseRetryAfter(response.headers.get("retry-after")),
		);
	}
	if (status === 402 || status === 432) {
		throw new WebSearchProviderError(provider, "quota", `HTTP ${status} quota exhausted${suffix}`);
	}
	if (status === 401 || status === 403) {
		throw new WebSearchProviderError(
			provider,
			"auth",
			`HTTP ${status} authentication failed${suffix}`,
		);
	}
	throw new WebSearchProviderError(provider, "failed", `HTTP ${status}${suffix}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The JSON-RPC response in an MCP HTTP body: a bare JSON object, or the first
 * `data:` line of an SSE stream carrying an id and no method.
 */
export function extractJsonRpcResponse(body: string): Record<string, unknown> | undefined {
	const parse = (payload: string): Record<string, unknown> | undefined => {
		const trimmed = payload.trim();
		if (!trimmed.startsWith("{")) return undefined;
		try {
			const message: unknown = JSON.parse(trimmed);
			if (!isRecord(message) || !("id" in message) || "method" in message) return undefined;
			return message;
		} catch {
			return undefined;
		}
	};
	const direct = parse(body);
	if (direct) return direct;
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const data = parse(line.slice(5));
		if (data) return data;
	}
	return undefined;
}

interface McpToolResult {
	text: string;
	structured: unknown;
}

/** Call one MCP tool over HTTP and return its text content and structured content. */
async function callMcpTool(
	provider: WebSearchProviderId,
	http: WebSearchHttp,
	url: string,
	tool: string,
	args: Record<string, unknown>,
	headers: Record<string, string>,
): Promise<McpToolResult> {
	const response = await http({
		url,
		headers,
		body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
		accept: "application/json, text/event-stream",
	});
	checkStatus(provider, response);
	const message = extractJsonRpcResponse(response.text);
	if (!message)
		throw new WebSearchProviderError(provider, "failed", "empty or malformed MCP response");
	if (isRecord(message.error)) {
		const text =
			typeof message.error.message === "string" ? message.error.message : "MCP request failed";
		throw new WebSearchProviderError(provider, "failed", text);
	}
	const result = isRecord(message.result) ? message.result : {};
	const content = Array.isArray(result.content) ? result.content : [];
	const text = content
		.flatMap((item) => (isRecord(item) && typeof item.text === "string" ? [item.text] : []))
		.join("\n");
	// MCP servers report tool failures (e.g. an exhausted keyless quota) as a
	// 200 with `isError`; the service treats them as quota exhaustion.
	if (result.isError === true) {
		throw new WebSearchProviderError(provider, "quota", text || `${tool} returned an error`);
	}
	return { text, structured: result.structuredContent };
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function normalizeDate(value: string | undefined): string | undefined {
	if (!value || value === "N/A") return undefined;
	const at = Date.parse(value);
	return Number.isFinite(at) ? new Date(at).toISOString() : value;
}

function result(fields: {
	url: unknown;
	title?: unknown;
	content?: unknown;
	published?: unknown;
}): WebSearchResult[] {
	const url = str(fields.url);
	if (!url) return [];
	const title = str(fields.title);
	const content = str(fields.content);
	const published = normalizeDate(str(fields.published));
	return [
		{
			url,
			...(title && title !== "N/A" && { title }),
			...(content && { content }),
			...(published && { published }),
		},
	];
}

/** Parse Exa's text result blocks (`Title:`/`URL:`/`Published:`/`Text:`). */
export function parseExaText(text: string): WebSearchResult[] {
	return text.split(/\n\n---\n\n/).flatMap((block) =>
		result({
			url: block.match(/^URL:\s*(.+)$/m)?.[1],
			title: block.match(/^Title:\s*(.+)$/m)?.[1],
			published: block.match(/^Published(?: Date)?:\s*(.+)$/m)?.[1],
			content: block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1],
		}),
	);
}

const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";
const FIRECRAWL_ENDPOINT = "https://mcp.firecrawl.dev/v2/mcp";
const PARALLEL_ENDPOINT = "https://search.parallel.ai/mcp";
const TINYFISH_ENDPOINT = "https://agent.tinyfish.ai/mcp";
const TAVILY_ENDPOINT = "https://api.tavily.com/search";

const exa: WebSearchProviderAdapter = {
	id: "exa",
	keyless: true,
	async search(query, apiKey, http) {
		const url = new URL(EXA_ENDPOINT);
		if (apiKey) url.searchParams.set("exaApiKey", apiKey);
		const { text } = await callMcpTool(
			"exa",
			http,
			url.href,
			"web_search_exa",
			{ query, numResults: WEB_SEARCH_RESULT_COUNT },
			{ "user-agent": webSearchUserAgent() },
		);
		return parseExaText(text);
	},
};

const firecrawl: WebSearchProviderAdapter = {
	id: "firecrawl",
	keyless: true,
	async search(query, apiKey, http) {
		const { text } = await callMcpTool(
			"firecrawl",
			http,
			FIRECRAWL_ENDPOINT,
			"firecrawl_search",
			{ query, limit: WEB_SEARCH_RESULT_COUNT },
			{
				"user-agent": webSearchUserAgent(),
				...(apiKey && { authorization: `Bearer ${apiKey}` }),
			},
		);
		const parsed = parseJson(text);
		const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : undefined;
		const web = Array.isArray(data?.web) ? data.web : Array.isArray(parsed) ? parsed : [];
		return web.flatMap((item) =>
			isRecord(item)
				? result({ url: item.url, title: item.title, content: item.description ?? item.markdown })
				: [],
		);
	},
};

const parallel: WebSearchProviderAdapter = {
	id: "parallel",
	keyless: true,
	async search(query, apiKey, http) {
		const { text, structured } = await callMcpTool(
			"parallel",
			http,
			PARALLEL_ENDPOINT,
			"web_search",
			{ objective: query, search_queries: [query] },
			{
				"user-agent": webSearchUserAgent(),
				...(apiKey && { authorization: `Bearer ${apiKey}` }),
			},
		);
		const source = isRecord(structured) ? structured : parseJson(text);
		const results = isRecord(source) && Array.isArray(source.results) ? source.results : [];
		return results.flatMap((item) =>
			isRecord(item)
				? result({
						url: item.url,
						title: item.title,
						published: item.publish_date,
						content: Array.isArray(item.excerpts)
							? item.excerpts.filter((e) => typeof e === "string").join("\n\n")
							: undefined,
					})
				: [],
		);
	},
};

/** TinyFish rejects keyed calls without the session id `initialize` returns. */
async function tinyfishSession(
	http: WebSearchHttp,
	headers: Record<string, string>,
): Promise<string> {
	const init = await http({
		url: TINYFISH_ENDPOINT,
		headers,
		body: {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "bound", version: getBuildInfo().version },
			},
		},
		accept: "application/json, text/event-stream",
	});
	checkStatus("tinyfish", init);
	const session = init.headers.get("mcp-session-id");
	if (!session) {
		throw new WebSearchProviderError("tinyfish", "failed", "initialize returned no Mcp-Session-Id");
	}
	const ack = await http({
		url: TINYFISH_ENDPOINT,
		headers: { ...headers, "mcp-session-id": session },
		body: { jsonrpc: "2.0", method: "notifications/initialized" },
		accept: "application/json, text/event-stream",
	});
	checkStatus("tinyfish", ack);
	return session;
}

const tinyfish: WebSearchProviderAdapter = {
	id: "tinyfish",
	keyless: true,
	async search(query, apiKey, http) {
		const headers: Record<string, string> = {
			"user-agent": webSearchUserAgent(),
			...(apiKey ? { "x-api-key": apiKey } : { "x-tinyfish-access-mode": "keyless" }),
		};
		const session = apiKey ? await tinyfishSession(http, headers) : undefined;
		const { text } = await callMcpTool(
			"tinyfish",
			http,
			TINYFISH_ENDPOINT,
			"search",
			{ query },
			{ ...headers, ...(session && { "mcp-session-id": session }) },
		);
		const parsed = parseJson(text);
		const results = isRecord(parsed) && Array.isArray(parsed.results) ? parsed.results : [];
		return results.flatMap((item) =>
			isRecord(item) ? result({ url: item.url, title: item.title, content: item.snippet }) : [],
		);
	},
};

const tavily: WebSearchProviderAdapter = {
	id: "tavily",
	keyless: false,
	async search(query, apiKey, http) {
		if (!apiKey) {
			throw new WebSearchProviderError(
				"tavily",
				"auth",
				"no API key configured (set the websearch:tavily:api_key credential or TAVILY_API_KEY)",
			);
		}
		const response = await http({
			url: TAVILY_ENDPOINT,
			headers: { "user-agent": webSearchUserAgent(), authorization: `Bearer ${apiKey}` },
			body: {
				query,
				search_depth: "basic",
				chunks_per_source: 3,
				max_results: WEB_SEARCH_RESULT_COUNT,
			},
			accept: "application/json",
		});
		checkStatus("tavily", response);
		const parsed = parseJson(response.text);
		const results = isRecord(parsed) && Array.isArray(parsed.results) ? parsed.results : [];
		return results.flatMap((item) =>
			isRecord(item)
				? result({
						url: item.url,
						title: item.title,
						content: item.content,
						published: item.published_date,
					})
				: [],
		);
	},
};

/** Every built-in adapter, keyed by provider id. */
export const WEB_SEARCH_ADAPTERS: Record<WebSearchProviderId, WebSearchProviderAdapter> = {
	exa,
	firecrawl,
	parallel,
	tinyfish,
	tavily,
};
