/**
 * `models.dev` fallback-registry cache (R-MC5/R-MC6, 2026-11-21-model-catalog.md §5).
 *
 * `models.dev` is a GAP-FILLING metadata fallback (layer 3 of
 * `resolve-metadata.ts`): it fills fields unset by local config and live
 * provider discovery and NEVER grants model availability. This module owns the
 * snapshot's parse/index step and the fetch+disk-cache+ETag+offline lifecycle.
 *
 * Offline resilience (R-MC6): a fetch failure NEVER throws out of `refresh()`
 * and never blocks startup — the host falls back to its on-disk cache, or to an
 * empty index when no cache exists. The cache is LOCAL-ONLY: a plain JSON file
 * on disk, deliberately outside the synced `change_log` tables (R-MC5), because
 * it is public upstream metadata, not cluster state.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isRecord } from "../is-record";
import {
	aggregatorAliasNamespaces,
	aggregatorBedrockAliasKey,
	isBedrockStyleNamespace,
	modelsDevNamespaceFor,
	normalizeModelKey,
} from "./normalize";
import type { MetadataLayer, PricingTier, ResolvedReasoning } from "./resolve-metadata";

const DEFAULT_URL = "https://models.dev/api.json";
const DEFAULT_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h (R-MC5)

/**
 * Outcome of a `refresh()` call, for the caller to log (never thrown).
 * `stopped` means the cache was stopped before or during the run; a stopped run
 * never mutates the index, never persists, and never calls the result hook.
 */
export type RefreshStatus = "updated" | "not-modified" | "error" | "disabled" | "stopped";

/** Largest delay `setTimeout` accepts without overflowing to an immediate fire. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Shape of the on-disk cache file. */
interface CacheFile {
	etag: string | null;
	fetchedAtMs: number;
	payload: unknown;
}

function asFiniteNumber(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Parse a `models.dev` `cost.tiers[]` array into ascending-by-threshold
 * {@link PricingTier}s. Each tier carries its own four per-M
 * prices and a `tier: {type: "context", size: N}`; `size` becomes `threshold`.
 * Defensive: a non-array, a non-context tier type, or a tier with no finite size
 * is dropped rather than throwing, so one malformed tier never poisons the row.
 */
function parseContextTiers(raw: unknown): PricingTier[] {
	if (!Array.isArray(raw)) return [];
	const tiers: PricingTier[] = [];
	for (const t of raw) {
		if (!isRecord(t)) continue;
		const tierMeta = isRecord(t.tier) ? t.tier : undefined;
		if (tierMeta?.type !== "context") continue;
		const threshold = asFiniteNumber(tierMeta.size);
		if (threshold === undefined) continue;
		const tier: PricingTier = { threshold };
		const input = asFiniteNumber(t.input);
		if (input !== undefined) tier.input_per_m = input;
		const output = asFiniteNumber(t.output);
		if (output !== undefined) tier.output_per_m = output;
		const cacheRead = asFiniteNumber(t.cache_read);
		if (cacheRead !== undefined) tier.cache_read_per_m = cacheRead;
		const cacheWrite = asFiniteNumber(t.cache_write);
		if (cacheWrite !== undefined) tier.cache_write_5m_per_m = cacheWrite;
		tiers.push(tier);
	}
	tiers.sort((a, b) => a.threshold - b.threshold);
	return tiers;
}

/**
 * Parse a `models.dev` entry's `reasoning` boolean + `reasoning_options` array
 * into {@link ResolvedReasoning} (catalog §3.1). The published
 * shapes are `{type:"toggle"}`, `{type:"effort", values:string[]}`, and
 * `{type:"budget_tokens", min, max}`; only `toggle` and `effort` carry signal
 * a driver can act on structurally, so `budget_tokens` is noted (it still means
 * reasoning is supported) but contributes no field.
 *
 * Returns `undefined` only when the entry says NOTHING about reasoning — neither
 * the boolean nor the options array — so absence stays distinct from an explicit
 * `reasoning:false`. Defensive: a malformed options array is ignored rather than
 * throwing, so one bad row never poisons the index.
 */
function parseReasoningOptions(
	reasoning: unknown,
	rawOptions: unknown,
): ResolvedReasoning | undefined {
	const hasBool = typeof reasoning === "boolean";
	const options = Array.isArray(rawOptions) ? rawOptions : undefined;
	if (!hasBool && !options) return undefined;

	// `supported` is the boolean when present; otherwise the presence of any
	// reasoning option implies reasoning is supported.
	const supported = hasBool ? (reasoning as boolean) : true;
	const result: ResolvedReasoning = { supported };

	if (options) {
		for (const opt of options) {
			if (!isRecord(opt)) continue;
			if (opt.type === "toggle") {
				result.toggle = true;
			} else if (opt.type === "effort" && Array.isArray(opt.values)) {
				const values = opt.values.filter((v): v is string => typeof v === "string");
				if (values.length > 0) result.effort_values = values;
			}
			// `budget_tokens` carries no structural signal a driver acts on; it is
			// left out deliberately (its presence already set `supported`).
		}
	}
	return result;
}

/**
 * Parse one raw `models.dev` model entry into a gap-filling `MetadataLayer`.
 * Defensive: any shape mismatch yields `undefined` so one malformed row never
 * poisons the index. Documented payload shape (per model id):
 *   { limit?: { context?, output? },
 *     cost?: { input?, output?, cache_read?, cache_write? },
 *     modalities?: { input?: string[] },
 *     reasoning?: boolean,
 *     reasoning_options?: ({type:"toggle"} | {type:"effort", values:string[]} | {type:"budget_tokens", …})[],
 *     family?: string }
 */
function parseModelEntry(entry: unknown, modelId?: string): MetadataLayer | undefined {
	if (!isRecord(entry)) return undefined;

	const layer: MetadataLayer = {};
	const capabilities: NonNullable<MetadataLayer["capabilities"]> = {};
	const pricing: NonNullable<MetadataLayer["pricing"]> = {};

	const limit = isRecord(entry.limit) ? entry.limit : undefined;
	const maxContext = asFiniteNumber(limit?.context);
	const maxInput = asFiniteNumber(limit?.input);
	const maxOutput = asFiniteNumber(limit?.output);
	// Honour `limit.input` (catalog §3.1). When the registry reports
	// a separate input (prompt) budget, the real prompt room is `input`, not
	// `context` (which also counts output). Resolve `max_context` so the routing
	// truncation target `computeBaseTruncationTarget = max_context - max_output`
	// lands on the real prompt budget: `max_context = min(context, input + output)`.
	// When `limit.input` is absent, `max_context` stays `limit.context` unchanged.
	if (maxContext !== undefined) {
		if (maxInput !== undefined && maxOutput !== undefined) {
			capabilities.max_context = Math.min(maxContext, maxInput + maxOutput);
		} else {
			capabilities.max_context = maxContext;
		}
	}
	if (maxOutput !== undefined) layer.max_output_tokens = maxOutput;

	const modalitiesInput =
		isRecord(entry.modalities) && Array.isArray(entry.modalities.input)
			? (entry.modalities.input as unknown[])
			: undefined;
	if (modalitiesInput) {
		if (modalitiesInput.includes("image")) capabilities.vision = true;
	}

	const reasoning = parseReasoningOptions(entry.reasoning, entry.reasoning_options);
	if (reasoning) {
		capabilities.reasoning = reasoning;
		// Keep the legacy flat `extended_thinking` boolean in sync for consumers
		// that only read it; `reasoning.supported` is the authoritative field.
		capabilities.extended_thinking = reasoning.supported;
	}

	const cost = isRecord(entry.cost) ? entry.cost : undefined;
	const input = asFiniteNumber(cost?.input);
	if (input !== undefined) pricing.input_per_m = input;
	const output = asFiniteNumber(cost?.output);
	if (output !== undefined) pricing.output_per_m = output;
	const cacheRead = asFiniteNumber(cost?.cache_read);
	if (cacheRead !== undefined) pricing.cache_read_per_m = cacheRead;
	const cacheWrite = asFiniteNumber(cost?.cache_write);
	if (cacheWrite !== undefined) pricing.cache_write_5m_per_m = cacheWrite;

	// Context-based tiers. `cost.tiers[]` carries the
	// long-context rate(s); each tier has its own four prices and
	// `tier: {type: "context", size: N}`. A sibling `cost.context_over_200k` is
	// IGNORED: across every amazon-bedrock entry in the live snapshot that carries
	// both, `tiers[0]` is byte-identical to `context_over_200k` (0 of 785
	// mismatches) and `context_over_200k` never appears without `tiers`, so it is a
	// legacy duplicate of the single context tier, not an independent signal.
	const tiers = parseContextTiers(cost?.tiers);
	if (tiers.length > 0) pricing.tiers = tiers;

	if (Object.keys(capabilities).length > 0) layer.capabilities = capabilities;
	if (Object.keys(pricing).length > 0) layer.pricing = pricing;
	// `name` is the registry's user-facing display name (catalog §2.1 display-name
	// precedence: config > models.dev name > provider > provider model id).
	// Ignore placeholder entries that merely echo the raw model id verbatim
	// (no spaces) so a provider-published friendly name can fill in instead.
	if (
		typeof entry.name === "string" &&
		entry.name.length > 0 &&
		!(modelId !== undefined && entry.name === modelId && !entry.name.includes(" "))
	) {
		layer.display_name = entry.name;
	}

	// `family` groups related models (`claude-opus`, `gpt`); it seeds the
	// cluster's default model groups for prompt additions (#568).
	if (typeof entry.family === "string" && entry.family.trim().length > 0) {
		layer.family = entry.family.trim();
	}

	// A row with zero usable fields contributes nothing — drop it.
	return Object.keys(layer).length > 0 ? layer : undefined;
}

/**
 * Compose the provider-scoped index key: `${modelsDevNamespace}\u0000${canonicalKey}`.
 * The NUL separator cannot appear in a namespace or canonical key, so a scoped
 * key never collides with a bare cross-provider canonical key in the same map.
 */
function scopedKey(namespace: string, canonicalKey: string): string {
	return `${namespace}\u0000${canonicalKey}`;
}

/**
 * Compose the EXACT index key: `${namespace}\u0000exact\u0000${rawModelId}`. Keyed
 * by the namespace and the RAW provider model id verbatim (never normalized), so
 * two ids that share a canonical key but denote different priced profiles stay
 * distinct — e.g. Bedrock CRIS `global.anthropic.claude-haiku-5-5` (list price)
 * vs in-region `anthropic.claude-haiku-5-5` (list + 10%), which
 * `normalizeModelKey` collapses by stripping the region prefix.
 * The `exact` discriminator segment keeps this key space disjoint from both the
 * bare canonical keys and the scoped-canonical keys in the same map.
 */
function exactKey(namespace: string, rawModelId: string): string {
	return `${namespace}\u0000exact\u0000${rawModelId}`;
}

/**
 * Compose the AGGREGATOR-ALIAS index key: `\u0000bedrock-alias\u0000${bedrockKey}`.
 * The leading NUL keeps it disjoint from the bare canonical keys, the scoped keys
 * (which start with a namespace), and the exact keys. Only the Bedrock-style
 * step 4 of {@link lookupModelsDevScoped} reads this key space.
 */
function bedrockAliasKey(bedrockKey: string): string {
	return `\u0000bedrock-alias\u0000${bedrockKey}`;
}

/**
 * Reduce an aggregator row to the fields a Bedrock backend may borrow from it:
 * limits and capabilities. Pricing is dropped because aggregator prices are the
 * aggregator's own rate card, not Bedrock's (in-region profiles bill list + 10%).
 * The display name is dropped because aggregators prefix it with the vendor
 * (`Amazon: Ergo 1.0`). Returns `undefined` when nothing usable remains.
 */
function aliasLayerFrom(layer: MetadataLayer): MetadataLayer | undefined {
	const alias: MetadataLayer = {};
	if (layer.capabilities !== undefined) alias.capabilities = layer.capabilities;
	if (layer.max_output_tokens !== undefined) alias.max_output_tokens = layer.max_output_tokens;
	return Object.keys(alias).length > 0 ? alias : undefined;
}

/**
 * Index a raw `models.dev` api.json payload into a `Map<canonicalKey,
 * MetadataLayer>`. The payload is an object keyed by provider namespace, each
 * with a `.models` map keyed by provider model id. Keys are canonicalized with
 * `normalizeModelKey` (the SAME rule set used for grouping, §5.2) so a later
 * lookup under any region/vendor variant resolves to the same entry. Tolerant
 * of a wholly malformed payload (returns an empty map, never throws).
 */
export function indexModelsDevSnapshot(raw: unknown): Map<string, MetadataLayer> {
	const index = new Map<string, MetadataLayer>();
	if (!isRecord(raw)) return index;

	for (const [providerNamespace, providerEntry] of Object.entries(raw)) {
		if (!isRecord(providerEntry)) continue;
		const models = isRecord(providerEntry.models) ? providerEntry.models : undefined;
		if (!models) continue;
		for (const [modelId, modelEntry] of Object.entries(models)) {
			const layer = parseModelEntry(modelEntry, modelId);
			if (!layer) continue;
			const { key } = normalizeModelKey(providerNamespace, modelId);
			// First writer wins per canonical key: the registry is upstream-dedup'd
			// per provider; a cross-provider canonical collision keeps the first.
			if (!index.has(key)) index.set(key, layer);
			// Also index under the provider-scoped key so `lookupModelsDevScoped`
			// can prefer this provider's own entry over whichever
			// provider happened to win the cross-provider canonical slot. First
			// writer wins within a namespace too (models.dev is per-provider
			// dedup'd, so collisions here are vanishingly rare).
			const sk = scopedKey(providerNamespace, key);
			if (!index.has(sk)) index.set(sk, layer);
			// And index under the EXACT raw model id so two ids that
			// share a canonical key but denote differently-priced profiles stay
			// distinct. `normalizeModelKey` strips the region prefix, collapsing a
			// Bedrock CRIS `global.<vendor>.<model>` (list price) and its in-region
			// `<vendor>.<model>` sibling (list + 10%) onto one scoped/canonical key;
			// the raw-id index keeps each priced row addressable so a backend prices
			// the id it actually calls. models.dev keys models uniquely within a
			// namespace, so a collision here cannot happen (but keep first-writer for
			// symmetry with the other two maps).
			const ek = exactKey(providerNamespace, modelId);
			if (!index.has(ek)) index.set(ek, layer);
		}
	}

	// Aggregator alias pass (#372), run only after every primary row is indexed so
	// it can never take a canonical, scoped, or exact slot. A launch-day Bedrock
	// model can reach openrouter/vercel/kilo as `<vendor>/<model>` before
	// amazon-bedrock lists it. Key those rows under the Bedrock family key in a
	// separate key space that only Bedrock-style lookups read. Namespaces are
	// visited in fixed precedence order, first writer wins.
	for (const namespace of aggregatorAliasNamespaces()) {
		const providerEntry = raw[namespace];
		if (!isRecord(providerEntry) || !isRecord(providerEntry.models)) continue;
		for (const [modelId, modelEntry] of Object.entries(providerEntry.models)) {
			const aliasKey = aggregatorBedrockAliasKey(namespace, modelId);
			if (aliasKey === undefined) continue;
			const k = bedrockAliasKey(aliasKey);
			if (index.has(k)) continue;
			const layer = parseModelEntry(modelEntry, modelId);
			const alias = layer && aliasLayerFrom(layer);
			if (alias) index.set(k, alias);
		}
	}
	return index;
}

/**
 * Look up a backend's gap-filling metadata in an indexed snapshot, normalizing
 * `(provider, providerModelId)` to the canonical key. Returns `undefined` when
 * the model is absent (brand-new release, private fine-tune, custom local
 * model) — resolution still succeeds from config + provider discovery (§5.2).
 */
export function lookupModelsDev(
	index: ReadonlyMap<string, MetadataLayer>,
	provider: string,
	providerModelId: string,
): MetadataLayer | undefined {
	const { key } = normalizeModelKey(provider, providerModelId);
	return index.get(key);
}

/**
 * Provider-scoped lookup (catalog §5.2). Resolves in four
 * steps, most specific first:
 *   1. EXACT `(namespace, raw model id)`: the row for the exact
 *      provider model id the backend calls. Distinguishes differently-priced
 *      profiles that share a canonical key — a Bedrock CRIS `global.` profile
 *      (list price) vs its in-region sibling (list + 10%), which
 *      `normalizeModelKey` collapses by stripping the region prefix.
 *   2. SCOPED canonical: the backend's OWN `models.dev` provider
 *      namespace, before the cross-provider index. The canonical index is
 *      first-writer-wins across all 324 providers, so a model id that collides
 *      across providers (e.g. `grok-4.7` on both xAI and github-copilot)
 *      otherwise resolves to another provider's row.
 *   3. CROSS-PROVIDER canonical: the bare canonical index, when the provider has
 *      no mapped namespace or the model is absent from steps 1 and 2.
 *   4. AGGREGATOR ALIAS, Bedrock-style providers only (#372): an
 *      openrouter/vercel/kilo `<vendor>/<model>` row keyed under the Bedrock
 *      family key, carrying limits and capabilities but no pricing. It fills a
 *      launch-day model's `max_context` before amazon-bedrock lists it. Every
 *      other provider stops at step 3, so the aliases cannot change an
 *      `openai-compatible` or direct-vendor lookup.
 *
 * The canonical grouping key is unchanged — scoping, exact indexing, and
 * aliasing affect ONLY which `models.dev` metadata row fills gaps, never
 * logical-model pooling.
 */
export function lookupModelsDevScoped(
	index: ReadonlyMap<string, MetadataLayer>,
	provider: string,
	providerModelId: string,
	/**
	 * Runtime-only provider-callable id (a Bedrock inference-profile id such as
	 * `global.amazon.ergo-1.0`). When set, its exact row in the backend's own
	 * namespace is probed before step 1; a miss falls through to the unchanged
	 * bare-id chain. Never affects the canonical grouping key.
	 */
	callableId?: string,
): MetadataLayer | undefined {
	const namespace = modelsDevNamespaceFor(provider);
	const { key } = normalizeModelKey(provider, providerModelId);
	if (namespace !== undefined) {
		// 0. Exact callable-id row (the profile the backend actually calls).
		const callable = callableId?.trim();
		if (callable && callable !== providerModelId.trim()) {
			const hit = index.get(exactKey(namespace, callable));
			if (hit !== undefined) return hit;
		}
		// 1. Exact raw-id row (keeps regional/global/in-region profiles distinct).
		const exact = index.get(exactKey(namespace, providerModelId.trim()));
		if (exact !== undefined) return exact;
		// 2. Scoped canonical (own-provider entry over a cross-provider collision).
		const scoped = index.get(scopedKey(namespace, key));
		if (scoped !== undefined) return scoped;
	}
	// 3. Cross-provider canonical fallback.
	const canonical = index.get(key);
	if (canonical !== undefined) return canonical;
	// 4. Aggregator alias, Bedrock-style providers only.
	if (isBedrockStyleNamespace(provider)) return index.get(bedrockAliasKey(key));
	return undefined;
}

export interface ModelsDevCacheOptions {
	/** Absolute path to the on-disk cache file; null keeps the snapshot in memory only. */
	cachePath: string | null;
	/** Registry URL (default `https://models.dev/api.json`). */
	url?: string;
	/** When false, no network fetch happens (air-gapped); default true. */
	enabled?: boolean;
	/**
	 * Periodic refresh cadence in ms (default 24h, R-MC5). Read only by
	 * {@link ModelsDevCache.start}; a non-positive or non-finite value disables the
	 * periodic timer (explicit `refresh()` calls still work).
	 */
	refreshIntervalMs?: number;
	/** Injectable fetch for tests; default `globalThis.fetch`. */
	fetchImpl?: typeof globalThis.fetch;
}

/** Options for {@link ModelsDevCache.start}. */
export interface ModelsDevScheduleOptions {
	/**
	 * Called once per completed refresh run from ANY trigger (periodic, startup,
	 * manual), inside the serialized section: the next run does not start until
	 * the returned promise settles, so a catalog re-resolve + gate + advertise
	 * never overlaps a second refresh. Not called for `stopped` runs. A throw or
	 * rejection is swallowed (the hook owns its own logging) and does not change
	 * the run's status.
	 */
	onResult?: (status: RefreshStatus) => unknown;
	/**
	 * Delay before the first periodic tick. Default: the time left until the
	 * loaded snapshot is `refreshIntervalMs` old, or 0 when no snapshot was
	 * loaded.
	 */
	initialDelayMs?: number;
}

/**
 * Manages the on-disk `models.dev` snapshot: load from disk, conditional ETag
 * refresh, and the in-memory canonical index. All failures are swallowed into a
 * `RefreshStatus` so the daemon start path never blocks on the registry.
 *
 * Refresh runs are SERIALIZED: at most one fetch (plus its result hook) is in
 * flight. A `refresh()` that arrives mid-run joins ONE queued follow-up run that
 * starts after the current run settles, so a manual trigger always observes a
 * fetch that began after it was requested, and any number of concurrent
 * callers cost at most one extra fetch. A periodic tick that lands mid-run is
 * skipped, since the run's completion re-arms the timer. `stop()` cancels the
 * timer and the queued run, aborts the in-flight fetch, and resolves once the
 * in-flight run (including a hook already executing) has settled.
 */
export class ModelsDevCache {
	private readonly cachePath: string | null;
	private readonly url: string;
	private readonly enabled: boolean;
	private readonly refreshIntervalMs: number;
	private readonly fetchImpl: typeof globalThis.fetch;

	private etag: string | null = null;
	private fetchedAtMs: number | null = null;
	private index: Map<string, MetadataLayer> = new Map();

	private inFlight: Promise<{ status: RefreshStatus; hookResult: unknown }> | null = null;
	private queued: Promise<{ status: RefreshStatus; hookResult: unknown }> | null = null;
	private readonly statusByRun = new WeakMap<
		Promise<{ status: RefreshStatus; hookResult: unknown }>,
		Promise<RefreshStatus>
	>();
	private abortController: AbortController | null = null;
	private stopped = false;
	private scheduled = false;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private onResult: ModelsDevScheduleOptions["onResult"];

	constructor(opts: ModelsDevCacheOptions) {
		this.cachePath = opts.cachePath;
		this.url = opts.url ?? DEFAULT_URL;
		this.enabled = opts.enabled ?? true;
		this.refreshIntervalMs = opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
		this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
	}

	/** Current in-memory canonical index. */
	getIndex(): ReadonlyMap<string, MetadataLayer> {
		return this.index;
	}

	/** Wall-clock ms of the snapshot currently held, or null when none was ever loaded or fetched. */
	getFetchedAtMs(): number | null {
		return this.fetchedAtMs;
	}

	/** True while a refresh run (fetch or result hook) is executing. */
	isRefreshing(): boolean {
		return this.inFlight !== null;
	}

	/**
	 * Read the on-disk cache (if present) into the in-memory index + ETag. Never
	 * throws: a missing or corrupt cache leaves the index empty (R-MC6).
	 */
	async load(): Promise<void> {
		if (this.cachePath === null || !existsSync(this.cachePath)) return;
		try {
			const parsed = JSON.parse(readFileSync(this.cachePath, "utf8")) as CacheFile;
			this.etag = typeof parsed.etag === "string" ? parsed.etag : null;
			this.fetchedAtMs =
				typeof parsed.fetchedAtMs === "number" && Number.isFinite(parsed.fetchedAtMs)
					? parsed.fetchedAtMs
					: null;
			this.index = indexModelsDevSnapshot(parsed.payload);
		} catch {
			// Corrupt cache file — proceed with an empty index.
			this.index = new Map();
		}
	}

	/**
	 * Conditionally refresh from the registry. Sends `If-None-Match` when an ETag
	 * is held. On 200 → re-index + persist; on 304 → keep; on any failure →
	 * keep + report. Resolves a `RefreshStatus`, NEVER rejects (R-MC6).
	 *
	 * Serialized (see the class doc): a call during an in-flight run resolves
	 * with the queued follow-up run's status. The follow-up uses the `nowMs` of
	 * the first caller that queued it. After `stop()` this resolves `stopped`
	 * without fetching.
	 */
	refresh(nowMs?: number): Promise<RefreshStatus> {
		const run = this.refreshRun(nowMs);
		// Callers that join one run share one status promise.
		let status = this.statusByRun.get(run);
		if (!status) {
			status = run.then((r) => r.status);
			this.statusByRun.set(run, status);
		}
		return status;
	}

	/**
	 * {@link refresh}, plus the value the result hook returned for THE run this
	 * call joined (`undefined` when no hook ran, the hook threw, or the run was
	 * `stopped`). Concurrent callers that join one queued run share its result,
	 * so a caller can learn what that run's hook did without racing other runs.
	 */
	refreshRun(nowMs?: number): Promise<{ status: RefreshStatus; hookResult: unknown }> {
		if (this.stopped) return Promise.resolve({ status: "stopped", hookResult: undefined });
		const current = this.inFlight;
		if (current === null) return this.startRun(nowMs);
		if (this.queued === null) {
			const queued: Promise<{ status: RefreshStatus; hookResult: unknown }> = current.then(() => {
				if (this.queued === queued) this.queued = null;
				return this.stopped
					? { status: "stopped" as const, hookResult: undefined }
					: this.startRun(nowMs);
			});
			this.queued = queued;
		}
		return this.queued;
	}

	/**
	 * Arm the periodic refresh timer and register the per-run result hook. The
	 * timer is `unref`'d so it never holds the process open. Idempotent while
	 * running. Throws after `stop()`, because a stopped cache cannot be restarted.
	 * The startup refresh is NOT issued here: call `refresh()` for it, so the
	 * caller keeps a promise it can await or hand to teardown.
	 */
	start(opts: ModelsDevScheduleOptions = {}): void {
		if (this.stopped) throw new Error("ModelsDevCache.start() after stop()");
		this.onResult = opts.onResult;
		if (this.scheduled) return;
		this.scheduled = true;
		const delay =
			opts.initialDelayMs ??
			(this.fetchedAtMs === null
				? 0
				: Math.max(0, this.fetchedAtMs + this.refreshIntervalMs - Date.now()));
		if (this.inFlight === null) this.armTimer(delay);
		// Otherwise the in-flight run's completion arms the timer.
	}

	/**
	 * Stop the cache for teardown: cancel the periodic timer and any queued run,
	 * abort an in-flight fetch, and resolve once the in-flight run has settled
	 * (a result hook already executing is awaited, never interrupted). Later
	 * `refresh()` calls resolve `stopped`. Idempotent; never rejects.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.scheduled = false;
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.abortController?.abort();
		await Promise.allSettled([this.inFlight, this.queued]);
	}

	private armTimer(delayMs: number): void {
		if (!this.scheduled || this.stopped) return;
		if (!Number.isFinite(this.refreshIntervalMs) || this.refreshIntervalMs <= 0) return;
		if (this.timer !== null) clearTimeout(this.timer);
		const timer = setTimeout(
			() => {
				this.timer = null;
				// A tick that lands mid-run is skipped; that run re-arms on completion.
				if (this.inFlight === null) void this.refresh();
			},
			Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS),
		);
		(timer as { unref?: () => void }).unref?.();
		this.timer = timer;
	}

	private startRun(
		nowMs: number | undefined,
	): Promise<{ status: RefreshStatus; hookResult: unknown }> {
		const run = this.runOnce(nowMs).finally(() => {
			if (this.inFlight === run) this.inFlight = null;
			// Every completed run, whatever triggered it, restarts the periodic clock.
			this.armTimer(this.refreshIntervalMs);
		});
		this.inFlight = run;
		return run;
	}

	private async runOnce(
		nowMs: number | undefined,
	): Promise<{ status: RefreshStatus; hookResult: unknown }> {
		const status = await this.fetchOnce(nowMs ?? Date.now());
		if (status === "stopped" || this.stopped) return { status: "stopped", hookResult: undefined };
		const hook = this.onResult;
		let hookResult: unknown;
		if (hook) {
			try {
				hookResult = await hook(status);
			} catch {
				// The hook owns its logging; a failure never changes the run status.
			}
		}
		return { status, hookResult };
	}

	private async fetchOnce(nowMs: number): Promise<RefreshStatus> {
		if (!this.enabled) return "disabled";
		const controller = new AbortController();
		this.abortController = controller;
		try {
			const headers: Record<string, string> = { accept: "application/json" };
			if (this.etag) headers["if-none-match"] = this.etag;
			const res = await this.fetchImpl(this.url, { headers, signal: controller.signal });
			if (this.stopped) return "stopped";
			if (res.status === 304) return "not-modified";
			if (!res.ok) return "error";
			const payload = (await res.json()) as unknown;
			// A stop() that lands while the body streams must not publish the snapshot.
			if (this.stopped) return "stopped";
			const etag = res.headers.get("etag");
			this.index = indexModelsDevSnapshot(payload);
			this.etag = etag;
			this.fetchedAtMs = nowMs;
			this.persist(payload);
			return "updated";
		} catch {
			// Transport/parse failure — keep the prior index, surface status.
			return this.stopped ? "stopped" : "error";
		} finally {
			if (this.abortController === controller) this.abortController = null;
		}
	}

	/** Write the snapshot + ETag to disk. Swallows IO errors (local-only cache). */
	private persist(payload: unknown): void {
		if (this.cachePath === null) return;
		try {
			mkdirSync(dirname(this.cachePath), { recursive: true });
			const file: CacheFile = {
				etag: this.etag,
				fetchedAtMs: this.fetchedAtMs ?? Date.now(),
				payload,
			};
			writeFileSync(this.cachePath, JSON.stringify(file));
		} catch {
			// A non-writable cache path degrades to in-memory-only; never fatal.
		}
	}
}
