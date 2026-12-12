/**
 * `WebSearchService` (#169b): provider selection, per-thread affinity,
 * cooldown failover, and result formatting for the `web_search` tool.
 *
 * The replicated `cluster_config['websearch.provider']` selection picks the
 * mode: `"random"` (the default) assigns each thread one usable provider and
 * keeps it there until that provider rate-limits (`429`, honoring
 * `Retry-After`), runs out of quota (`402`/`432`/MCP tool error, 15-minute
 * cooldown), or fails; the thread then moves to another healthy provider.
 * Authentication failures (`401`/`403`) surface directly: a bad key is an
 * operator problem, and silently failing over would hide it. A provider id
 * pins every search to that provider; `false` disables search.
 *
 * BYOK keys come from the replicated credential store (`websearch:<id>:api_key`
 * secret credentials, #493) with an environment-variable fallback.
 */
import type { Database } from "bun:sqlite";
import {
	type FetchValidatedUrl,
	findCredentialById,
	getWebSearchProviderSetting,
	openCredentialPayload,
	type ResolveHost,
	safeFetch,
	type VaultKeyResolver,
} from "@bound/core";
import {
	DEFAULT_WEB_SEARCH_PROVIDER_SETTING,
	type EffectiveNetworkPolicy,
	formatError,
	WEB_SEARCH_PROVIDER_ENV,
	WEB_SEARCH_PROVIDER_IDS,
	type WebSearchProviderId,
	type WebSearchProviderSetting,
	webSearchCredentialId,
} from "@bound/shared";
import { webHostAllowed } from "../web/network-access.js";
import {
	WEB_SEARCH_ADAPTERS,
	WebSearchBlockedError,
	type WebSearchHttp,
	type WebSearchProviderAdapter,
	WebSearchProviderError,
	type WebSearchResult,
} from "./providers.js";

/** Cooldown after a quota-exhaustion signal. */
export const WEB_SEARCH_QUOTA_COOLDOWN_MS = 15 * 60_000;
/** Cooldown after a 429 that named no `Retry-After`, or a transient failure. */
const WEB_SEARCH_DEFAULT_COOLDOWN_MS = 60_000;
/** Provider response bodies larger than this are refused. */
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Thread → provider affinity entries kept before the oldest is evicted. */
const MAX_AFFINITY_ENTRIES = 2048;

export interface WebSearchServiceDeps {
	db: Database;
	resolveVaultKey?: VaultKeyResolver | null;
	/** Environment for API-key fallback; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	now?: () => number;
	/** Uniform [0, 1) source for random provider picks. */
	random?: () => number;
	/** Test seam: replace adapters. */
	adapters?: Partial<Record<WebSearchProviderId, WebSearchProviderAdapter>>;
}

export interface WebSearchRequest {
	query: string;
	/** Affinity key; searches without a thread pick freshly every time. */
	threadId?: string;
	/** This host's effective network policy, already checked not to be `"deny"`. */
	policy: EffectiveNetworkPolicy;
	signal: AbortSignal;
	transport?: { resolveHost?: ResolveHost; fetchValidatedUrl?: FetchValidatedUrl };
}

export type WebSearchOutcome =
	| { ok: true; provider: WebSearchProviderId; results: WebSearchResult[]; failedOver: string[] }
	| { ok: false; error: string };

export interface WebSearchProviderStatus {
	id: WebSearchProviderId;
	keyless: boolean;
	/** Where the API key would come from, without revealing it. */
	key: "credential" | "env" | "none";
	/** Usable in `"random"` mode (keyless, or keyed with a key present). */
	eligible: boolean;
	/** ISO instant the provider's cooldown ends, when cooling down. */
	cooldown_until: string | null;
}

/** Render search results as Markdown sections. */
export function formatWebSearchResults(query: string, results: WebSearchResult[]): string {
	if (results.length === 0) return `No results for "${query}".`;
	return results
		.map((r) => {
			const title = (r.title ?? r.url).replace(/[[\]]/g, (ch) => `\\${ch}`);
			const lines = [`## [${title}](${r.url})`];
			if (r.published) lines.push(`Published: ${r.published}`);
			if (r.content) lines.push("", r.content.trim());
			return lines.join("\n");
		})
		.join("\n\n");
}

export class WebSearchService {
	private readonly affinity = new Map<string, WebSearchProviderId>();
	private readonly cooldowns = new Map<WebSearchProviderId, number>();
	private readonly adapters: Record<WebSearchProviderId, WebSearchProviderAdapter>;

	constructor(private readonly deps: WebSearchServiceDeps) {
		this.adapters = { ...WEB_SEARCH_ADAPTERS, ...deps.adapters } as Record<
			WebSearchProviderId,
			WebSearchProviderAdapter
		>;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	/** The selection in effect: stored value, default when unset, `"invalid"` when malformed. */
	setting(): WebSearchProviderSetting | "invalid" {
		const state = getWebSearchProviderSetting(this.deps.db);
		if (state.status === "unset") return DEFAULT_WEB_SEARCH_PROVIDER_SETTING;
		return state.status === "ok" ? state.setting : "invalid";
	}

	/** A provider's BYOK key and where it came from. */
	private apiKey(id: WebSearchProviderId): { key: string; source: "credential" | "env" } | null {
		const resolve = this.deps.resolveVaultKey;
		if (resolve) {
			const row = findCredentialById(this.deps.db, webSearchCredentialId(id));
			if (row && row.deleted === 0) {
				const opened = openCredentialPayload(row, resolve);
				if (opened.ok && opened.value.kind === "secret" && opened.value.value.trim() !== "") {
					return { key: opened.value.value.trim(), source: "credential" };
				}
			}
		}
		const fromEnv = (this.deps.env ?? process.env)[WEB_SEARCH_PROVIDER_ENV[id]]?.trim();
		return fromEnv ? { key: fromEnv, source: "env" } : null;
	}

	private coolingUntil(id: WebSearchProviderId): number | null {
		const until = this.cooldowns.get(id);
		if (until === undefined) return null;
		if (until <= this.now()) {
			this.cooldowns.delete(id);
			return null;
		}
		return until;
	}

	/** Per-provider key source, eligibility, and cooldown, for operator surfaces. */
	status(): WebSearchProviderStatus[] {
		return WEB_SEARCH_PROVIDER_IDS.map((id) => {
			const adapter = this.adapters[id];
			const key = this.apiKey(id);
			const until = this.coolingUntil(id);
			return {
				id,
				keyless: adapter.keyless,
				key: key?.source ?? "none",
				eligible: adapter.keyless || key !== null,
				cooldown_until: until === null ? null : new Date(until).toISOString(),
			};
		});
	}

	private setAffinity(threadId: string | undefined, id: WebSearchProviderId): void {
		if (!threadId) return;
		this.affinity.delete(threadId);
		this.affinity.set(threadId, id);
		if (this.affinity.size > MAX_AFFINITY_ENTRIES) {
			const oldest = this.affinity.keys().next().value;
			if (oldest !== undefined) this.affinity.delete(oldest);
		}
	}

	/** Start a cooldown for a rate-limit, quota, or transient failure. */
	private coolDown(error: WebSearchProviderError): number {
		const ms =
			error.kind === "quota"
				? WEB_SEARCH_QUOTA_COOLDOWN_MS
				: error.kind === "rate_limit"
					? (error.retryAfterMs ?? WEB_SEARCH_DEFAULT_COOLDOWN_MS)
					: WEB_SEARCH_DEFAULT_COOLDOWN_MS;
		const until = this.now() + ms;
		this.cooldowns.set(error.provider, until);
		return until;
	}

	/** POST transport guarded by the SSRF check and the host's `allowed_hosts`. */
	private http(request: WebSearchRequest): WebSearchHttp {
		return async ({ url, headers, body, accept }) => {
			const { response } = await safeFetch(url, {
				signal: request.signal,
				method: "POST",
				body: JSON.stringify(body),
				headers: {
					...headers,
					accept: accept ?? "application/json",
					"content-type": "application/json",
				},
				maxRedirects: 0,
				maxBodyBytes: MAX_PROVIDER_RESPONSE_BYTES,
				label: "web_search provider",
				checkUrl: (hop) => {
					if (!webHostAllowed(request.policy, hop.hostname)) {
						throw new WebSearchBlockedError(
							`${hop.hostname} is not in this host's network allowed_hosts`,
						);
					}
				},
				...(request.transport?.resolveHost && { resolveHost: request.transport.resolveHost }),
				...(request.transport?.fetchValidatedUrl && {
					fetchValidatedUrl: request.transport.fetchValidatedUrl,
				}),
			});
			return { status: response.status, headers: response.headers, text: await response.text() };
		};
	}

	private async run(
		id: WebSearchProviderId,
		request: WebSearchRequest,
	): Promise<WebSearchResult[]> {
		const adapter = this.adapters[id];
		try {
			return await adapter.search(request.query, this.apiKey(id)?.key, this.http(request));
		} catch (error) {
			if (error instanceof WebSearchProviderError) throw error;
			if (error instanceof WebSearchBlockedError) {
				throw new WebSearchProviderError(id, "blocked", error.message);
			}
			if (request.signal.aborted) throw error;
			throw new WebSearchProviderError(id, "failed", formatError(error));
		}
	}

	async search(request: WebSearchRequest): Promise<WebSearchOutcome> {
		const setting = this.setting();
		if (setting === "invalid") {
			return {
				ok: false,
				error:
					'the cluster_config websearch.provider value is invalid; set it to "random", a provider id, or false',
			};
		}
		if (setting === false) {
			return { ok: false, error: "web search is turned off (websearch.provider is false)" };
		}

		if (setting !== "random") {
			const until = this.coolingUntil(setting);
			if (until !== null) {
				return {
					ok: false,
					error: `${setting} is cooling down until ${new Date(until).toISOString()} after a rate-limit or quota error`,
				};
			}
			try {
				return {
					ok: true,
					provider: setting,
					results: await this.run(setting, request),
					failedOver: [],
				};
			} catch (error) {
				if (error instanceof WebSearchProviderError) {
					if (error.kind !== "auth" && error.kind !== "blocked") this.coolDown(error);
					return { ok: false, error: `${setting}: ${error.message}` };
				}
				throw error;
			}
		}

		const status = this.status();
		const eligible = status.filter((s) => s.eligible).map((s) => s.id);
		const failedOver: string[] = [];
		const tried = new Set<WebSearchProviderId>();
		while (true) {
			const healthy = eligible.filter((id) => !tried.has(id) && this.coolingUntil(id) === null);
			if (healthy.length === 0) break;
			const pinned = request.threadId ? this.affinity.get(request.threadId) : undefined;
			const id =
				pinned && healthy.includes(pinned)
					? pinned
					: healthy[Math.floor((this.deps.random ?? Math.random)() * healthy.length)];
			tried.add(id);
			try {
				const results = await this.run(id, request);
				this.setAffinity(request.threadId, id);
				return { ok: true, provider: id, results, failedOver };
			} catch (error) {
				if (!(error instanceof WebSearchProviderError)) throw error;
				if (error.kind === "auth") return { ok: false, error: `${id}: ${error.message}` };
				if (error.kind !== "blocked") this.coolDown(error);
				if (request.threadId && this.affinity.get(request.threadId) === id) {
					this.affinity.delete(request.threadId);
				}
				failedOver.push(`${id} (${error.message})`);
			}
		}
		const cooling = eligible
			.map((id) => ({ id, until: this.coolingUntil(id) }))
			.filter((c) => c.until !== null)
			.map((c) => `${c.id} until ${new Date(c.until as number).toISOString()}`);
		return {
			ok: false,
			error:
				failedOver.length > 0
					? `every web search provider failed: ${failedOver.join("; ")}`
					: `no web search provider is available${cooling.length > 0 ? ` (cooling down: ${cooling.join(", ")})` : ""}`,
		};
	}
}
