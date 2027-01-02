import { z } from "zod";
import {
	type BuiltinMcpServerEntry,
	isBuiltinMcpServerName,
	reservedMcpServerNameMessage,
} from "./builtin-mcp.js";
import { durationMsSchema, durationStringSchema } from "./durations.js";

// Config schemas use Zod strict mode throughout so unknown keys fail parse
// with the exact offending key name instead of being silently stripped.
// Treat every config file as a closed schema. Nested objects get `.strict()`
// too; `.refine(...)` chains compose cleanly after strict validation.

// Allowlist Config
export const userEntrySchema = z
	.object({
		display_name: z.string().min(1),
		platforms: z.record(z.string(), z.string()).optional(),
		discord_id: z
			.string()
			.optional()
			.refine((v) => v === undefined, {
				message: "discord_id is no longer supported — use platforms.discord instead",
			}),
	})
	.strict()
	.superRefine((entry, ctx) => {
		const telegramId = entry.platforms?.telegram;
		if (telegramId !== undefined && !/^\d+$/.test(telegramId)) {
			ctx.addIssue({
				code: "custom",
				path: ["platforms", "telegram"],
				message: "platforms.telegram must be a numeric Telegram user ID (not an @username)",
			});
		}
	})
	.transform(({ discord_id: _legacy, ...rest }) => rest);

export const allowlistSchema = z
	.object({
		default_web_user: z.string().min(1),
		users: z.record(z.string(), userEntrySchema).refine((users) => Object.keys(users).length > 0, {
			message: "At least one user must be defined",
		}),
	})
	.strict()
	.refine((data) => data.default_web_user in data.users, {
		message: "default_web_user must reference a user defined in users",
	});

export type AllowlistConfig = z.infer<typeof allowlistSchema>;

// Model Backends Config
const backendCapabilitiesOverrideSchema = z
	.object({
		streaming: z.boolean(),
		tool_use: z.boolean(),
		system_prompt: z.boolean(),
		prompt_caching: z.boolean(),
		vision: z.boolean(),
		max_context: z.number().int().positive(),
	})
	.partial()
	.strict();

// Extended-thinking / reasoning config.
//
// Two shapes are supported, matching the two generations of the
// Anthropic API:
//
//  1. Legacy (Opus 4.6 and older) — `{type: "enabled", budget_tokens: N}`
//     tells the model exactly how many tokens to spend on thinking.
//     `budget_tokens` was removed on Opus 4.7 (400 if sent).
//
//  2. Adaptive (Opus 4.6+, required on 4.7) — `{type: "adaptive"}` lets the
//     model decide how much to think. Depth is controlled by the
//     top-level `effort` field on the backend, not here. The optional
//     `display` field opts into visible reasoning text on Opus 4.7,
//     where the default is `"omitted"` (thinking blocks stream with
//     empty text).
//
// The boolean-true shorthand preserves backward compatibility with the
// earliest schema shape. Consumed by ModelRouter.getThinkingConfig().
const thinkingConfigSchema = z.union([
	z.literal(true),
	z
		.object({
			type: z.enum(["enabled", "adaptive", "tool"]).optional(),
			budget_tokens: z.number().int().positive().optional(),
			display: z.enum(["omitted", "summarized"]).optional(),
		})
		.strict()
		.superRefine((value, ctx) => {
			if (value.type === "adaptive" && value.budget_tokens !== undefined) {
				ctx.addIssue({ code: "custom", message: "adaptive thinking cannot set budget_tokens" });
			}
			if (value.type === "enabled" && value.display !== undefined) {
				ctx.addIssue({ code: "custom", message: "enabled thinking cannot set display" });
			}
			if (
				value.type === "tool" &&
				(value.budget_tokens !== undefined || value.display !== undefined)
			) {
				ctx.addIssue({
					code: "custom",
					message: "tool thinking cannot set budget_tokens or display",
				});
			}
		}),
]);

// `effort` is a top-level output_config knob on the Claude API. It
// replaces `budget_tokens` as the depth control on Opus 4.7 and is
// recommended alongside adaptive thinking on Opus 4.6. FREE-FORM: the accepted
// vocabulary is provider-specific and validated per-driver, not by the schema.
// The canonical Anthropic/Bedrock-Converse set is low | medium | high | xhigh |
// max (`xhigh` recommended for coding/agentic work; `max` Opus-tier only), but
// other providers (e.g. umans) advertise their own `reasoning.levels` — so the
// schema only requires a non-empty string and leaves validation to the driver.
const effortSchema = z.string().min(1);

// Cache-Warming Config — opt-in periodic "warm poke" that keeps the LLM prompt
// cache hot on active threads so the next real message lands on a cache-read
// rather than a cache-write (issue #10). Disabled by default. Lives as an
// optional per-backend `cache_warming` block on each entry in
// model_backends.json, co-located with that backend's `cache_ttl` and cache
// pricing — the signals its economics depend on. The whole feature is
// per-backend (rather than a global `enabled` switch plus a per-backend cap)
// so the decision to warm at all sits at the same altitude as the parameter
// that decides whether warming is economical.
//
// Economics: a poke costs ~one cache-read of the prefix; a caught cold arrival
// saves ~one cache-write. Break-even varies dramatically by provider — it
// scales with the cache-write/cache-read price ratio — so the per-backend
// `max_pokes` is the load-bearing economic control. It
// bounds the loss on threads that go quiet after their last real message.
//
// The just-in-time poke window is NOT configured: it is derived per-thread from
// that thread's backend `cache_ttl` (a poke fires only when the cache would
// otherwise lapse before the next scan). A single global cadence knob cannot be
// correct for a cluster whose backends have different TTLs (e.g. 5m vs 1h).
export const DEFAULT_WARM_POKE_ACTIVE_WINDOW_MS = 24 * 60 * 60_000; // 24h
export const DEFAULT_WARM_POKE_MAX_PER_PERIOD = 3;
// Driver scan period. Must be < the smallest supported cache TTL (5m) so the
// derived just-in-time window (ttl − scan) stays positive. This is a mechanical
// knob (how often to look), not an economic one, so it is a constant.
export const WARM_POKE_SCAN_INTERVAL_MS = 2 * 60_000; // 2m

export const cacheWarmingConfigSchema = z
	.object({
		enabled: z.boolean().default(false),
		// Cap on warm pokes per thread since its last real activity. The
		// load-bearing economic control: break-even varies dramatically by
		// provider (it scales with the cache-write/cache-read price ratio), so a
		// 5m backend with cheap cache-reads tolerates many more pokes per caught
		// arrival than a 1h backend with expensive writes. Absent →
		// DEFAULT_WARM_POKE_MAX_PER_PERIOD. 0 → never warm threads on this
		// backend (a clean opt-out even with `enabled: true`).
		max_pokes: z.number().int().min(0).default(DEFAULT_WARM_POKE_MAX_PER_PERIOD),
	})
	.strict();

export type CacheWarmingConfig = z.infer<typeof cacheWarmingConfigSchema>;

// Top-level operator-preference defaults (2026-11-21-model-catalog.md §3,
// requirement 3). A value here is applied to every backend that does NOT set
// the same field itself; a per-backend value always wins. This exists so an
// operator states a cluster-wide preference once rather than copying it onto
// each entry (the minimal-configuration goal), while leaving derivation from
// catalog reasoning metadata (§3.1) to fill backends that set neither.
//
//   - `effort` — the output-config depth knob. The accepted vocabulary is
//     provider-specific (validated per-driver, like the per-backend field); a
//     default a given model does not list is clamped to the nearest listed
//     value or dropped by the driver's own effort resolution, never sent raw.
//   - `cache_ttl` — the prompt-cache lifetime hint, same shape as the
//     per-backend `cache_ttl`.
//   - `thinking` is intentionally NOT accepted here: the `thinking` shapes are
//     provider-specific (adaptive is Anthropic-only; a generic `{type:"enabled"}`
//     would be wrong for a model that only supports effort or a toggle), so a
//     single cluster-wide `thinking` default is not meaningfully generic. A
//     backend with no `thinking` has it DERIVED from resolved reasoning metadata
//     (§3.1) instead, which is model-specific by construction.
const modelDefaultsSchema = z
	.object({
		effort: effortSchema.optional(),
		cache_ttl: durationStringSchema().optional(),
	})
	.strict();

// Per-model request-control + operator-fact overrides for a self-configuring
// NAMESPACE entry (requirement 5) — provider-agnostic across every namespace
// provider (`github-copilot`, `bedrock`, `bedrock-mantle`, `umans`). A namespace
// entry cannot carry a single `thinking` / `effort` / `cache_ttl` / price because
// it expands into many backends; this map keys those per-backend values by the
// provider model id so an operator pins ONE model's controls WITHOUT listing
// every model. Authoritative catalog fields that a provider API or `models.dev`
// publishes (modality, provider-published context/output limits) are still never
// set on the namespace entry itself — but a model_overrides VALUE legitimately
// carries per-model operator facts the control plane does NOT publish:
// `context_window` / `max_output_tokens` operator caps, cache-write prices, a
// tiered `price` callback (JS config only), and a `prompt_caching` capability
// override. Keys are the bare foundation model id OR the resolved
// inference-profile id (both resolve the same expanded backend); the override is
// matched against each on expansion.
const modelOverrideSchema = z
	.object({
		thinking: thinkingConfigSchema.optional(),
		effort: effortSchema.optional(),
		cache_ttl: durationStringSchema().optional(),
		logical_model: z.string().optional(),
		max_output_tokens: z.number().int().positive().optional(),
		context_window: z.number().int().positive().optional(),
		system_prompt_suffix: z.string().optional(),
		// Per-M price overrides (operator facts: a reseller's own rates the control
		// plane does not publish). Same semantics as the top-level per-backend price
		// fields; `price` is a JS-config-only turn callback (see model_backends.js).
		price_per_m_input: z.number().min(0).optional(),
		price_per_m_output: z.number().min(0).optional(),
		price_per_m_cache_write: z.number().min(0).optional(),
		price_per_m_cache_write_1h: z.number().min(0).optional(),
		price_per_m_cache_read: z.number().min(0).optional(),
		// Operator capability override — e.g. force `prompt_caching: false` on a
		// model whose provider advertises caching but whose live endpoint rejects it.
		prompt_caching: z.boolean().optional(),
		// Operator vision override — pins image-input capability for one expanded
		// model when discovery publishes no modality list or the published list is
		// wrong. Absent → discovery / models.dev decide.
		vision: z.boolean().optional(),
		// Per-model `price(turn)` callback — the per-model analogue of the top-level
		// per-backend `price`. JS-config only: QuickJS-serialized JSON config cannot
		// carry a function, so on a `.json` config this key is simply never present.
		// The loader compiles it into the hardened pricing registry (keyed by the
		// expanded `${backendId}-${providerModelId}`) exactly as it does the
		// top-level `price`; it is NOT copied through `toRouterConfig` (invariant
		// #17 does not apply — pricing never reaches the router/driver). We accept
		// any function here and defer arity/return validation to the pricing VM,
		// mirroring the top-level per-backend `price` which the schema also leaves
		// to the loader.
		price: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function").optional(),
	})
	.strict();

export type ModelOverride = z.infer<typeof modelOverrideSchema>;
/**
 * Fields an `antigravity` entry never reads: the harness signs in with the
 * vault-sealed Antigravity login and owns its endpoint, and an entry names one
 * concrete model, so it has no namespace overrides.
 */
const ANTIGRAVITY_UNSUPPORTED_FIELDS = [
	"api_key",
	"base_url",
	"token_store_path",
	"provider_mode",
	"region",
	"profile",
	"cross_region",
	"additional_headers",
	"model_overrides",
] as const;

// umans case + UmansDriver readiness. There is no `tier` field: within-model
// priority is the synced model_routing_rules.route_order and cross-model
// selection is cluster roles + fallback lists (2026-11-21-model-routing.md
// R-RT3). Strict mode rejects a backend still declaring `tier`.
const modelBackendSchema = z
	.object({
		id: z.string().min(1),
		provider: z.enum([
			"bedrock",
			"bedrock-mantle",
			"anthropic",
			"openai-compatible",
			"cerebras",
			"zai",
			"opencode-go",
			"umans",
			"chatgpt-oauth",
			"github-copilot",
			// #1085: external turns through the Antigravity harness. One concrete
			// `model` per entry; sign-in is the cluster's vault login, so no
			// credential or endpoint field applies (see the refinement below).
			"antigravity",
		]),
		// `model` is OPTIONAL on every provider. Omitting `model` turns the entry
		// into a self-configuring NAMESPACE that discovers its lineup at runtime
		// and expands into one backend per model (2026-11-21-model-catalog.md
		// §2.1). `umans` is always a namespace and rejects `model`; the other
		// providers accept either a concrete `model` or an omitted `model`
		// namespace. The object-level refinements below enforce that namespace
		// entries do not set top-level authoritative fields (use `model_overrides`).
		model: z.string().min(1).optional(),
		provider_mode: z.enum(["anthropic", "openai_responses"]).optional(),
		base_url: z.string().url().optional(),
		api_key: z.string().optional(),
		// OAuth token JSON (chatgpt-oauth / github-copilot). Relative paths resolve against configDir;
		// absent => <configDir>/chatgpt-auth.json or <configDir>/copilot-auth.json.
		token_store_path: z.string().optional(),
		region: z.string().optional(),
		profile: z.string().optional(),
		// Preferred cross-region inference-profile scope for a self-configuring
		// `bedrock` / `bedrock-mantle` namespace entry (`global` | `us` | `eu` | …).
		// Default `global` (operator decision, 2026-11-23). Ignored on a concrete
		// (model-bearing) entry. Threaded to the router via `toRouterConfig`.
		cross_region: z.string().optional(),
		context_window: z.number().int().positive().optional(),
		// Operator-declared logical model id (slice 6, R-MC8, 2026-11-21-model-catalog.md
		// §6.1 step 2). Groups this backend under a cluster logical model when no
		// higher-precedence synced `model_aliases` override exists. Omitted → the
		// backend's logical model is resolved by structural normalization (§6.1 step 3)
		// or stays unassigned.
		logical_model: z.string().optional(),
		// Per-M prices are OPTIONAL overrides, not schema defaults. An absent field
		// means "no operator override — fall through to provider/models.dev pricing"
		// (2026-11-21-model-catalog.md §3); a `.default(0)` would make a deliberate
		// operator-pinned 0 (free local model) indistinguishable from "unset", so the
		// catalog precedence could never tell an override from a gap. See
		// resolveTurnCost (packages/agent/src/turn-pricing.ts).
		price_per_m_input: z.number().min(0).optional(),
		price_per_m_output: z.number().min(0).optional(),
		price_per_m_cache_write: z.number().min(0).optional(),
		// Per-M price for the 1h-TTL cache-write subset. Falls back to
		// price_per_m_cache_write when unset; the remaining (5m) cache writes always
		// price at price_per_m_cache_write. See calculateTurnCost.
		price_per_m_cache_write_1h: z.number().min(0).optional(),
		price_per_m_cache_read: z.number().min(0).optional(),
		capabilities: backendCapabilitiesOverrideSchema.optional(),
		thinking: thinkingConfigSchema.optional(),
		effort: effortSchema.optional(),
		// Per-backend cap on `maxOutputTokens` forwarded to the provider.
		// Some Bedrock models reject an explicit maxTokens above their ceiling
		// with "max_tokens exceeds model limit of N" — e.g. Nova Pro caps at 10_000.
		// The agent-loop takes `min(max_output_tokens, configuredMax)` at call
		// time, and when neither is set, omits max_tokens entirely so the
		// provider uses its own default.
		max_output_tokens: z.number().int().positive().optional(),
		system_prompt_suffix: z.string().optional(),
		// Prompt cache TTL hint forwarded to the provider's cache breakpoint.
		// Bedrock supports "5m" (default) and "1h" (extended, only for Claude
		// Opus 4.5+, Sonnet 4.5+, Haiku 4.5+). Anthropic native API supports
		// both via `cache_control: { ttl }`. Setting "1h" on a model that
		// doesn't support extended TTL is silently ignored by the provider
		// and falls back to the default 5m behavior.
		cache_ttl: durationStringSchema().optional(),
		// Per-backend opt-in cache-warming (issue #10). When present with
		// `enabled: true`, the warm-poke driver keeps this backend's threads'
		// prompt cache hot so the next real message lands on a cache-read. The
		// whole feature lives per-backend because both the decision to warm and
		// the poke-count economics depend on this backend's cache pricing + TTL.
		// Absent → this backend is never warmed. See `cacheWarmingConfigSchema`.
		cache_warming: cacheWarmingConfigSchema.optional(),
		// Per-backend connect / time-to-first-byte deadline (ms). When set, the
		// logger-backed fetch owns an AbortController that aborts the request if
		// response headers do not arrive within this window, surfacing a
		// self-identifying error instead of the opaque transport `TimeoutError`
		// ("The operation timed out."). Headers-scoped: cleared the instant
		// `fetch()` resolves, so a slow-but-progressing stream is governed by the
		// agent-loop silence timeout, not this deadline. A local concern applied
		// on whichever host runs the fetch — NOT forwarded over the relay, so a
		// spoke uses its own deadline rather than honoring a hub-set one. Absent /
		// `<= 0` → no deadline (pure passthrough). See `createLoggingFetch`.
		connect_timeout_ms: durationMsSchema().optional(),
		// Arbitrary custom HTTP headers added to every request this backend
		// sends to its upstream endpoint. A flat key-value map, layered on top
		// of the provider's own headers (the `api_key`-derived `Authorization`
		// is applied first, so a header set here cannot silently clobber auth
		// unless it names `Authorization` itself). Currently consumed by the
		// OpenAI-compatible-shim providers (`openai-compatible`, `cerebras`,
		// `zai`) — their shared driver threads these through to the AI SDK's
		// `headers` option. A host-local concern applied on
		// whichever host runs the fetch, NOT forwarded over the relay, so a
		// spoke uses its own headers rather than honoring a hub-set set (mirrors
		// `connect_timeout_ms`). Absent → no extra headers.
		additional_headers: z.record(z.string(), z.string()).optional(),
		// Per-model request-control + operator-fact overrides for a self-configuring
		// NAMESPACE entry (no `model`), provider-agnostic across every namespace
		// provider (`github-copilot`, `bedrock`, `bedrock-mantle`, `umans`). Keyed by
		// provider model id (the bare foundation-model id OR the resolved
		// inference-profile id): each value pins just that expanded backend's request
		// controls + operator facts WITHOUT listing every model (requirement 5).
		// Ignored on a single-model entry (which sets the controls directly). See
		// `modelOverrideSchema`.
		model_overrides: z.record(z.string(), modelOverrideSchema).optional(),
	})
	.strict()
	.superRefine((backend, ctx) => {
		if (typeof backend.thinking !== "object" || backend.thinking?.type !== "tool") return;
		if (backend.effort !== undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["effort"],
				message: "tool thinking cannot set effort",
			});
		}
		const isMantleFable =
			backend.provider === "bedrock-mantle" && backend.model === "anthropic.claude-fable-5";
		const supportsToolMode =
			!isMantleFable &&
			(backend.provider === "bedrock-mantle" ||
				(backend.provider === "bedrock" && backend.model?.includes("anthropic")));
		if (!supportsToolMode) {
			ctx.addIssue({
				code: "custom",
				path: ["thinking"],
				message: isMantleFable
					? "tool thinking is unsupported for anthropic.claude-fable-5: Mantle defaults it to adaptive reasoning and rejects explicit disable"
					: "tool thinking requires bedrock-mantle or an Anthropic Bedrock model with explicit reasoning disable support",
			});
		}
	})
	.superRefine((backend, ctx) => {
		if (backend.provider !== "antigravity") return;
		// The harness has no lineup to discover, so there is no namespace form:
		// `antigravityBackendHook` builds one AgyOneOffBackend per concrete model.
		if (backend.model === undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["model"],
				message: "antigravity backends require model",
			});
		}
		for (const field of ANTIGRAVITY_UNSUPPORTED_FIELDS) {
			if (backend[field] === undefined) continue;
			ctx.addIssue({
				code: "custom",
				path: [field],
				message: `antigravity backends do not accept ${field}: sign-in is the cluster's Antigravity login and the harness picks its own endpoint`,
			});
		}
	});

export const modelBackendsSchema = z
	.object({
		// An empty array is valid for hub-only nodes that relay inference to spokes.
		backends: z.array(modelBackendSchema).min(0),
		// Empty string is the sentinel value meaning "no local default" — the
		// backend to serve an omitted/"default" model is resolved cluster-wide from
		// synced `routing.model_roles.default` first (2026-11-21-model-routing.md
		// §4.2, R-RT9/R-RT14); a non-empty local `default` is only a bootstrap
		// fallback when that cluster role is unset. So `default` is optional even
		// with non-empty backends.
		default: z.string().default(""),
		// Top-level operator-preference defaults (requirement 3). Applied to every
		// backend that does not set the same field itself; a per-backend value wins.
		// See `modelDefaultsSchema`.
		defaults: modelDefaultsSchema.optional(),
		daily_budget_usd: z.number().min(0).optional(),
		// Opt-in cache-warming driver (issue #10). Co-located here because its
		// economics derive from per-backend `cache_ttl` + cache pricing above.
		cache_warming: cacheWarmingConfigSchema.optional(),
		// Opt-in capture of the raw provider request body on a content refusal
		// (#802). Off by default. Captures use normal replicated VFS access rules,
		// never automatic context injection. Retention also runs while disabled.
		// Read once at startup; a change needs a restart.
		refusal_capture: z
			.object({
				enabled: z.boolean().default(false),
				retention_ms: durationMsSchema({ min: 1 }).default(7 * 24 * 60 * 60 * 1000),
				max_files: z.number().int().min(1).default(50),
			})
			.strict()
			.optional(),
		// `models.dev` fallback-registry settings (slice 6, R-MC5/R-MC6,
		// 2026-11-21-model-catalog.md §5). The registry is a gap-filling metadata
		// source only — it never grants model availability. All optional with safe
		// defaults so an absent block means "fetch api.json every 24h". Operators in
		// air-gapped environments set `enabled: false`; a custom mirror sets `url`.
		models_dev: z
			.object({
				enabled: z.boolean().default(true),
				url: z.string().url().default("https://models.dev/api.json"),
				refresh_interval_ms: durationMsSchema().default(24 * 60 * 60 * 1000),
			})
			.strict()
			.optional(),
	})
	.strict()
	.refine(
		(data) => {
			// `default` is optional (resolved from the cluster role at runtime), but
			// when set it must name a real backend. Empty is always valid: hub-only
			// nodes have no backends, and normal nodes may defer to the cluster role.
			// A self-configuring namespace entry (no `model`) expands at startup into
			// `<entry-id>-<provider-model-id>` backends whose ids aren't known until
			// discovery lands, so a default under a namespace entry's `<id>-` prefix
			// is accepted here and resolved (or reported unready) at runtime.
			if (data.default === "") return true;
			return data.backends.some(
				(b) =>
					b.id === data.default ||
					(b.model === undefined &&
						data.default.startsWith(`${b.id}-`) &&
						data.default.length > b.id.length + 1),
			);
		},
		{
			message: "default, when set, must reference a backend ID defined in backends",
		},
	)
	.refine(
		(data) => {
			return data.backends.every((b) => {
				if (b.provider === "openai-compatible") {
					return b.base_url !== undefined;
				}
				return true;
			});
		},
		{ message: "openai-compatible providers require base_url" },
	)
	.refine(
		(data) => {
			return data.backends.every((b) => {
				if (b.provider === "bedrock-mantle") {
					// A namespace entry (no `model`) derives each model's protocol from the
					// control-plane join; only a concrete (model-bearing) entry needs the mode.
					if (b.model === undefined) return true;
					return b.provider_mode !== undefined;
				}
				return true;
			});
		},
		{ message: "bedrock-mantle providers require provider_mode" },
	)
	.refine(
		(data) => {
			return data.backends.every((b) => {
				if (
					b.provider === "cerebras" ||
					b.provider === "anthropic" ||
					b.provider === "zai" ||
					b.provider === "opencode-go" ||
					b.provider === "umans"
				) {
					return b.api_key !== undefined;
				}
				return true;
			});
		},
		{ message: "cerebras, anthropic, zai, opencode-go, and umans providers require api_key" },
	)
	.refine(
		(data) => {
			// `model` is optional on every provider: omitting it makes the entry a
			// self-configuring NAMESPACE that fetches its lineup from the provider and
			// expands into one backend per catalog model (2026-11-21-model-catalog.md
			// §2.1). `umans` is always a namespace and rejects `model` (next check). An
			// entry WITH a `model` is a single concrete backend. `context_window` is
			// OPTIONAL for all providers: the dynamic catalog resolves the window from
			// provider discovery or models.dev, and the R-MC4 readiness gate keeps a
			// backend whose window is unresolved across all layers unready rather than
			// failing validation.
			return data.backends.every((b) => b.model === undefined || b.model.length > 0);
		},
		{
			message:
				"model must be a non-empty provider model id; omit it to make the entry a self-configuring namespace",
		},
	)
	.refine(
		(data) => {
			// umans rows are authoritatively fetched/derived: reject operator-set
			// model / context_window / capabilities / pricing. (price_per_m_*
			// have a default of 0, so we only reject non-zero / explicitly-set
			// values — a defaulted 0 is indistinguishable and harmless.)
			return data.backends.every((b) => {
				if (b.provider !== "umans") return true;
				if (b.model !== undefined) return false;
				if (b.context_window !== undefined) return false;
				if (b.capabilities !== undefined) return false;
				if (b.price_per_m_input !== undefined) return false;
				if (b.price_per_m_output !== undefined) return false;
				if (b.price_per_m_cache_write !== undefined) return false;
				if (b.price_per_m_cache_write_1h !== undefined) return false;
				if (b.price_per_m_cache_read !== undefined) return false;
				return true;
			});
		},
		{
			message:
				"umans backends must not set model, context_window, capabilities, or pricing — these are fetched/derived at runtime",
		},
	)
	.refine(
		(data) => {
			// A self-configuring NAMESPACE entry (any non-umans provider with no
			// `model`) fetches its per-model lineup, context windows, capabilities, and
			// pricing from the provider at runtime, so operator-set authoritative fields
			// on the namespace entry itself are rejected (they would have no single
			// model to apply to). Per-model overrides go in `model_overrides` instead
			// (keyed by provider model id). An entry WITH a `model` is a single concrete
			// backend and keeps these fields. `umans` has its own check above.
			return data.backends.every((b) => {
				if (b.provider === "umans" || b.model !== undefined) return true;
				if (b.context_window !== undefined) return false;
				if (b.capabilities !== undefined) return false;
				if (b.price_per_m_input !== undefined) return false;
				if (b.price_per_m_output !== undefined) return false;
				if (b.price_per_m_cache_write !== undefined) return false;
				if (b.price_per_m_cache_write_1h !== undefined) return false;
				if (b.price_per_m_cache_read !== undefined) return false;
				return true;
			});
		},
		{
			message:
				"a self-configuring namespace entry (no model) must not set context_window, capabilities, or pricing — these are fetched from the provider; use model_overrides for per-model request controls",
		},
	);

export type ModelBackendsConfig = z.infer<typeof modelBackendsSchema>;

// Optional Configs

/**
 * `network` keys that earlier configs accepted but nothing enforced (#543):
 * the bms_bash guest reaches the network over raw host sockets, where URL
 * prefixes, methods, and request headers are not visible (HTTPS hides all
 * three). They are rejected so a config cannot claim a filter that does not
 * exist; `jail` is the whole guest network contract.
 */
const UNSUPPORTED_NETWORK_KEYS = ["allowedUrlPrefixes", "allowedMethods", "transform"] as const;

function unsupportedNetworkKey(key: (typeof UNSUPPORTED_NETWORK_KEYS)[number]) {
	return z
		.never({
			error: `network.${key} is not supported: bms_bash guest networking is all-or-nothing and nothing filters URLs, methods, or headers. Remove ${key} and set network.jail to true (loopback only) or false/omit it (host network access). See the network section of the configuration reference.`,
		})
		.optional();
}

/**
 * One `network.allowed_hosts` entry: a DNS host name (`api.github.com`), a
 * `*.` wildcard that matches every subdomain but not the apex
 * (`*.githubusercontent.com`), or an IPv4 literal. Never a URL, port, or path.
 */
const ALLOWED_HOST_PATTERN =
	/^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;

export const allowedHostSchema = z
	.string()
	.max(253)
	.regex(ALLOWED_HOST_PATTERN, {
		error:
			'network.allowed_hosts entries are host names only (e.g. "api.github.com" or "*.github.com"), with no scheme, port, or path',
	})
	.transform((host) => host.toLowerCase().replace(/\.$/, ""));

export const networkSchema = z
	.object({
		/**
		 * Network jail for the bms_bash sandbox guest. Opt-in: when `true` the
		 * guest boots with no network device (loopback only); when omitted or
		 * `false` it reaches the network through the host's sockets.
		 */
		jail: z.boolean().default(false),
		/**
		 * Host-name allowlist for the bms_bash guest (#551). When set, the guest's
		 * TCP connections reach only these names, on any port; everything else,
		 * and UDP, is refused. Matching is by host name only, never by URL,
		 * method, or header. Cannot be combined with `jail: true`.
		 */
		allowed_hosts: z.array(allowedHostSchema).min(1).optional(),
		...Object.fromEntries(UNSUPPORTED_NETWORK_KEYS.map((key) => [key, unsupportedNetworkKey(key)])),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (value.jail && value.allowed_hosts) {
			ctx.addIssue({
				code: "custom",
				path: ["allowed_hosts"],
				message:
					"network.allowed_hosts cannot be combined with network.jail: true. A jailed guest has no network device; remove one of the two.",
			});
		}
	})
	.transform(({ jail, allowed_hosts }) =>
		allowed_hosts ? { jail, allowed_hosts: [...new Set(allowed_hosts)] } : { jail },
	);

export type NetworkConfig = z.infer<typeof networkSchema>;

/**
 * Root filesystem names `sandbox.distro` accepts: an unkernel release image
 * (`alpine`, `debian`) or the embedded BusyBox base system (`builtin`).
 */
export const SANDBOX_DISTRO_NAMES = ["alpine", "debian", "builtin"] as const;

/**
 * The root filesystem a host boots when `sandbox.distro` is unset. Debian, so
 * that every guest has the GNU C library that the Linux build of `agy` needs
 * (R-ET39). A host that set `alpine` explicitly keeps it.
 */
export const DEFAULT_SANDBOX_DISTRO = "debian" as const;

/**
 * `sandbox.distro`: a named root filesystem, or `{ file }` naming a local
 * read-only erofs/ext4 image labelled `kwroot`.
 */
export const sandboxDistroSchema = z.union([
	z.enum(SANDBOX_DISTRO_NAMES),
	z.strictObject({ file: z.string().min(1) }),
]);

export type SandboxDistroConfig = z.infer<typeof sandboxDistroSchema>;

/**
 * Settings for the bms_bash sandbox guest. `distro` selects its root
 * filesystem (default `debian`); `offline_fallback` (default `true`) boots the
 * embedded base system when a named image cannot be downloaded and nothing
 * usable is cached.
 */
export const sandboxConfigSchema = z
	.object({
		distro: sandboxDistroSchema.default(DEFAULT_SANDBOX_DISTRO),
		offline_fallback: z.boolean().default(true),
	})
	.strict();

export type SandboxConfig = z.infer<typeof sandboxConfigSchema>;

/**
 * Default platform failover threshold. Leader staleness is judged from
 * `hosts.modified_at`, refreshed every 2 minutes, so the default leaves room
 * for one missed heartbeat plus sync delay (#659). The leader election also
 * floors lower values at runtime.
 */
export const DEFAULT_FAILOVER_THRESHOLD_MS = 300_000;

const connectorConfigSchema = z
	.object({
		platform: z.string().min(1),
		token: z.string().optional(),
		signing_secret: z.string().optional(),
		allowed_users: z.array(z.string()).default([]),
		// `all` (every host connected at once) was removed (#1064): Telegram refuses
		// concurrent pollers, and replies and intake assume one connected host.
		leadership: z
			.enum(["auto", "leader", "standby"], {
				error: (issue) =>
					issue.input === "all"
						? 'leadership "all" is no longer supported: one host runs each connector; use "auto"'
						: undefined,
			})
			.default("auto"),
		failover_threshold_ms: durationMsSchema().default(DEFAULT_FAILOVER_THRESHOLD_MS),
	})
	.strict()
	.superRefine((connector, ctx) => {
		if (connector.platform !== "telegram") return;
		if (!connector.token) {
			ctx.addIssue({
				code: "custom",
				path: ["token"],
				message: "telegram connector requires a bot token from @BotFather",
			});
		}
		if (connector.signing_secret !== undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["signing_secret"],
				message: "signing_secret is not used by the telegram connector",
			});
		}
		connector.allowed_users.forEach((userId, index) => {
			if (!/^\d+$/.test(userId)) {
				ctx.addIssue({
					code: "custom",
					path: ["allowed_users", index],
					message: "telegram allowed_users entries must be numeric Telegram user IDs",
				});
			}
		});
	});

export const platformsSchema = z
	.object({
		connectors: z.array(connectorConfigSchema),
	})
	.strict();

export type PlatformConnectorConfig = z.infer<typeof connectorConfigSchema>;
export type PlatformsConfig = z.infer<typeof platformsSchema>;

export const relaySchema = z
	.object({
		enabled: z.boolean().default(true),
		max_payload_bytes: z
			.number()
			.int()
			.positive()
			.default(2 * 1024 * 1024),
		request_timeout_ms: durationMsSchema().default(30_000),
		prune_interval_seconds: z.number().int().positive().default(60),
		prune_retention_seconds: z.number().int().positive().default(300),
		drain_timeout_seconds: z.number().int().positive().default(120),
		/** Per-host timeout for inference relay streaming (ms). Must account for
		 *  sync delivery latency + LLM inference time. Default 300s. */
		inference_timeout_ms: durationMsSchema().default(300_000),
		/** Deadline for the first real model token from a relay host. Empty relay
		 *  heartbeats prove liveness but do not satisfy this deadline. */
		first_token_timeout_ms: durationMsSchema().default(60_000),
	})
	.strict();

export type RelayConfig = z.infer<typeof relaySchema>;

/**
 * Per-connection cap on in-flight inherited client tool calls from auxiliary
 * threads (#315). Excess calls queue FIFO on the session host; the parent
 * thread's own calls bypass the cap.
 */
export const DEFAULT_MAX_INFLIGHT_CLIENT_TOOLS_PER_SESSION = 8;

export const wsSchema = z
	.object({
		backfill_interval: z.number().int().min(0).default(300),
		backpressure_limit: z.number().int().positive().default(2097152),
		idle_timeout: z.number().int().positive().default(120),
		reconnect_max_interval: z.number().int().positive().default(10),
		/** Receive-side liveness timeout in ms. If a spoke receives no frame from
		 *  the hub within this window, it tears down the connection and reconnects
		 *  — the changelog drain may be stuck even though pings keep the socket
		 *  alive. 0 = disabled, default 300000 (5 min). */
		receive_timeout_ms: durationMsSchema({ min: 0 }).default(300_000),
		/** Handshake deadline in ms. A spoke socket that reaches neither `open` nor
		 *  `close` within this window is torn down and reconnected — a stalled
		 *  upgrade fires no close event, so nothing else re-arms the reconnect
		 *  timer and the client would latch dark until restart.
		 *  0 = disabled, default 20000 (20s). */
		handshake_timeout_ms: durationMsSchema({ min: 0 }).default(20_000),
		/** Partial-wedge detection: consecutive periodic backfill passes that find
		 *  rows to pull from the hub while the hub's `sync_state.last_received`
		 *  stays put before the spoke cycles its hub socket. Counts passes, not
		 *  seconds, so detection latency is this times `backfill_interval`.
		 *  0 = disabled. Omitted → the client default (3). */
		partial_wedge_threshold: z.number().int().min(0).optional(),
		/** Maximum concurrent in-flight client tool calls per client connection
		 *  from auxiliary threads. Calls over the cap wait in a FIFO queue on the
		 *  session host; the parent thread's own calls bypass it. Default 8. */
		max_inflight_client_tools_per_session: z
			.number()
			.int()
			.positive()
			.default(DEFAULT_MAX_INFLIGHT_CLIENT_TOOLS_PER_SESSION),
	})
	.strict();

export type WsConfig = z.infer<typeof wsSchema>;

/**
 * Sync crypto suites. The booted suite is latched at startup: every host in a
 * cluster runs the same suite, and changing it requires a restart.
 * `mlkem1024-mldsa87` is the only suite; any other `crypto_suite` value is
 * rejected at config load.
 */
export const CRYPTO_SUITE_IDS = ["mlkem1024-mldsa87"] as const;
export type CryptoSuiteId = (typeof CRYPTO_SUITE_IDS)[number];
export const DEFAULT_CRYPTO_SUITE: CryptoSuiteId = "mlkem1024-mldsa87";

/** Host identity signature algorithms, the key names of `keyring.hosts.*.public_keys`. */
export const SIGNATURE_ALGORITHMS = ["ml-dsa-87"] as const;
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];

/** The identity signature algorithm each crypto suite authenticates with. */
export const SUITE_SIGNATURE_ALGORITHM: Record<CryptoSuiteId, SignatureAlgorithm> = {
	"mlkem1024-mldsa87": "ml-dsa-87",
};

export const syncSchema = z
	.object({
		hub: z.string().min(1).optional(),
		/** Boot-time crypto suite for sync authentication and encryption. Changes take effect only on restart. */
		crypto_suite: z.enum(CRYPTO_SUITE_IDS).default(DEFAULT_CRYPTO_SUITE),
		relay: relaySchema.optional(),
		ws: wsSchema.optional(),
	})
	.strict();

export type SyncConfig = z.infer<typeof syncSchema>;

const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

/** Strip an optional `<alg>:` prefix and require base64 SPKI. */
function normalizeKeyValue(alg: string, value: string): string | null {
	const bare = value.startsWith(`${alg}:`) ? value.slice(alg.length + 1) : value;
	return BASE64_REGEX.test(bare) ? bare : null;
}

/**
 * Raw keyring host shape. `public_keys` is parsed loosely here so the
 * keyring-level transform can reject unsupported algorithms (and the removed
 * `public_key` string form) with the offending host named in the message.
 */
const rawKeyringHostSchema = z
	.object({
		/** Base64 SPKI public keys by signature algorithm. */
		public_keys: z.record(z.string(), z.string()).optional(),
		/** Sync endpoint. Needed only on the entry a spoke dials (`sync.hub`); omit it for inbound-only peers. */
		url: z.string().url().optional(),
	})
	.catchall(z.unknown());

type KeyringHost = { public_keys: Partial<Record<SignatureAlgorithm, string>>; url?: string };

export const keyringSchema = z
	.object({
		hosts: z.record(z.string(), rawKeyringHostSchema),
	})
	.strict()
	.transform((keyring, ctx) => {
		const hosts: Record<string, KeyringHost> = {};
		let failed = false;
		const fail = (path: (string | number)[], message: string): void => {
			ctx.addIssue({ code: "custom", path, message });
			failed = true;
		};
		for (const [hostName, host] of Object.entries(keyring.hosts)) {
			const base = ["hosts", hostName];
			const { public_keys: rawKeys, url, ...extra } = host;
			let hostFailed = false;
			for (const key of Object.keys(extra)) {
				if (key === "public_key") {
					fail(
						[...base, key],
						`keyring host '${hostName}': the legacy public_key field is no longer supported; list the host's ML-DSA-87 key under public_keys."ml-dsa-87"`,
					);
				} else {
					fail([...base, key], `keyring host '${hostName}': unrecognized key '${key}'`);
				}
				hostFailed = true;
			}
			const publicKeys: Partial<Record<SignatureAlgorithm, string>> = {};
			for (const [alg, value] of Object.entries(rawKeys ?? {})) {
				if (!(SIGNATURE_ALGORITHMS as readonly string[]).includes(alg)) {
					fail(
						[...base, "public_keys", alg],
						`keyring host '${hostName}': unsupported public_keys algorithm '${alg}' (supported: ${SIGNATURE_ALGORITHMS.join(", ")})`,
					);
					hostFailed = true;
					continue;
				}
				const normalized = value.length > 0 ? normalizeKeyValue(alg, value) : null;
				if (!normalized) {
					fail(
						[...base, "public_keys", alg],
						`keyring host '${hostName}': public_keys.${alg} is not valid base64`,
					);
					hostFailed = true;
					continue;
				}
				publicKeys[alg as SignatureAlgorithm] = normalized;
			}
			if (!hostFailed && Object.keys(publicKeys).length === 0) {
				fail(
					[...base, "public_keys"],
					`keyring host '${hostName}' needs public_keys with an ML-DSA-87 ("ml-dsa-87") key`,
				);
			}
			hosts[hostName] = { public_keys: publicKeys, ...(url !== undefined && { url }) };
		}
		if (failed) return z.NEVER;
		return { hosts };
	});

export type KeyringConfig = z.infer<typeof keyringSchema>;

/** Byte length of a sync pre-shared key. */
export const PSK_LENGTH = 32;

/** Decode a base64 pre-shared key, or null unless it is exactly 32 bytes. */
export function decodePskValue(value: string): Uint8Array | null {
	if (!BASE64_REGEX.test(value)) return null;
	const bytes = new Uint8Array(Buffer.from(value, "base64"));
	return bytes.length === PSK_LENGTH ? bytes : null;
}

/**
 * Hub-side pre-shared keys (`psk.json`), keyed by spoke site id. Kept apart
 * from keyring.json so the keyring only ever carries public keys.
 */
export const pskSchema = z
	.object({
		peers: z.record(
			z.string().min(1),
			z.string().refine((value) => decodePskValue(value) !== null, {
				message: "each pre-shared key must be the base64 encoding of exactly 32 bytes",
			}),
		),
	})
	.strict();

export type PskConfig = z.infer<typeof pskSchema>;

/** The base64 SPKI public key a keyring host advertises for `alg`, or null. */
export function resolveKeyringPublicKey(
	host: { public_keys?: Partial<Record<string, string>> },
	alg: SignatureAlgorithm,
): string | null {
	const fromMap = host.public_keys?.[alg];
	return fromMap ? normalizeKeyValue(alg, fromMap) : null;
}

/**
 * MCP logging severities (RFC 5424 syslog levels), the value set of
 * `logging/setLevel` and `notifications/message`.
 */
export const mcpLogLevelSchema = z.enum([
	"debug",
	"info",
	"notice",
	"warning",
	"error",
	"critical",
	"alert",
	"emergency",
]);

export type McpLogLevel = z.infer<typeof mcpLogLevelSchema>;

const mcpServerBaseSchema = z.object({
	// Built-in server names (#167) are code, not configuration (#563).
	name: z
		.string()
		.min(1)
		.refine((name) => !isBuiltinMcpServerName(name), {
			error: (issue) => reservedMcpServerNameMessage(String(issue.input)),
		}),
	allow_tools: z.array(z.string()).optional(),
	confirm: z.array(z.string()).optional(),
	// Minimum severity requested via `logging/setLevel` after each connect when
	// the server advertises `capabilities.logging`; unset keeps the server default.
	log_level: mcpLogLevelSchema.optional(),
	// Host directories served to the server over MCP Roots (`roots/list`). Setting
	// it (even to []) advertises `capabilities.roots.listChanged`; a reload that
	// changes only this list emits `notifications/roots/list_changed` in place.
	roots: z.array(z.string().min(1)).optional(),
});

// Variants of the discriminated union call `.strict()` individually so
// unknown keys on one transport don't slip through via the other.
const mcpServerStdioSchema = mcpServerBaseSchema
	.extend({
		transport: z.literal("stdio"),
		command: z.string().min(1),
		args: z.array(z.string()).optional(),
		env: z.record(z.string(), z.string()).optional(),
	})
	.strict();

// The `auth` block enables OAuth 2.1 authorization-code + PKCE for an http MCP
// server (MCP OAuth RFC docs/design/specs/2026-09-21-mcp-oauth.md, R-MO1).
// `client_id` is non-secret and may appear in synced challenge rows (R-MO3);
// `client_secret` is a secret that lives only in the owning host's config
// (R-MO4). Declared on the http member only — a `stdio` entry rejects `auth`
// because the strict stdio member does not extend it (R-MO1: OAuth is http-only).
const mcpAuthSchema = z
	.object({
		type: z.literal("oauth"),
		scopes: z.array(z.string()).optional(),
		client_id: z.string().optional(),
		client_secret: z.string().optional(),
	})
	.strict();

const mcpServerHttpSchema = mcpServerBaseSchema
	.extend({
		transport: z.literal("http"),
		url: z.string().url(),
		headers: z.record(z.string(), z.string()).optional(),
		auth: mcpAuthSchema.optional(),
	})
	.strict();

// A BMS-jailed server (#467) runs its program inside the unkernel BMS guest;
// registered cluster-wide through `bms-mcp` (`cluster_config['mcp.bms.registration:<name>']`,
// with operator policy in `mcp.bms.policy:<name>`) or locally here.
const mcpServerBmsSchema = mcpServerBaseSchema
	.extend({
		transport: z.literal("bms"),
		command: z.string().min(1),
		args: z.array(z.string()).optional(),
		cwd: z.string().min(1).optional(),
		env: z.record(z.string(), z.string()).optional(),
		network: z.enum(["deny", "allow"]).optional(),
		runtimes: z.array(z.enum(["bun", "node", "uv", "claude", "opencode", "fx"])).optional(),
	})
	.strict();

const mcpServerSchema = z.discriminatedUnion("transport", [
	mcpServerStdioSchema,
	mcpServerHttpSchema,
	mcpServerBmsSchema,
]);

export const mcpSchema = z
	.object({
		servers: z.array(mcpServerSchema),
	})
	.strict();

/**
 * Effective MCP config: the file-facing servers plus daemon-injected built-in
 * entries (#167). Files never parse a `builtin` member (see `mcpSchema`).
 */
export type McpConfig = {
	servers: Array<z.infer<typeof mcpServerSchema> | BuiltinMcpServerEntry>;
};

// Memory Config — caps on pinned-memory creation as a context-management
// control. Enabled by default: when memory.json is absent the loader skips it,
// so the enforcement code falls back to these same defaults (see
// DEFAULT_PINNED_COUNT_CAP / DEFAULT_PINNED_SIZE_CAP).
export const DEFAULT_PINNED_COUNT_CAP = 10;
export const DEFAULT_PINNED_SIZE_CAP = 2000;

export const memoryConfigSchema = z
	.object({
		pinned_count_cap: z
			.number()
			.int()
			.min(1, "pinned_count_cap must be at least 1")
			.default(DEFAULT_PINNED_COUNT_CAP),
		pinned_size_cap: z
			.number()
			.int()
			.min(1, "pinned_size_cap must be at least 1")
			.default(DEFAULT_PINNED_SIZE_CAP),
	})
	.strict();

export type MemoryConfig = z.infer<typeof memoryConfigSchema>;

/** Default graceful-restart drain bound (#530): two minutes. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 120_000;

/** Default GitHub release poll interval for automatic rollouts: five minutes. */
export const DEFAULT_AUTO_ROLLOUT_INTERVAL_MS = 300_000;

/** Default GitHub repository checked by automatic rollouts. */
export const DEFAULT_AUTO_ROLLOUT_REPO = "bound-agents/bound";

/**
 * Automatic GitHub-release rollout settings. When enabled on a hub, the daemon
 * polls the configured repository's latest release and writes `release.target`
 * whenever a newer release is published.
 */
export const autoRolloutConfigSchema = z
	.object({
		enabled: z.boolean().default(false),
		scope: z.enum(["hub", "cluster"]).default("hub"),
		repo: z.string().min(1).default(DEFAULT_AUTO_ROLLOUT_REPO),
		interval_ms: durationMsSchema({ min: 10_000 }).default(DEFAULT_AUTO_ROLLOUT_INTERVAL_MS),
		hub_first: z.boolean().default(false),
	})
	.strict();

export type AutoRolloutConfig = z.infer<typeof autoRolloutConfigSchema>;

const trustedUrlPrefixSchema = z
	.string()
	.min(1)
	.refine(
		(prefix) => {
			try {
				const url = new URL(prefix);
				return (
					url.protocol === "https:" &&
					url.username === "" &&
					url.password === "" &&
					url.search === "" &&
					url.href === prefix &&
					prefix.endsWith("/")
				);
			} catch {
				return false;
			}
		},
		{ message: "must be a normalized https URL without credentials or query, ending in /" },
	);

/**
 * Host-local rollout trust. A replicated `release.target` may point only at
 * the official GitHub release for its version unless this host lists other
 * locations; `signing_public_key`, when set, is required on every rollout and
 * cannot be replaced or dropped by the target.
 */
export const rolloutTrustConfigSchema = z
	.object({
		trusted_url_prefixes: z.array(trustedUrlPrefixSchema).default([]),
		signing_public_key: z.string().min(1).optional(),
		allow_downgrade: z.boolean().default(false),
	})
	.strict();

export type RolloutTrustConfig = z.infer<typeof rolloutTrustConfigSchema>;

/**
 * Daemon lifecycle settings. `drain_timeout_ms` bounds how long a graceful
 * restart (`bound service restart`, upgrade, rollout) waits for in-flight
 * turns and tasks before tearing the node down anyway. `0` skips the wait.
 */
export const serviceConfigSchema = z
	.object({
		drain_timeout_ms: durationMsSchema({ min: 0 }).default(DEFAULT_DRAIN_TIMEOUT_MS),
		auto_rollout: autoRolloutConfigSchema.optional(),
		rollout: rolloutTrustConfigSchema.optional(),
	})
	.strict();

export type ServiceConfig = z.infer<typeof serviceConfigSchema>;

// Schema map for programmatic validation
export const configSchemaMap = {
	"allowlist.json": allowlistSchema,
	"model_backends.json": modelBackendsSchema,
	"network.json": networkSchema,
	"sandbox.json": sandboxConfigSchema,
	"platforms.json": platformsSchema,
	"sync.json": syncSchema,
	"keyring.json": keyringSchema,
	"psk.json": pskSchema,
	"mcp.json": mcpSchema,
	"memory.json": memoryConfigSchema,
	"service.json": serviceConfigSchema,
} as const;

/**
 * Sections of the unified `config.js` / `config.json`, each mapped to the
 * basename of the standalone legacy file it replaces. A section present in the
 * unified file wins over its legacy file; an absent section falls back to it.
 */
export const UNIFIED_CONFIG_SECTIONS = {
	allowlist: "allowlist",
	models: "model_backends",
	network: "network",
	sandbox: "sandbox",
	platforms: "platforms",
	sync: "sync",
	keyring: "keyring",
	psk: "psk",
	mcp: "mcp",
	memory: "memory",
	service: "service",
} as const;

export type UnifiedConfigSection = keyof typeof UNIFIED_CONFIG_SECTIONS;
export type LegacyConfigBasename = (typeof UNIFIED_CONFIG_SECTIONS)[UnifiedConfigSection];

/**
 * The unified config file. Every section is optional here because a section
 * may still come from its legacy standalone file; `allowlist` and `models` are
 * required once both sources are merged.
 */
export const unifiedConfigSchema = z
	.object({
		allowlist: allowlistSchema.optional(),
		models: modelBackendsSchema.optional(),
		network: networkSchema.optional(),
		sandbox: sandboxConfigSchema.optional(),
		platforms: platformsSchema.optional(),
		sync: syncSchema.optional(),
		keyring: keyringSchema.optional(),
		psk: pskSchema.optional(),
		mcp: mcpSchema.optional(),
		memory: memoryConfigSchema.optional(),
		service: serviceConfigSchema.optional(),
	})
	.strict();

export type UnifiedConfig = z.infer<typeof unifiedConfigSchema>;
