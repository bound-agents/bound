/**
 * Web search provider configuration (#169): the replicated
 * `cluster_config['websearch.provider']` value and BYOK credential naming.
 *
 * The stored value is JSON: `"random"` (default when unset) spreads threads
 * across every usable provider with per-thread affinity, a provider id pins
 * every search to that provider, and `false` turns `web_search` off.
 */
import { z } from "zod";

/** `cluster_config` key holding the web search provider selection. */
export const WEB_SEARCH_PROVIDER_KEY = "websearch.provider";

/** Built-in web search providers. */
export const WEB_SEARCH_PROVIDER_IDS = [
	"exa",
	"firecrawl",
	"parallel",
	"tinyfish",
	"tavily",
] as const;
export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDER_IDS)[number];

/** Providers that answer without an API key. */
export const KEYLESS_WEB_SEARCH_PROVIDERS: readonly WebSearchProviderId[] = [
	"exa",
	"firecrawl",
	"parallel",
	"tinyfish",
];

/** Environment variable each provider's API key falls back to. */
export const WEB_SEARCH_PROVIDER_ENV: Record<WebSearchProviderId, string> = {
	exa: "EXA_API_KEY",
	firecrawl: "FIRECRAWL_API_KEY",
	parallel: "PARALLEL_API_KEY",
	tinyfish: "TINYFISH_API_KEY",
	tavily: "TAVILY_API_KEY",
};

/** Display names for operator surfaces. */
export const WEB_SEARCH_PROVIDER_NAMES: Record<WebSearchProviderId, string> = {
	exa: "Exa",
	firecrawl: "Firecrawl",
	parallel: "Parallel",
	tinyfish: "TinyFish",
	tavily: "Tavily",
};

export const webSearchProviderSettingSchema = z.union([
	z.literal("random"),
	z.enum(WEB_SEARCH_PROVIDER_IDS),
	z.literal(false),
]);

export type WebSearchProviderSetting = z.infer<typeof webSearchProviderSettingSchema>;

/** The selection used when no `websearch.provider` row exists. */
export const DEFAULT_WEB_SEARCH_PROVIDER_SETTING: WebSearchProviderSetting = "random";

/** Parse a stored value; `"invalid"` when malformed (callers fail closed). */
export function parseWebSearchProviderSetting(value: string): WebSearchProviderSetting | "invalid" {
	let raw: unknown;
	try {
		raw = JSON.parse(value);
	} catch {
		return "invalid";
	}
	const parsed = webSearchProviderSettingSchema.safeParse(raw);
	return parsed.success ? parsed.data : "invalid";
}

/**
 * Replicated credential id holding a provider's BYOK API key: a `secret`
 * credential (any scope) whose payload `value` is the key.
 */
export function webSearchCredentialId(provider: WebSearchProviderId): string {
	return `websearch:${provider}:api_key`;
}
