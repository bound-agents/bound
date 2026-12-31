import type { Database } from "bun:sqlite";
import { type ApiUsageBucket, FINISHED_TURN_SQL, summarizeApiUsage } from "@bound/core";
import { Hono } from "hono";

/**
 * Per-backend pricing snapshot used to reconstruct per-component cost in the
 * cost-by-model timeline. Mirrors the shape consumed by `calculateTurnCost`
 * in `@bound/agent` (packages/agent/src/agent-loop-utils.ts) — defined locally
 * so this package does not depend on `@bound/agent`.
 */
export interface BackendPricing {
	id: string;
	price_per_m_input?: number;
	price_per_m_output?: number;
	price_per_m_cache_read?: number;
	price_per_m_cache_write?: number;
	price_per_m_cache_write_1h?: number;
}

export interface ProviderMetrics {
	/** Configured provider id, or `null` for turns without a parseable `route_id`. */
	provider: string | null;
	tokens_in: number;
	tokens_out: number;
	cache_read: number;
	cache_write: number;
	cost_usd: number;
	turn_count: number;
	error_count: number;
}

/**
 * Provider segment of a `RouteId` (`${siteId}:${provider}:${backendId}`), or
 * `null` when the id is absent or lacks three non-empty segments. Backend ids
 * may themselves contain `:`, so only the first two separators delimit.
 */
function providerFromRouteId(routeId: string | null | undefined): string | null {
	if (!routeId) return null;
	const first = routeId.indexOf(":");
	if (first <= 0) return null;
	const second = routeId.indexOf(":", first + 1);
	if (second <= first + 1 || second === routeId.length - 1) return null;
	return routeId.slice(first + 1, second);
}

export interface MetricsResponse {
	tokens: {
		byModel: Array<{
			model_id: string;
			tokens_in: number;
			tokens_out: number;
			cache_read: number;
			cache_write: number;
			cost_usd: number;
			turn_count: number;
			/**
			 * Share of this serving model's usage that ran as a fallback for a
			 * different requested model (`turns.substituted_from` set and not
			 * equal to `model_id`). Tokens span all four token classes.
			 */
			substituted_turns: number;
			substituted_tokens: number;
			substituted_cost_usd: number;
		}>;
		/**
		 * Per (date, model_id) cost broken down across the four token classes.
		 * `cost_usd` comes straight from `SUM(turns.cost_usd)` (the persisted,
		 * write-time value). The four `cost_*_usd` fields are reconstructed at
		 * query time from current `model_backends.json` pricing — i.e., they
		 * reflect the price *now*, not the price when the turn was recorded.
		 * After a model price change the four components will not always sum to
		 * `cost_usd`; the headline is still authoritative.
		 *
		 * When pricing is not available for a model, the four components fall
		 * back to a proportional split of `cost_usd` weighted by token counts.
		 */
		costByModelTimeline: Array<{
			date: string;
			model_id: string;
			cost_usd: number;
			cost_input_usd: number;
			cost_output_usd: number;
			cost_cache_read_usd: number;
			cost_cache_write_usd: number;
			tokens_in: number;
			tokens_out: number;
			cache_read: number;
			cache_write: number;
		}>;
		/**
		 * Usage grouped by the provider segment of `turns.route_id`
		 * (`${siteId}:${provider}:${backendId}`), summed across hosts and
		 * backends. `provider: null` is the unattributed bucket: turns with a
		 * NULL or malformed `route_id`. Attributed providers sort by turn count
		 * descending (ties by name); the unattributed bucket is always last.
		 */
		byProvider: ProviderMetrics[];
		/**
		 * Fallback attribution (#394): how much usage ran on a model other than
		 * the one requested. `byRequestedModel` pairs each requested model with
		 * the model that actually served it, sorted by turn count descending.
		 */
		fallbackAttribution: FallbackAttribution;
		totals: {
			tokens_in: number;
			tokens_out: number;
			cache_read: number;
			cache_write: number;
			cost_usd: number;
			turn_count: number;
			error_count: number;
		};
	};
	relay: {
		/**
		 * Per-peer cycle counts and latency. Latency covers RPC/control kinds
		 * only; streaming flushes (`STREAMING_RELAY_KINDS`) are excluded, same
		 * as the headline in `totals`.
		 */
		byHost: Array<{
			peer_site_id: string;
			/** `null` when the peer has no RPC latency samples in the range. */
			avg_latency_ms: number | null;
			p95_latency_ms: number | null;
			success_count: number;
			failure_count: number;
			expired_count: number;
		}>;
		/**
		 * Per-`kind` breakdown (#457). RPC/control kinds come first, then the
		 * streaming kinds, each group sorted by cycle count descending (ties by
		 * kind). Streaming rows (`streaming: true`) stamp cumulative remote LLM
		 * generation time on every flush, so their latency is inference
		 * duration, not relay transport latency.
		 */
		byKind: RelayKindMetrics[];
		recentCycles: Array<{
			direction: string;
			peer_site_id: string;
			kind: string;
			latency_ms: number | null;
			success: boolean;
			expired: boolean;
			created_at: string;
		}>;
		totals: {
			/** Every cycle in range, streaming flushes included. */
			total_cycles: number;
			success_rate: number;
			/**
			 * Mean latency over non-streaming samples (relay dispatch/RPC);
			 * `0` when there are none. Streaming flushes are in `byKind`.
			 */
			avg_latency_ms: number;
			/** Nearest-rank P95 over the same samples; `null` when there are none. */
			p95_latency_ms: number | null;
			expired_count: number;
		};
	};
	context: {
		totals: {
			/**
			 * Cache hit rate from the most recent turn in the range whose
			 * `tokens_cache_read + tokens_in > 0` (i.e., a denominator-defined
			 * turn). Averaging across a window hides whether caching is
			 * actually working *now*, which is what the operator wants to
			 * see at a glance. `0` when no qualifying turn exists.
			 */
			last_cache_hit_rate: number;
			budget_pressure_count: number;
			/**
			 * Average of `context_debug.$.truncated` — a MESSAGE count
			 * (ancientDropped + middleFolded in context assembly Stage 7),
			 * not tokens.
			 */
			avg_truncated_messages: number;
			total_turns_with_debug: number;
		};
		timeline: Array<{
			date: string;
			/** `null` when the bucket has no cache denominator. */
			cache_hit_rate: number | null;
			budget_pressure_pct: number;
			/** `null` when no turn in the bucket reported a context window. */
			avg_context_utilization: number | null;
		}>;
	};
	/**
	 * Responses-API usage (#615): `POST /v1/responses` calls over HTTP
	 * (`source: "http"`) and from inside BMS at `http://bound` (`"bms"`),
	 * recorded in `api_usage` and never counted in `tokens` (which sums `turns`).
	 */
	apiUsage: {
		byEndpoint: ApiUsageBucket[];
		totals: {
			tokens_in: number;
			tokens_out: number;
			cache_read: number;
			cache_write: number;
			cost_usd: number;
			request_count: number;
			error_count: number;
		};
	};
}

interface RelayKindMetrics {
	kind: string;
	/** True for cumulative streaming-flush kinds (`stream_chunk`, `stream_end`). */
	streaming: boolean;
	/** All cycles of this kind in range. */
	cycles: number;
	/** Cycles carrying a non-NULL `latency_ms`. */
	samples: number;
	/** `null` when the kind has no latency samples. */
	avg_latency_ms: number | null;
	p95_latency_ms: number | null;
	failure_count: number;
	expired_count: number;
}

/**
 * Relay kinds whose `latency_ms` is cumulative remote LLM generation time,
 * re-stamped on every flush (relay-processor stream writer). They are kept out
 * of the relay latency headline and per-host latency.
 */
const STREAMING_RELAY_KINDS: ReadonlySet<string> = new Set(["stream_chunk", "stream_end"]);

interface FallbackAttribution {
	substituted_turns: number;
	substituted_tokens: number;
	substituted_cost_usd: number;
	byRequestedModel: Array<{
		requested_model: string;
		model_id: string;
		turn_count: number;
		tokens: number;
		cost_usd: number;
	}>;
}

/**
 * A turn counts as substituted when it ran on a model other than requested.
 * Compares the RAW `model_id`: `substituted_from` is a logical model name and
 * is only stamped when the served logical model differs, so the raw column
 * keeps excluding no-op stamps (`substituted_from === model_id`).
 */
const SUBSTITUTED_PREDICATE = "substituted_from IS NOT NULL AND substituted_from != model_id";
const ALL_TOKENS_SQL =
	"tokens_in + tokens_out + COALESCE(tokens_cache_read, 0) + COALESCE(tokens_cache_write, 0)";

/**
 * Canonical per-model grouping key (#460): the `backendId` segment of
 * `route_id` (`${siteId}:${provider}:${backendId}`) when it parses, else the
 * raw `model_id`. Local turns record the backend id in `model_id` while
 * relayed turns record the logical model name; both carry the same route, so
 * keying on the backend id merges them into one bucket that matches
 * `pricingById` and the client's `routeLabel`. Backend ids may contain `:`, so
 * only the first two separators delimit — same rule as `providerFromRouteId`.
 */
const ROUTE_REST_SQL = "substr(route_id, instr(route_id, ':') + 1)";
const ROUTE_BACKEND_SQL = `substr(${ROUTE_REST_SQL}, instr(${ROUTE_REST_SQL}, ':') + 1)`;
const CANONICAL_MODEL_SQL = `CASE
	WHEN instr(route_id, ':') > 1
		AND instr(${ROUTE_REST_SQL}, ':') > 1
		AND length(${ROUTE_BACKEND_SQL}) > 0
	THEN ${ROUTE_BACKEND_SQL}
	ELSE model_id
END`;

/** In-range, non-deleted, finished turns (R-ET150) with the canonical model key attached. */
const canonicalTurnsSql = (extraWhere = "") =>
	`(SELECT *, ${CANONICAL_MODEL_SQL} AS canonical_model_id
		FROM turns
		WHERE created_at BETWEEN ? AND ? AND deleted = 0 AND ${FINISHED_TURN_SQL}${extraWhere ? ` AND ${extraWhere}` : ""})`;

export function createMetricsRoutes(_db: Database, backends?: BackendPricing[]) {
	const pricingById = new Map<string, BackendPricing>();
	for (const b of backends ?? []) {
		pricingById.set(b.id, b);
	}
	const app = new Hono().get("/", (c) => {
		try {
			// Get query parameters
			const fromParam = c.req.query("from");
			const toParam = c.req.query("to");

			// Validate required parameters
			if (!fromParam) {
				return c.json(
					{ error: "Missing required parameter: from", details: "from parameter is required" },
					400,
				);
			}

			if (!toParam) {
				return c.json(
					{ error: "Missing required parameter: to", details: "to parameter is required" },
					400,
				);
			}

			// Parse dates
			let from: Date;
			let to: Date;

			try {
				from = new Date(fromParam);
				if (from.toString() === "Invalid Date") {
					throw new Error("Invalid date format");
				}
			} catch {
				return c.json(
					{ error: "Invalid 'from' date format", details: "Must be valid ISO 8601 date" },
					400,
				);
			}

			try {
				to = new Date(toParam);
				if (to.toString() === "Invalid Date") {
					throw new Error("Invalid date format");
				}
			} catch {
				return c.json(
					{ error: "Invalid 'to' date format", details: "Must be valid ISO 8601 date" },
					400,
				);
			}

			// Clamp to to current time if in the future
			const now = new Date();
			if (to > now) {
				to = now;
			}

			// Validate to > from
			if (to <= from) {
				return c.json(
					{
						error: "'to' must be after 'from'",
						details: `to (${to.toISOString()}) must be greater than from (${from.toISOString()})`,
					},
					400,
				);
			}

			// Determine bucketing mode
			const rangeMs = to.getTime() - from.getTime();
			const rangeDays = rangeMs / (24 * 3600 * 1000);
			const useHourly = rangeDays <= 2; // 48 hours = 2 days

			const fromISO = from.toISOString();
			const toISO = to.toISOString();

			// Query token metrics
			const byModelRows = _db
				.prepare(
					`SELECT
					canonical_model_id as model_id,
					SUM(tokens_in) as tokens_in,
					SUM(tokens_out) as tokens_out,
					SUM(COALESCE(tokens_cache_read, 0)) as cache_read,
					SUM(COALESCE(tokens_cache_write, 0)) as cache_write,
					SUM(COALESCE(cost_usd, 0)) as cost_usd,
					COUNT(*) as turn_count,
					SUM(CASE WHEN ${SUBSTITUTED_PREDICATE} THEN 1 ELSE 0 END) as substituted_turns,
					SUM(CASE WHEN ${SUBSTITUTED_PREDICATE} THEN ${ALL_TOKENS_SQL} ELSE 0 END) as substituted_tokens,
					SUM(CASE WHEN ${SUBSTITUTED_PREDICATE} THEN COALESCE(cost_usd, 0) ELSE 0 END) as substituted_cost_usd
				FROM ${canonicalTurnsSql()}
				GROUP BY canonical_model_id
				ORDER BY (tokens_in + tokens_out) DESC`,
				)
				.all(fromISO, toISO) as Array<{
				model_id: string;
				tokens_in: number;
				tokens_out: number;
				cache_read: number;
				cache_write: number;
				cost_usd: number;
				turn_count: number;
				substituted_turns: number;
				substituted_tokens: number;
				substituted_cost_usd: number;
			}>;

			const fallbackRows = _db
				.prepare(
					`SELECT
					substituted_from as requested_model,
					canonical_model_id as model_id,
					COUNT(*) as turn_count,
					SUM(${ALL_TOKENS_SQL}) as tokens,
					SUM(COALESCE(cost_usd, 0)) as cost_usd
				FROM ${canonicalTurnsSql(SUBSTITUTED_PREDICATE)}
				GROUP BY substituted_from, canonical_model_id
				ORDER BY turn_count DESC, requested_model ASC, canonical_model_id ASC`,
				)
				.all(fromISO, toISO) as FallbackAttribution["byRequestedModel"];
			const fallbackAttribution: FallbackAttribution = {
				substituted_turns: 0,
				substituted_tokens: 0,
				substituted_cost_usd: 0,
				byRequestedModel: fallbackRows,
			};
			for (const row of fallbackRows) {
				fallbackAttribution.substituted_turns += row.turn_count;
				fallbackAttribution.substituted_tokens += row.tokens ?? 0;
				fallbackAttribution.substituted_cost_usd += row.cost_usd ?? 0;
			}

			// Hourly buckets carry an explicit Z suffix: `created_at` is stored as
			// UTC ISO-8601, so the bucket label is a UTC instant. Without the Z,
			// `new Date("2026-06-10T14:00")` on the client parses as LOCAL time
			// and every hourly point shifts by the viewer's tz offset. Daily
			// buckets stay date-only (`2026-06-10`) — a calendar date, not an
			// instant; the client labels it from the string without tz conversion.
			const timelineBucketFormat = useHourly
				? "strftime('%Y-%m-%dT%H:00:00Z', created_at)"
				: "date(created_at)";
			const costByModelTimelineRows = _db
				.prepare(
					`SELECT
					${timelineBucketFormat} as date,
					canonical_model_id as model_id,
					SUM(COALESCE(cost_usd, 0)) as cost_usd,
					SUM(tokens_in) as tokens_in,
					SUM(tokens_out) as tokens_out,
					SUM(COALESCE(tokens_cache_read, 0)) as cache_read,
					SUM(COALESCE(tokens_cache_write, 0)) as cache_write,
					-- Recorded per-component parts, summed over the turns in this bucket
					-- that carry a cost_breakdown JSON (authoritative; see recordTurn).
					SUM(COALESCE(json_extract(cost_breakdown, '$.input'), 0)) as rec_input,
					SUM(COALESCE(json_extract(cost_breakdown, '$.output'), 0)) as rec_output,
					SUM(COALESCE(json_extract(cost_breakdown, '$.cacheRead'), 0)) as rec_cache_read,
					SUM(COALESCE(json_extract(cost_breakdown, '$.cacheWrite'), 0)) as rec_cache_write,
					-- The cost and token sums of ONLY the turns WITHOUT a breakdown, so the
					-- legacy static/token-proportional fallback applies to just those.
					SUM(CASE WHEN cost_breakdown IS NULL THEN COALESCE(cost_usd, 0) ELSE 0 END) as legacy_cost_usd,
					SUM(CASE WHEN cost_breakdown IS NULL THEN tokens_in ELSE 0 END) as legacy_tokens_in,
					SUM(CASE WHEN cost_breakdown IS NULL THEN tokens_out ELSE 0 END) as legacy_tokens_out,
					SUM(CASE WHEN cost_breakdown IS NULL THEN COALESCE(tokens_cache_read, 0) ELSE 0 END) as legacy_cache_read,
					SUM(CASE WHEN cost_breakdown IS NULL THEN COALESCE(tokens_cache_write, 0) ELSE 0 END) as legacy_cache_write
				FROM ${canonicalTurnsSql()}
				GROUP BY date, canonical_model_id
				ORDER BY date ASC, canonical_model_id ASC`,
				)
				.all(fromISO, toISO) as Array<{
				date: string;
				model_id: string;
				cost_usd: number;
				tokens_in: number;
				tokens_out: number;
				cache_read: number;
				cache_write: number;
				rec_input: number;
				rec_output: number;
				rec_cache_read: number;
				rec_cache_write: number;
				legacy_cost_usd: number;
				legacy_tokens_in: number;
				legacy_tokens_out: number;
				legacy_cache_read: number;
				legacy_cache_write: number;
			}>;

			const totalsRow = _db
				.prepare(
					`SELECT
					SUM(tokens_in) as tokens_in,
					SUM(tokens_out) as tokens_out,
					SUM(COALESCE(tokens_cache_read, 0)) as cache_read,
					SUM(COALESCE(tokens_cache_write, 0)) as cache_write,
					SUM(COALESCE(cost_usd, 0)) as cost_usd,
					COUNT(*) as turn_count,
					SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error_count
				FROM turns
				WHERE created_at BETWEEN ? AND ? AND deleted = 0 AND ${FINISHED_TURN_SQL}`,
				)
				.get(fromISO, toISO) as {
				tokens_in: number | null;
				tokens_out: number | null;
				cache_read: number | null;
				cache_write: number | null;
				cost_usd: number | null;
				turn_count: number | null;
				error_count: number | null;
			};

			// Per-route sums, folded into per-provider buckets in JS so the
			// RouteId parse (backend ids may contain ':') lives in one place.
			const byRouteRows = _db
				.prepare(
					`SELECT
					route_id,
					SUM(tokens_in) as tokens_in,
					SUM(tokens_out) as tokens_out,
					SUM(COALESCE(tokens_cache_read, 0)) as cache_read,
					SUM(COALESCE(tokens_cache_write, 0)) as cache_write,
					SUM(COALESCE(cost_usd, 0)) as cost_usd,
					COUNT(*) as turn_count,
					SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error_count
				FROM turns
				WHERE created_at BETWEEN ? AND ? AND deleted = 0 AND ${FINISHED_TURN_SQL}
				GROUP BY route_id`,
				)
				.all(fromISO, toISO) as Array<
				Omit<ProviderMetrics, "provider"> & { route_id: string | null }
			>;

			const providerBuckets = new Map<string | null, ProviderMetrics>();
			for (const row of byRouteRows) {
				const provider = providerFromRouteId(row.route_id);
				let bucket = providerBuckets.get(provider);
				if (!bucket) {
					bucket = {
						provider,
						tokens_in: 0,
						tokens_out: 0,
						cache_read: 0,
						cache_write: 0,
						cost_usd: 0,
						turn_count: 0,
						error_count: 0,
					};
					providerBuckets.set(provider, bucket);
				}
				bucket.tokens_in += row.tokens_in ?? 0;
				bucket.tokens_out += row.tokens_out ?? 0;
				bucket.cache_read += row.cache_read ?? 0;
				bucket.cache_write += row.cache_write ?? 0;
				bucket.cost_usd += row.cost_usd ?? 0;
				bucket.turn_count += row.turn_count ?? 0;
				bucket.error_count += row.error_count ?? 0;
			}
			const byProvider = [...providerBuckets.values()].sort((a, b) => {
				if (a.provider === null) return 1;
				if (b.provider === null) return -1;
				return b.turn_count - a.turn_count || a.provider.localeCompare(b.provider);
			});

			// Query relay metrics (including aggregates for all cycles, not just those with latencies)
			const relayHostAggregatesRows = _db
				.prepare(
					`SELECT
					peer_site_id,
					SUM(success) as success_count,
					COUNT(*) - SUM(success) as failure_count,
					SUM(expired) as expired_count,
					COUNT(*) as total_cycles
				FROM relay_cycles
				WHERE created_at BETWEEN ? AND ?
				GROUP BY peer_site_id`,
				)
				.all(fromISO, toISO) as Array<{
				peer_site_id: string;
				success_count: number | null;
				failure_count: number | null;
				expired_count: number | null;
				total_cycles: number | null;
			}>;

			const relayKindAggregatesRows = _db
				.prepare(
					`SELECT
					kind,
					COUNT(*) as cycles,
					COUNT(*) - SUM(success) as failure_count,
					SUM(expired) as expired_count
				FROM relay_cycles
				WHERE created_at BETWEEN ? AND ?
				GROUP BY kind`,
				)
				.all(fromISO, toISO) as Array<{
				kind: string;
				cycles: number;
				failure_count: number | null;
				expired_count: number | null;
			}>;

			// Every non-NULL latency sample, sorted ascending so each bucket below
			// stays sorted for the P95 calculation.
			const latencySamples = _db
				.prepare(
					`SELECT peer_site_id, kind, latency_ms
				FROM relay_cycles
				WHERE created_at BETWEEN ? AND ? AND latency_ms IS NOT NULL
				ORDER BY latency_ms ASC`,
				)
				.all(fromISO, toISO) as Array<{
				peer_site_id: string;
				kind: string;
				latency_ms: number;
			}>;

			const push = (map: Map<string, number[]>, key: string, value: number): void => {
				const bucket = map.get(key);
				if (bucket) bucket.push(value);
				else map.set(key, [value]);
			};
			const rpcLatenciesByHost = new Map<string, number[]>();
			const latenciesByKind = new Map<string, number[]>();
			const rpcLatencies: number[] = [];
			for (const row of latencySamples) {
				push(latenciesByKind, row.kind, row.latency_ms);
				if (STREAMING_RELAY_KINDS.has(row.kind)) continue;
				push(rpcLatenciesByHost, row.peer_site_id, row.latency_ms);
				rpcLatencies.push(row.latency_ms);
			}

			// Callers pass ascending-sorted values. Nearest-rank P95.
			const computeP95 = (sorted: number[]): number | null => {
				const n = sorted.length;
				if (n === 0) return null;
				return sorted[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))] ?? null;
			};
			const computeAvg = (values: number[]): number | null => {
				if (values.length === 0) return null;
				let sum = 0;
				for (const v of values) sum += v;
				return sum / values.length;
			};

			const relayByHost = relayHostAggregatesRows.map((row) => {
				const latencies = rpcLatenciesByHost.get(row.peer_site_id) ?? [];
				return {
					peer_site_id: row.peer_site_id,
					avg_latency_ms: computeAvg(latencies),
					p95_latency_ms: computeP95(latencies),
					success_count: row.success_count ?? 0,
					failure_count: row.failure_count ?? 0,
					expired_count: row.expired_count ?? 0,
				};
			});

			const relayByKind: RelayKindMetrics[] = relayKindAggregatesRows
				.map((row) => {
					const latencies = latenciesByKind.get(row.kind) ?? [];
					return {
						kind: row.kind,
						streaming: STREAMING_RELAY_KINDS.has(row.kind),
						cycles: row.cycles,
						samples: latencies.length,
						avg_latency_ms: computeAvg(latencies),
						p95_latency_ms: computeP95(latencies),
						failure_count: row.failure_count ?? 0,
						expired_count: row.expired_count ?? 0,
					};
				})
				.sort(
					(a, b) =>
						Number(a.streaming) - Number(b.streaming) ||
						b.cycles - a.cycles ||
						a.kind.localeCompare(b.kind),
				);

			// Get recent relay cycles
			const recentCyclesRows = _db
				.prepare(
					`SELECT direction, peer_site_id, kind, latency_ms, success, expired, created_at
				FROM relay_cycles
				WHERE created_at BETWEEN ? AND ?
				ORDER BY created_at DESC
				LIMIT 50`,
				)
				.all(fromISO, toISO) as Array<{
				direction: string;
				peer_site_id: string;
				kind: string;
				latency_ms: number | null;
				success: number;
				expired: number;
				created_at: string;
			}>;

			let totalRelayCycles = 0;
			let totalRelaySuccess = 0;
			let totalRelayExpired = 0;
			for (const row of relayHostAggregatesRows) {
				totalRelayCycles += row.total_cycles ?? 0;
				totalRelaySuccess += row.success_count ?? 0;
				totalRelayExpired += row.expired_count ?? 0;
			}

			rpcLatencies.sort((a, b) => a - b);
			const relayTotals = {
				total_cycles: totalRelayCycles,
				success_rate: totalRelayCycles > 0 ? totalRelaySuccess / totalRelayCycles : 0,
				avg_latency_ms: computeAvg(rpcLatencies) ?? 0,
				p95_latency_ms: computeP95(rpcLatencies),
				expired_count: totalRelayExpired,
			};

			// Query context metrics. Cache hit rate is pulled separately (most
			// recent denominator-defined turn) because averaging it across the
			// window hides whether caching is currently effective.
			const contextTotalsRow = _db
				.prepare(
					`SELECT
					COUNT(*) as total_turns_with_debug,
					SUM(CASE WHEN json_extract(context_debug, '$.budgetPressure') = 1 THEN 1 ELSE 0 END) as budget_pressure_count,
					AVG(COALESCE(CAST(json_extract(context_debug, '$.truncated') AS INTEGER), 0)) as avg_truncated_messages
				FROM turns
				WHERE created_at BETWEEN ? AND ? AND context_debug IS NOT NULL AND deleted = 0 AND ${FINISHED_TURN_SQL}`,
				)
				.get(fromISO, toISO) as {
				total_turns_with_debug: number | null;
				budget_pressure_count: number | null;
				avg_truncated_messages: number | null;
			};

			// Most recent turn whose cache_hit_rate has a defined denominator
			// (`tokens_cache_read + tokens_in > 0`). Excluding zero-denominator
			// turns avoids surfacing a NULL/NaN as the headline rate when the
			// most recent turn happened to have no input tokens at all.
			const lastCacheHitRow = _db
				.prepare(
					`SELECT
					CAST(COALESCE(tokens_cache_read, 0) AS REAL) /
						(COALESCE(tokens_cache_read, 0) + tokens_in) as cache_hit_rate
				FROM turns
				WHERE created_at BETWEEN ? AND ?
					AND context_debug IS NOT NULL
					AND deleted = 0
					AND ${FINISHED_TURN_SQL}
					AND COALESCE(tokens_cache_read, 0) + tokens_in > 0
				ORDER BY created_at DESC
				LIMIT 1`,
				)
				.get(fromISO, toISO) as { cache_hit_rate: number | null } | null;

			// Query context timeline
			const contextTimelineRows = _db
				.prepare(
					`SELECT
					${timelineBucketFormat} as date,
					AVG(
						CAST(COALESCE(tokens_cache_read, 0) AS REAL) /
						NULLIF(COALESCE(tokens_cache_read, 0) + tokens_in, 0)
					) as cache_hit_rate,
					CAST(SUM(CASE WHEN json_extract(context_debug, '$.budgetPressure') = 1 THEN 1 ELSE 0 END) AS REAL) / COUNT(*) as budget_pressure_pct,
					AVG(CAST(json_extract(context_debug, '$.totalEstimated') AS REAL) /
						NULLIF(CAST(json_extract(context_debug, '$.contextWindow') AS INTEGER), 0)) as avg_context_utilization
				FROM turns
				WHERE created_at BETWEEN ? AND ? AND context_debug IS NOT NULL AND deleted = 0 AND ${FINISHED_TURN_SQL}
				GROUP BY date
				ORDER BY date ASC`,
				)
				.all(fromISO, toISO) as Array<{
				date: string;
				cache_hit_rate: number | null;
				budget_pressure_pct: number | null;
				avg_context_utilization: number | null;
			}>;

			// Reconstruct the four cost components for each (date, model) bucket in
			// two additive parts that together sum to the bucket's `cost_usd`:
			//
			//   1. RECORDED parts: for turns that stamped a `cost_breakdown` at the
			//      moment their cost was decided (static operator pricing, the Copilot
			//      catalog path, or an object-returning price(turn) callback), the
			//      authoritative per-component USD is summed in SQL (`rec_*`).
			//   2. LEGACY fallback: turns WITHOUT a breakdown (older rows, plain-number
			//      callbacks) still need a split. Over ONLY that subset's cost/token
			//      sums (`legacy_*`), reconstruct from static `price_per_m_*` when the
			//      snapshot carries a nonzero price, else proportionally split the
			//      legacy `cost_usd` by the four token counts so the parts still sum.
			const costByModelTimelineWithComponents = (costByModelTimelineRows || []).map((row) => {
				const pricing = pricingById.get(row.model_id);

				// Part 2: the legacy (no-breakdown) subset.
				let legacyInput: number;
				let legacyOutput: number;
				let legacyCacheRead: number;
				let legacyCacheWrite: number;

				// Only reconstruct from static per-token prices when the snapshot
				// actually carries at least one nonzero `price_per_m_*`. A model
				// priced by a `price(turn)` callback appears in the map with all
				// four statics undefined/0 (the callback is not forwarded here), so
				// static reconstruction would compute $0 for every component while
				// the persisted `cost_usd` is correct. Fall through to the
				// proportional split in that case so components sum to `cost_usd`.
				const hasStaticPrice =
					!!pricing &&
					((pricing.price_per_m_input ?? 0) > 0 ||
						(pricing.price_per_m_output ?? 0) > 0 ||
						(pricing.price_per_m_cache_read ?? 0) > 0 ||
						(pricing.price_per_m_cache_write ?? 0) > 0);

				if (pricing && hasStaticPrice) {
					legacyInput = (row.legacy_tokens_in * (pricing.price_per_m_input ?? 0)) / 1_000_000;
					legacyOutput = (row.legacy_tokens_out * (pricing.price_per_m_output ?? 0)) / 1_000_000;
					legacyCacheRead =
						(row.legacy_cache_read * (pricing.price_per_m_cache_read ?? 0)) / 1_000_000;
					legacyCacheWrite =
						(row.legacy_cache_write * (pricing.price_per_m_cache_write ?? 0)) / 1_000_000;
				} else {
					const totalTokens =
						row.legacy_tokens_in +
						row.legacy_tokens_out +
						row.legacy_cache_read +
						row.legacy_cache_write;
					if (totalTokens > 0) {
						legacyInput = (row.legacy_cost_usd * row.legacy_tokens_in) / totalTokens;
						legacyOutput = (row.legacy_cost_usd * row.legacy_tokens_out) / totalTokens;
						legacyCacheRead = (row.legacy_cost_usd * row.legacy_cache_read) / totalTokens;
						legacyCacheWrite = (row.legacy_cost_usd * row.legacy_cache_write) / totalTokens;
					} else {
						legacyInput = 0;
						legacyOutput = 0;
						legacyCacheRead = 0;
						legacyCacheWrite = 0;
					}
				}

				// Combine recorded parts with the legacy fallback.
				const costInput = row.rec_input + legacyInput;
				const costOutput = row.rec_output + legacyOutput;
				const costCacheRead = row.rec_cache_read + legacyCacheRead;
				const costCacheWrite = row.rec_cache_write + legacyCacheWrite;

				return {
					date: row.date,
					model_id: row.model_id,
					cost_usd: row.cost_usd,
					cost_input_usd: costInput,
					cost_output_usd: costOutput,
					cost_cache_read_usd: costCacheRead,
					cost_cache_write_usd: costCacheWrite,
					tokens_in: row.tokens_in,
					tokens_out: row.tokens_out,
					cache_read: row.cache_read,
					cache_write: row.cache_write,
				};
			});

			// Build response with all queries populated
			const apiUsageBuckets = summarizeApiUsage(_db, fromISO, toISO);
			const apiUsageTotals = {
				tokens_in: 0,
				tokens_out: 0,
				cache_read: 0,
				cache_write: 0,
				cost_usd: 0,
				request_count: 0,
				error_count: 0,
			};
			for (const bucket of apiUsageBuckets) {
				apiUsageTotals.tokens_in += bucket.tokens_in;
				apiUsageTotals.tokens_out += bucket.tokens_out;
				apiUsageTotals.cache_read += bucket.cache_read;
				apiUsageTotals.cache_write += bucket.cache_write;
				apiUsageTotals.cost_usd += bucket.cost_usd;
				apiUsageTotals.request_count += bucket.request_count;
				apiUsageTotals.error_count += bucket.error_count;
			}
			const response: MetricsResponse = {
				tokens: {
					byModel: (byModelRows || []).map((row) => ({
						...row,
						substituted_turns: row.substituted_turns ?? 0,
						substituted_tokens: row.substituted_tokens ?? 0,
						substituted_cost_usd: row.substituted_cost_usd ?? 0,
					})),
					costByModelTimeline: costByModelTimelineWithComponents,
					byProvider,
					fallbackAttribution,
					totals: {
						tokens_in: totalsRow?.tokens_in ?? 0,
						tokens_out: totalsRow?.tokens_out ?? 0,
						cache_read: totalsRow?.cache_read ?? 0,
						cache_write: totalsRow?.cache_write ?? 0,
						cost_usd: totalsRow?.cost_usd ?? 0,
						turn_count: totalsRow?.turn_count ?? 0,
						error_count: totalsRow?.error_count ?? 0,
					},
				},
				relay: {
					byHost: relayByHost,
					byKind: relayByKind,
					recentCycles: recentCyclesRows.map((row) => ({
						direction: row.direction,
						peer_site_id: row.peer_site_id,
						kind: row.kind,
						latency_ms: row.latency_ms,
						success: row.success === 1,
						expired: row.expired === 1,
						created_at: row.created_at,
					})),
					totals: relayTotals,
				},
				context: {
					totals: {
						last_cache_hit_rate: lastCacheHitRow?.cache_hit_rate ?? 0,
						budget_pressure_count: contextTotalsRow?.budget_pressure_count ?? 0,
						avg_truncated_messages: contextTotalsRow?.avg_truncated_messages ?? 0,
						total_turns_with_debug: contextTotalsRow?.total_turns_with_debug ?? 0,
					},
					timeline: contextTimelineRows.map((row) => ({
						date: row.date,
						cache_hit_rate: row.cache_hit_rate ?? null,
						budget_pressure_pct: row.budget_pressure_pct ?? 0,
						avg_context_utilization: row.avg_context_utilization ?? null,
					})),
				},
				apiUsage: { byEndpoint: apiUsageBuckets, totals: apiUsageTotals },
			};

			return c.json(response);
		} catch (error) {
			const message = error instanceof Error ? error.message : "Unknown error";
			return c.json(
				{
					error: "Failed to get metrics",
					details: message,
				},
				500,
			);
		}
	});

	return app;
}
