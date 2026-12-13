/**
 * Settings › Models server surface (2026-11-21-model-routing.md §9.3,
 * 2026-11-21-model-catalog.md §9). This route backs the operator page that
 * manages cluster-synced routing PREFERENCES — route priority per logical
 * model, operator drains, refusal-fallback policy, cluster default fallback
 * list + roles, and alias overrides — against the read-only per-host route
 * SUPPLY advertised in `hosts.models`.
 *
 * Health is per-host and NOT synced: each host's {@link ModelRouter} keeps its
 * own in-memory `RouteHealth` registry. The assembly reads the local router for
 * routes this host serves, and asks every other live host for ITS snapshot over
 * the authenticated `route_health` durable-work kind ({@link RelayRouteHealth}).
 * Remote snapshots are observational only: they are cached in memory here for
 * display, never written to the circuit breaker, routing preferences, or
 * `hosts.models`. Pages are served stale-while-revalidate: a cached peer
 * snapshot is returned immediately and refreshed in the background, and only a
 * cold peer (no snapshot yet) holds the response for a bounded wait. A snapshot
 * stays on display, with its `health_observed_at` age, for as long as the
 * peer's heartbeat is fresh; a stale heartbeat drops it. A late `route_health`
 * reply is still consumed and cached. Every `"unknown"` route carries a
 * `health_unknown_reason` saying why. A fresh heartbeat never stands in for an
 * observation.
 *
 * All preference writes go through the change-log outbox (invariant #1): the
 * three tables are synced LWW, so an edit on any host propagates cluster-wide.
 */

import type { Database } from "bun:sqlite";
import {
	analyzeModelReferences,
	findClusterConfigKeyByKey,
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
	findModelAliasIncludingDeleted,
	findModelRoutingRule,
	findModelRoutingRuleIncludingDeleted,
	findRouteDrainIncludingDeleted,
	getEffectiveModelGroups,
	getSiteId,
	getStoredModelGroups,
	getStoredPromptAdditions,
	insertRow,
	isHostFresh,
	listHostSiteIdNameAndModels,
	listHostsWithLiveness,
	listModelAliases,
	listModelRoutingRules,
	listRouteDrains,
	saveStoredModelGroups,
	saveStoredPromptAdditions,
	softDelete,
	updateRow,
} from "@bound/core";
import { type ModelRouter, normalizeModelKey } from "@bound/llm";
import {
	isReasoningEffortLevel,
	isValidModelRoleName,
	type Logger,
	type ModelFallbackPolicy,
	modelGroupIdSchema,
	parseClusterEffortConfig,
	promptAdditionSchema,
	REASONING_EFFORT_LEVELS,
	ROUTING_DEFAULT_EFFORT_KEY,
	ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
	ROUTING_MODEL_EFFORTS_KEY,
	ROUTING_MODEL_ROLES_KEY,
	type RouteHealthSnapshot,
} from "@bound/shared";
import { Hono } from "hono";
import { z } from "zod";
import { modelRoleModality, routeMatchesModality } from "../../lib/model-modality";
import {
	collectSupply,
	disambiguateDisplayNames,
	type RouteHealthUnknownReason,
	type RouteSupply,
	resolveModelDisplayName,
} from "../lib/model-supply";

/** PUT /model-groups/:id body (#568). `excluded` only applies to family-seeded groups. */
const modelGroupBodySchema = z
	.object({
		label: z.string().max(120).optional(),
		members: z.array(z.string().min(1).max(256)).max(1000).default([]),
		excluded: z.array(z.string().min(1).max(256)).max(1000).default([]),
	})
	.strict();

/** POST /prompt-additions/:id/{attach,detach} body: exactly one target. */
const attachmentBodySchema = z
	.object({
		group: modelGroupIdSchema.optional(),
		model: z.string().min(1).max(256).optional(),
	})
	.strict()
	.refine((b) => (b.group === undefined) !== (b.model === undefined));

/**
 * A dormant `route_order` entry whose RouteId is advertised nowhere. The UI
 * labels it by host name and provider parsed from the RouteId, never by the
 * RouteId itself; `route_id` is kept only as the removal key.
 */
interface StaleRoute {
	route_id: string;
	/** Host name for the RouteId's site, or null when no hosts row knows it. */
	host_name: string | null;
	provider: string | null;
}

/** The per-model block the Settings page renders. */
interface ModelSettings {
	logical_model: string;
	/**
	 * The one user-facing name for this logical model (spec §2.1). Chosen across
	 * routes by {@link resolveModelDisplayName} so the UI never shows the internal
	 * grouping key; falls back to the logical model id only when no route names it.
	 */
	display_name: string;
	route_order: string[] | null;
	fallback_policy: ModelFallbackPolicy;
	routes: RouteSupply[];
	stale_routes: StaleRoute[];
}

/**
 * Parse a persisted fallback policy, validating its full discriminated shape.
 * A malformed row never throws: unparseable JSON or an unknown mode reads as
 * `auto`; a `custom` row whose `models` is not an array reads as an empty
 * custom list, and non-string entries are dropped.
 */
function parseFallbackPolicy(raw: string | null): ModelFallbackPolicy {
	if (!raw) return { mode: "auto" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { mode: "auto" };
	}
	if (!parsed || typeof parsed !== "object") return { mode: "auto" };
	const mode = (parsed as { mode?: unknown }).mode;
	if (mode === "auto") return { mode: "auto" };
	if (mode === "never") return { mode: "never" };
	if (mode === "custom") {
		const models = (parsed as { models?: unknown }).models;
		return {
			mode: "custom",
			models: Array.isArray(models) ? models.filter((m): m is string => typeof m === "string") : [],
		};
	}
	return { mode: "auto" };
}

/**
 * Find a fallback cycle that saving `models` as `logical`'s custom list would
 * create, walking every other persisted custom policy. Returns the cycle path
 * (starting and ending at `logical`), or null when the graph stays acyclic.
 */
function findFallbackCycle(
	logical: string,
	models: string[],
	policies: Map<string, string[]>,
): string[] | null {
	const edges = (node: string): string[] =>
		node === logical ? models : (policies.get(node) ?? []);
	const visited = new Set<string>();
	const path: string[] = [logical];
	const walk = (node: string): boolean => {
		for (const next of edges(node)) {
			if (next === logical) {
				path.push(next);
				return true;
			}
			if (visited.has(next)) continue;
			visited.add(next);
			path.push(next);
			if (walk(next)) return true;
			path.pop();
		}
		return false;
	};
	return walk(logical) ? path : null;
}

function parseRouteOrder(raw: string | null): string[] | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) return parsed;
	} catch {
		// fall through
	}
	return null;
}

/** Validate a client-supplied fallback policy; null when the payload is malformed. */
function validateFallbackPolicy(body: unknown): ModelFallbackPolicy | null {
	if (!body || typeof body !== "object") return null;
	const mode = (body as { mode?: unknown }).mode;
	if (mode === "auto") return { mode: "auto" };
	if (mode === "never") return { mode: "never" };
	if (mode === "custom") {
		const models = (body as { models?: unknown }).models;
		if (!Array.isArray(models) || !models.every((m) => typeof m === "string")) return null;
		return { mode: "custom", models };
	}
	return null;
}

/**
 * Local health for a RouteId via the router, or `"unknown"` when the router has
 * no backend with that RouteId (remote-only route, or no router handle).
 */
function localHealth(
	router: ModelRouter | null,
	routeId: string,
): { health: RouteSupply["health"]; next_trial_at: number | null } {
	if (!router) return { health: "unknown", next_trial_at: null };
	for (const backend of router.listBackends()) {
		if (router.getRouteId(backend.id) !== routeId) continue;
		const state = router.getRouteHealthState(backend.id);
		if (state.status === "backoff") {
			return { health: "backoff", next_trial_at: state.next_trial_at };
		}
		return { health: state.status, next_trial_at: null };
	}
	return { health: "unknown", next_trial_at: null };
}

/**
 * Ask `targetSiteId` for its own route-health snapshot, bounded by `timeoutMs`.
 * Wired from the CLI start path over the `route_health` durable-work kind.
 * Throws on any failure; the caller reports the peer's routes as `unknown`.
 * When the foreground wait expires, a reply that still lands within the
 * request's TTL is handed to `onLateReply` instead of being left pending.
 */
export type RelayRouteHealth = (
	targetSiteId: string,
	timeoutMs: number,
	options?: { onLateReply?: (snapshot: RouteHealthSnapshot) => void },
) => Promise<RouteHealthSnapshot>;

export interface RoutingRoutesOptions {
	/** Peer snapshot reader. Absent → every remote route reports `unknown`. */
	relayRouteHealth?: RelayRouteHealth;
	/** Injectable clock for tests. */
	clock?: () => number;
	/** Per-peer request bound. */
	remoteTimeoutMs?: number;
	/** A peer is asked again at most once per this window, measured from the last attempt. */
	snapshotReuseMs?: number;
	/**
	 * Peers whose heartbeat is older than this are not asked (they cannot
	 * answer), and their cached snapshot is dropped.
	 */
	hostLivenessMs?: number;
	/** Peer fetch failures are logged here (once per retry window per peer). */
	logger?: Logger;
}

/** Default per-peer request bound for a routing snapshot. */
const REMOTE_HEALTH_TIMEOUT_MS = 4_000;
/** Default retry window for a peer snapshot. */
const REMOTE_HEALTH_REUSE_MS = 15_000;
/** Matches the relay router's liveness threshold (spec R-RT8). */
const REMOTE_HEALTH_HOST_LIVENESS_MS = 5 * 60_000;
/** Slack on top of the relay's own bound before the cache stops waiting. */
const REMOTE_HEALTH_WAIT_SLACK_MS = 250;

interface ObservedRouteHealth {
	health: "healthy" | "backoff" | "half_open";
	next_trial_at: number | null;
}

interface PeerObservation {
	/** Receipt time on THIS host's clock. */
	observedAt: number;
	/** When the request that produced this observation was sent (this host's clock). */
	requestedAt: number;
	routes: Map<string, ObservedRouteHealth>;
}

interface PeerFailure {
	reason: "fetch_failed" | "fetch_timed_out";
	error: string;
}

/** What the cache knows about one live peer. */
interface PeerView {
	observation: PeerObservation | null;
	/** The last attempt's failure, cleared by the next successful observation. */
	failure: PeerFailure | null;
}

const WAIT_TIMEOUT_MESSAGE = "route_health timeout";

function classifyFailure(error: unknown): PeerFailure {
	const message = error instanceof Error ? error.message : String(error);
	return {
		reason: /timeout/i.test(message) ? "fetch_timed_out" : "fetch_failed",
		error: message,
	};
}

/**
 * In-memory, display-only cache of peer route-health snapshots. One request per
 * peer is in flight at a time; concurrent page loads share it. A peer is asked
 * at most once per `reuseMs`, measured from the last attempt whether it
 * succeeded, failed, or timed out, so an unreachable peer costs one relay (and
 * one log line) per window rather than one per page load.
 *
 * Reads are stale-while-revalidate: a peer with a cached snapshot is served from
 * it at once while a refresh runs in the background; only a peer with no
 * snapshot holds the read, bounded by the request timeout. A failed refresh
 * keeps the previous snapshot. Snapshots do not age out here — the caller drops
 * a peer whose heartbeat went stale via {@link forget}. A reply that arrives
 * after the wait is recorded unless a newer request already produced one.
 */
class PeerHealthCache {
	private observations = new Map<string, PeerObservation>();
	private failures = new Map<string, PeerFailure>();
	private lastAttemptAt = new Map<string, number>();
	private inflight = new Map<string, Promise<void>>();

	constructor(
		private relay: RelayRouteHealth,
		private clock: () => number,
		private timeoutMs: number,
		private reuseMs: number,
		private logger?: Logger,
	) {}

	async collect(siteIds: Iterable<string>): Promise<Map<string, PeerView>> {
		const ids = [...siteIds];
		const pending: Promise<void>[] = [];
		for (const id of ids) {
			const cached = this.observations.has(id);
			const existing = this.inflight.get(id);
			if (existing) {
				if (!cached) pending.push(existing);
				continue;
			}
			const attemptedAt = this.lastAttemptAt.get(id);
			if (attemptedAt !== undefined && this.clock() - attemptedAt < this.reuseMs) continue;
			const run = this.refresh(id);
			// Cached → revalidate in the background; cold → bounded wait.
			if (!cached) pending.push(run);
		}
		await Promise.all(pending);
		const out = new Map<string, PeerView>();
		for (const id of ids) {
			out.set(id, {
				observation: this.observations.get(id) ?? null,
				failure: this.failures.get(id) ?? null,
			});
		}
		return out;
	}

	/** Drop everything known about a peer (its heartbeat went stale). */
	forget(siteId: string): void {
		this.observations.delete(siteId);
		this.failures.delete(siteId);
		this.lastAttemptAt.delete(siteId);
	}

	/** Store a snapshot unless a newer request already produced an observation. */
	private record(siteId: string, requestedAt: number, snapshot: RouteHealthSnapshot): void {
		const existing = this.observations.get(siteId);
		if (existing && existing.requestedAt > requestedAt) return;
		const observedAt = this.clock();
		const routes = new Map<string, ObservedRouteHealth>();
		for (const r of snapshot.routes) {
			routes.set(r.route_id, {
				health: r.status,
				next_trial_at:
					r.status === "backoff" && r.next_trial_in_ms !== null
						? observedAt + r.next_trial_in_ms
						: null,
			});
		}
		this.observations.set(siteId, { observedAt, requestedAt, routes });
		this.failures.delete(siteId);
	}

	private refresh(siteId: string): Promise<void> {
		const existing = this.inflight.get(siteId);
		if (existing) return existing;
		const requestedAt = this.clock();
		this.lastAttemptAt.set(siteId, requestedAt);
		const run = (async () => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const snapshot = await Promise.race([
					this.relay(siteId, this.timeoutMs, {
						onLateReply: (late) => this.record(siteId, requestedAt, late),
					}),
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error(WAIT_TIMEOUT_MESSAGE)),
							this.timeoutMs + REMOTE_HEALTH_WAIT_SLACK_MS,
						);
					}),
				]);
				this.record(siteId, requestedAt, snapshot);
			} catch (error) {
				// Unavailable peer: keep the previous observation and say why.
				const failure = classifyFailure(error);
				this.failures.set(siteId, failure);
				this.logger?.warn("[routing] peer route_health fetch failed", {
					peerSiteId: siteId,
					timeoutMs: this.timeoutMs,
					reason: failure.reason,
					error: failure.error,
					servingCachedSnapshot: this.observations.has(siteId),
				});
			} finally {
				if (timer) clearTimeout(timer);
				this.inflight.delete(siteId);
			}
		})();
		this.inflight.set(siteId, run);
		return run;
	}
}

export function createRoutingRoutes(
	db: Database,
	siteId: string,
	modelRouter: ModelRouter | null,
	options: RoutingRoutesOptions = {},
) {
	const clock = options.clock ?? Date.now;
	const hostLivenessMs = options.hostLivenessMs ?? REMOTE_HEALTH_HOST_LIVENESS_MS;
	const peerHealth = options.relayRouteHealth
		? new PeerHealthCache(
				options.relayRouteHealth,
				clock,
				options.remoteTimeoutMs ?? REMOTE_HEALTH_TIMEOUT_MS,
				options.snapshotReuseMs ?? REMOTE_HEALTH_REUSE_MS,
				options.logger,
			)
		: null;

	/**
	 * Peer views for every live remote host that advertises routes, plus the set
	 * of advertising peers whose heartbeat is stale (their snapshots are dropped).
	 */
	async function collectPeerHealth(
		supply: Map<string, RouteSupply[]>,
	): Promise<{ views: Map<string, PeerView>; stale: Set<string> }> {
		const stale = new Set<string>();
		if (!peerHealth) return { views: new Map(), stale };
		const localSite = resolveSiteId();
		const advertising = new Set<string>();
		for (const routes of supply.values()) {
			for (const r of routes) if (r.site_id !== localSite) advertising.add(r.site_id);
		}
		const now = clock();
		const live: string[] = [];
		for (const h of listHostsWithLiveness(db)) {
			if (!advertising.has(h.site_id)) continue;
			if (isHostFresh(h, now, hostLivenessMs)) live.push(h.site_id);
			else stale.add(h.site_id);
		}
		for (const id of advertising) {
			if (!live.includes(id)) stale.add(id);
		}
		for (const id of stale) peerHealth.forget(id);
		return { views: await peerHealth.collect(live), stale };
	}

	/** Health fields for a remote route from the peer's cached view. */
	function remoteHealth(
		r: RouteSupply,
		peers: { views: Map<string, PeerView>; stale: Set<string> },
	): Pick<
		RouteSupply,
		"health" | "next_trial_at" | "health_source" | "health_observed_at" | "health_unknown_reason"
	> {
		const unknown = (reason: RouteHealthUnknownReason) => ({
			health: "unknown" as const,
			next_trial_at: null,
			health_source: null,
			health_observed_at: null,
			health_unknown_reason: reason,
		});
		if (!peerHealth) return unknown("peer_health_unavailable");
		if (peers.stale.has(r.site_id)) return unknown("heartbeat_stale");
		const view = peers.views.get(r.site_id);
		const observation = view?.observation;
		if (observation) {
			const observed = observation.routes.get(r.route_id);
			if (!observed) return unknown("route_not_in_snapshot");
			return {
				health: observed.health,
				next_trial_at: observed.next_trial_at,
				health_source: "remote",
				health_observed_at: observation.observedAt,
				health_unknown_reason: null,
			};
		}
		return unknown(view?.failure?.reason ?? "no_snapshot_yet");
	}

	function resolveSiteId(): string {
		return siteId || getSiteId(db);
	}

	// Upsert a model_routing_rules row, carrying forward the untouched column.
	function upsertRule(
		logical: string,
		patch: { route_order?: string | null; fallback_policy?: string | null },
	): void {
		const site = resolveSiteId();
		const existing = findModelRoutingRuleIncludingDeleted(db, logical);
		if (existing) {
			updateRow(db, "model_routing_rules", logical, { ...patch, deleted: 0 }, site);
		} else {
			insertRow(
				db,
				"model_routing_rules",
				{
					logical_model: logical,
					route_order: patch.route_order ?? null,
					fallback_policy: patch.fallback_policy ?? null,
					deleted: 0,
					modified_at: new Date().toISOString(),
				},
				site,
			);
		}
	}

	// Upsert a cluster_config JSON row, un-tombstoning a soft-deleted key.
	function upsertClusterConfig(key: string, value: unknown): void {
		const site = resolveSiteId();
		if (findClusterConfigKeyByKeyIncludingDeleted(db, key)) {
			updateRow(db, "cluster_config", key, { value: JSON.stringify(value), deleted: 0 }, site);
		} else {
			insertRow(
				db,
				"cluster_config",
				{ key, value: JSON.stringify(value), modified_at: new Date().toISOString(), deleted: 0 },
				site,
			);
		}
	}
	const app = new Hono()

		// GET /models — the full Settings › Models assembly.
		.get("/models", async (c) => {
			try {
				const supply = collectSupply(db);
				const peers = await collectPeerHealth(supply);
				const localSite = resolveSiteId();
				const drainRows = new Map(listRouteDrains(db).map((d) => [d.route_id, d]));
				const rules = new Map(listModelRoutingRules(db).map((r) => [r.logical_model, r]));
				const report = analyzeModelReferences(db, normalizeModelKey);
				const staleByModel = new Map<string, StaleRoute[]>();
				const hostNameBySite = new Map(
					listHostSiteIdNameAndModels(db).map((h) => [h.site_id, h.host_name]),
				);
				for (const s of report.staleRouteOrderEntries) {
					const list = staleByModel.get(s.logicalModel) ?? [];
					const [siteId, provider] = s.routeId.split(":");
					list.push({
						route_id: s.routeId,
						host_name: (siteId && hostNameBySite.get(siteId)) || null,
						provider: provider || null,
					});
					staleByModel.set(s.logicalModel, list);
				}

				// The union of logical models that either have supply or carry a rule.
				const models = new Set<string>([...supply.keys(), ...rules.keys()]);
				const out: ModelSettings[] = [];
				for (const logical of models) {
					const rule = rules.get(logical);
					const routeOrder = parseRouteOrder(rule?.route_order ?? null);
					const routes = (supply.get(logical) ?? []).map((r): RouteSupply => {
						const d = drainRows.get(r.route_id);
						const base = {
							...r,
							drained: d !== undefined,
							drain_reason: d?.reason ?? null,
							drained_at: d?.drained_at ?? null,
						};
						if (r.site_id === localSite) {
							const health = localHealth(modelRouter, r.route_id);
							const isUnknown = health.health === "unknown";
							return {
								...base,
								health: health.health,
								next_trial_at: health.next_trial_at,
								health_source: isUnknown ? null : "local",
								health_observed_at: isUnknown ? null : clock(),
								health_unknown_reason: isUnknown ? "no_local_backend" : null,
							};
						}
						return { ...base, ...remoteHealth(r, peers) };
					});
					// Order routes by the model's declared route_order; unordered routes
					// fall to the end, local-before-remote then lexicographical by RouteId
					// (mirrors the router's default ranking, §5.2). With no route_order the
					// whole list follows the default tie-break.
					const rank = new Map((routeOrder ?? []).map((id, i) => [id, i]));
					routes.sort((a, b) => {
						const ra = rank.get(a.route_id) ?? Number.POSITIVE_INFINITY;
						const rb = rank.get(b.route_id) ?? Number.POSITIVE_INFINITY;
						if (ra !== rb) return ra - rb;
						// Tie-break: local (this host's siteId) before remote, then by RouteId.
						const aLocal = a.site_id === localSite ? 0 : 1;
						const bLocal = b.site_id === localSite ? 0 : 1;
						if (aLocal !== bLocal) return aLocal - bLocal;
						return a.route_id < b.route_id ? -1 : a.route_id > b.route_id ? 1 : 0;
					});
					out.push({
						logical_model: logical,
						display_name: resolveModelDisplayName(logical, routes),
						route_order: routeOrder,
						fallback_policy: parseFallbackPolicy(rule?.fallback_policy ?? null),
						routes,
						stale_routes: staleByModel.get(logical) ?? [],
					});
				}
				disambiguateDisplayNames(out);
				out.sort(
					(a, b) =>
						a.display_name.localeCompare(b.display_name, undefined, { sensitivity: "base" }) ||
						(a.logical_model < b.logical_model ? -1 : a.logical_model > b.logical_model ? 1 : 0),
				);
				return c.json({ models: out });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to assemble routing settings", details: message }, 500);
			}
		})

		// GET /references — stale/dangling reference report for the cleanup surfaces.
		.get("/references", (c) => {
			try {
				return c.json(analyzeModelReferences(db, normalizeModelKey));
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to analyze references", details: message }, 500);
			}
		})

		// PUT /models/:logical/route-order — reorder a model's preferred routes.
		.put("/models/:logical/route-order", async (c) => {
			const logical = c.req.param("logical");
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			const order = (body as { route_order?: unknown }).route_order;
			if (!Array.isArray(order) || !order.every((x) => typeof x === "string")) {
				return c.json({ error: "route_order must be an array of RouteId strings" }, 400);
			}
			const advertised = new Set((collectSupply(db).get(logical) ?? []).map((r) => r.route_id));
			const existingOrder = parseRouteOrder(findModelRoutingRule(db, logical)?.route_order ?? null);
			const known = new Set([...advertised, ...(existingOrder ?? [])]);
			const unknown = (order as string[]).find((id) => !known.has(id));
			if (unknown !== undefined) {
				return c.json({ error: `Unknown route "${unknown}" for model "${logical}"` }, 422);
			}
			try {
				upsertRule(logical, { route_order: JSON.stringify(order) });
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to set route order", details: message }, 500);
			}
		})

		// PUT /models/:logical/fallback-policy — set the refusal-fallback policy.
		.put("/models/:logical/fallback-policy", async (c) => {
			const logical = c.req.param("logical");
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			let policy = validateFallbackPolicy(body);
			if (!policy) {
				return c.json({ error: "Invalid fallback policy" }, 400);
			}
			if (policy.mode === "custom") {
				if (policy.models.includes(logical)) {
					return c.json({ error: `Model "${logical}" cannot fall back to itself` }, 422);
				}
				const prior = parseFallbackPolicy(
					findModelRoutingRule(db, logical)?.fallback_policy ?? null,
				);
				const priorModels = new Set(prior.mode === "custom" ? prior.models : []);
				const supplied = collectSupply(db);
				const unknown = policy.models.find((m) => !supplied.has(m) && !priorModels.has(m));
				if (unknown !== undefined) {
					return c.json({ error: `Unknown fallback model "${unknown}"` }, 422);
				}
				const incompatible = policy.models.find((m) => {
					const routes = supplied.get(m);
					return routes && !routes.some((r) => routeMatchesModality(r, "chat"));
				});
				if (incompatible !== undefined) {
					return c.json({ error: `Fallback model "${incompatible}" has no chat route` }, 422);
				}
				const persisted = new Map<string, string[]>();
				for (const rule of listModelRoutingRules(db)) {
					const p = parseFallbackPolicy(rule.fallback_policy ?? null);
					if (p.mode === "custom") persisted.set(rule.logical_model, p.models);
				}
				const cycle = findFallbackCycle(logical, policy.models, persisted);
				if (cycle) {
					return c.json({ error: `Fallback cycle detected: ${cycle.join(" -> ")}` }, 400);
				}
				if (policy.models.length === 0) policy = { mode: "never" };
			}
			try {
				upsertRule(logical, { fallback_policy: JSON.stringify(policy) });
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to set fallback policy", details: message }, 500);
			}
		})

		// POST /routes/:routeId/drain — drain a route (exclude from candidates).
		.post("/routes/:routeId/drain", async (c) => {
			const routeId = c.req.param("routeId");
			const advertised = [...collectSupply(db).values()].some((routes) =>
				routes.some((r) => r.route_id === routeId),
			);
			if (!advertised) {
				return c.json({ error: `Unknown route "${routeId}"` }, 422);
			}
			let reason: string | null = null;
			try {
				const body = (await c.req.json()) as { reason?: unknown };
				if (typeof body.reason === "string" && body.reason.trim()) reason = body.reason.trim();
			} catch {
				// No body is fine — drain with a null reason.
			}
			try {
				const site = resolveSiteId();
				const existing = findRouteDrainIncludingDeleted(db, routeId);
				if (existing) {
					updateRow(
						db,
						"route_drains",
						routeId,
						{ drained_at: new Date().toISOString(), reason, deleted: 0 },
						site,
					);
				} else {
					insertRow(
						db,
						"route_drains",
						{
							route_id: routeId,
							drained_at: new Date().toISOString(),
							reason,
							deleted: 0,
							modified_at: new Date().toISOString(),
						},
						site,
					);
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to drain route", details: message }, 500);
			}
		})

		// DELETE /routes/:routeId/drain — un-drain (re-enable) a route.
		.delete("/routes/:routeId/drain", (c) => {
			const routeId = c.req.param("routeId");
			try {
				if (findRouteDrainIncludingDeleted(db, routeId)) {
					softDelete(db, "route_drains", routeId, resolveSiteId());
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to un-drain route", details: message }, 500);
			}
		})

		// PUT /aliases/:providerKey — assign (or deliberately ungroup) a provider model.
		.put("/aliases/:providerKey", async (c) => {
			const providerKey = c.req.param("providerKey");
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			const logical = (body as { logical_model?: unknown }).logical_model;
			// null is a valid, deliberate "keep ungrouped" mapping; a string assigns it.
			if (logical !== null && typeof logical !== "string") {
				return c.json({ error: "logical_model must be a string or null" }, 400);
			}
			try {
				const site = resolveSiteId();
				const existing = findModelAliasIncludingDeleted(db, providerKey);
				if (existing) {
					updateRow(db, "model_aliases", providerKey, { logical_model: logical, deleted: 0 }, site);
				} else {
					insertRow(
						db,
						"model_aliases",
						{
							provider_key: providerKey,
							logical_model: logical,
							deleted: 0,
							modified_at: new Date().toISOString(),
						},
						site,
					);
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to set alias", details: message }, 500);
			}
		})

		// DELETE /aliases/:providerKey — clear an alias override.
		.delete("/aliases/:providerKey", (c) => {
			const providerKey = c.req.param("providerKey");
			try {
				if (findModelAliasIncludingDeleted(db, providerKey)) {
					softDelete(db, "model_aliases", providerKey, resolveSiteId());
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to clear alias", details: message }, 500);
			}
		})

		// PUT /cluster-defaults — the cluster default fallback list, model roles,
		// and runtime effort controls.
		.put("/cluster-defaults", async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			if (typeof body !== "object" || body === null || Array.isArray(body)) {
				return c.json({ error: "Request body must be a JSON object" }, 400);
			}
			const fallback = (body as { default_fallback_models?: unknown }).default_fallback_models;
			const roles = (body as { roles?: unknown }).roles;
			// Runtime effort controls (§5.6). `default_effort`: a level sets it, null
			// clears it. `model_efforts`: a patch keyed by logical model — a level sets
			// that entry, null clears it, absent keys keep their stored value.
			const defaultEffort = (body as { default_effort?: unknown }).default_effort;
			const modelEfforts = (body as { model_efforts?: unknown }).model_efforts;
			if (defaultEffort !== undefined && defaultEffort !== null) {
				if (!isReasoningEffortLevel(defaultEffort)) {
					return c.json(
						{
							error: `default_effort must be null or one of: ${REASONING_EFFORT_LEVELS.join(", ")}`,
						},
						400,
					);
				}
			}
			if (modelEfforts !== undefined) {
				if (
					typeof modelEfforts !== "object" ||
					modelEfforts === null ||
					Array.isArray(modelEfforts)
				) {
					return c.json({ error: "model_efforts must be an object" }, 400);
				}
				for (const [model, effort] of Object.entries(modelEfforts as Record<string, unknown>)) {
					if (model.length === 0) {
						return c.json({ error: "model_efforts keys must be non-empty logical models" }, 400);
					}
					if (effort !== null && !isReasoningEffortLevel(effort)) {
						return c.json(
							{
								error: `model_efforts["${model}"] must be null or one of: ${REASONING_EFFORT_LEVELS.join(", ")}`,
							},
							400,
						);
					}
				}
			}
			if (fallback !== undefined) {
				if (!Array.isArray(fallback) || !fallback.every((m) => typeof m === "string")) {
					return c.json({ error: "default_fallback_models must be an array of strings" }, 400);
				}
			}
			if (roles !== undefined) {
				if (typeof roles !== "object" || roles === null || Array.isArray(roles)) {
					return c.json({ error: "roles must be an object" }, 400);
				}
				// Built-in roles and custom aliases share one map. Names must be
				// non-empty and free of the `@` RouteId-pin syntax; targets must be strings.
				for (const [name, target] of Object.entries(roles as Record<string, unknown>)) {
					if (!isValidModelRoleName(name)) {
						return c.json(
							{ error: `Invalid role/alias name "${name}": must be non-empty and contain no '@'` },
							400,
						);
					}
					if (typeof target !== "string") {
						return c.json(
							{ error: `Role/alias "${name}" must map to a string logical model` },
							400,
						);
					}
				}
			}
			if (fallback !== undefined || roles !== undefined) {
				const supplied = collectSupply(db);
				const parseStored = (key: string): unknown => {
					try {
						const raw = findClusterConfigValueByKey(db, key)?.value;
						return raw ? JSON.parse(raw) : null;
					} catch {
						return null;
					}
				};
				if (roles !== undefined) {
					const stored = (parseStored(ROUTING_MODEL_ROLES_KEY) ?? {}) as Record<string, unknown>;
					for (const [name, target] of Object.entries(roles as Record<string, string>)) {
						if (target === "") continue;
						const routes = supplied.get(target);
						const modality = modelRoleModality(name);
						if (routes && modality && !routes.some((r) => routeMatchesModality(r, modality))) {
							return c.json(
								{ error: `Role "${name}" requires a ${modality} route on "${target}"` },
								422,
							);
						}
						if (routes || stored[name] === target) continue;
						return c.json({ error: `Role/alias "${name}" targets unknown model "${target}"` }, 422);
					}
				}
				if (fallback !== undefined) {
					const stored = parseStored(ROUTING_DEFAULT_FALLBACK_MODELS_KEY);
					const prior = new Set(Array.isArray(stored) ? stored : []);
					const unknown = (fallback as string[]).find((m) => !supplied.has(m) && !prior.has(m));
					if (unknown !== undefined) {
						return c.json({ error: `Unknown default fallback model "${unknown}"` }, 422);
					}
					const incompatible = (fallback as string[]).find((m) => {
						const routes = supplied.get(m);
						return routes && !routes.some((r) => routeMatchesModality(r, "chat"));
					});
					if (incompatible !== undefined) {
						return c.json(
							{ error: `Default fallback model "${incompatible}" has no chat route` },
							422,
						);
					}
				}
			}
			let nextModelEfforts: Record<string, string> | undefined;
			if (modelEfforts !== undefined) {
				const stored = parseClusterEffortConfig(
					null,
					findClusterConfigValueByKey(db, ROUTING_MODEL_EFFORTS_KEY)?.value,
				).modelEfforts;
				const supplied = collectSupply(db);
				nextModelEfforts = { ...stored };
				for (const [model, effort] of Object.entries(modelEfforts as Record<string, unknown>)) {
					if (effort === null) {
						delete nextModelEfforts[model];
						continue;
					}
					// Same rule as role targets: a key must name an advertised logical
					// model, unless it is already stored (re-saving a dormant entry).
					if (!supplied.has(model) && stored[model] === undefined) {
						return c.json({ error: `model_efforts targets unknown model "${model}"` }, 422);
					}
					nextModelEfforts[model] = effort as string;
				}
			}
			try {
				if (fallback !== undefined) {
					upsertClusterConfig(ROUTING_DEFAULT_FALLBACK_MODELS_KEY, fallback);
				}
				if (defaultEffort !== undefined) {
					if (defaultEffort === null) {
						if (findClusterConfigKeyByKey(db, ROUTING_DEFAULT_EFFORT_KEY)) {
							softDelete(db, "cluster_config", ROUTING_DEFAULT_EFFORT_KEY, resolveSiteId());
						}
					} else {
						upsertClusterConfig(ROUTING_DEFAULT_EFFORT_KEY, defaultEffort);
					}
				}
				if (nextModelEfforts !== undefined) {
					upsertClusterConfig(ROUTING_MODEL_EFFORTS_KEY, nextModelEfforts);
				}
				if (roles !== undefined) {
					upsertClusterConfig(ROUTING_MODEL_ROLES_KEY, roles);
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to set cluster defaults", details: message }, 500);
			}
		})

		// GET /cluster-defaults — the current default fallback list + roles + aliases.
		.get("/cluster-defaults", (c) => {
			try {
				const fbRow = findClusterConfigValueByKey(db, ROUTING_DEFAULT_FALLBACK_MODELS_KEY);
				const rolesRow = findClusterConfigValueByKey(db, ROUTING_MODEL_ROLES_KEY);
				const parse = (raw: string | undefined): unknown => {
					if (!raw) return null;
					try {
						return JSON.parse(raw);
					} catch {
						return null;
					}
				};
				const efforts = parseClusterEffortConfig(
					findClusterConfigValueByKey(db, ROUTING_DEFAULT_EFFORT_KEY)?.value,
					findClusterConfigValueByKey(db, ROUTING_MODEL_EFFORTS_KEY)?.value,
				);
				return c.json({
					default_fallback_models: parse(fbRow?.value) ?? [],
					roles: parse(rolesRow?.value) ?? {},
					default_effort: efforts.defaultEffort ?? null,
					model_efforts: efforts.modelEfforts,
					aliases: listModelAliases(db).map((a) => ({
						provider_key: a.provider_key,
						logical_model: a.logical_model,
					})),
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to read cluster defaults", details: message }, 500);
			}
		})

		// GET /prompt-additions — model groups (family-seeded + custom) and the
		// reusable prompt additions attached to groups or logical models (#568).
		.get("/prompt-additions", (c) => {
			try {
				return c.json(readPromptAdditionState());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to read prompt additions", details: message }, 500);
			}
		})

		// PUT /model-groups/:id — create a custom group or edit a seeded one.
		.put("/model-groups/:id", async (c) => {
			const id = modelGroupIdSchema.safeParse(c.req.param("id"));
			if (!id.success) return c.json({ error: "Invalid group id" }, 400);
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			const parsed = modelGroupBodySchema.safeParse(body);
			if (!parsed.success) {
				return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid group" }, 400);
			}
			try {
				const stored = getStoredModelGroups(db);
				const seeded = getEffectiveModelGroups(db).some((g) => g.id === id.data && g.seeded);
				const members = [...new Set(parsed.data.members)].sort();
				const excluded = seeded ? [...new Set(parsed.data.excluded)].sort() : [];
				const label = parsed.data.label?.trim() || undefined;
				if (seeded && members.length === 0 && excluded.length === 0 && !label) {
					// No edits left on a seeded group: drop the override row entry.
					delete stored[id.data];
				} else {
					stored[id.data] = { ...(label ? { label } : {}), members, excluded };
				}
				saveStoredModelGroups(db, stored, resolveSiteId());
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to save model group", details: message }, 500);
			}
		})

		// DELETE /model-groups/:id — delete a custom group (detaching it from every
		// addition) or reset a seeded group to its family membership.
		.delete("/model-groups/:id", (c) => {
			const id = c.req.param("id");
			try {
				const stored = getStoredModelGroups(db);
				const seeded = getEffectiveModelGroups(db).some((g) => g.id === id && g.seeded);
				if (stored[id]) {
					delete stored[id];
					saveStoredModelGroups(db, stored, resolveSiteId());
				}
				if (!seeded) {
					const additions = getStoredPromptAdditions(db);
					let changed = false;
					for (const a of Object.values(additions)) {
						if (!a.groups.includes(id)) continue;
						a.groups = a.groups.filter((g) => g !== id);
						changed = true;
					}
					if (changed) saveStoredPromptAdditions(db, additions, resolveSiteId());
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to delete model group", details: message }, 500);
			}
		})

		// PUT /prompt-additions/:id — create or replace a named prompt addition.
		.put("/prompt-additions/:id", async (c) => {
			const id = modelGroupIdSchema.safeParse(c.req.param("id"));
			if (!id.success) return c.json({ error: "Invalid prompt addition id" }, 400);
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			const parsed = promptAdditionSchema.safeParse(body);
			if (!parsed.success) {
				return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid prompt addition" }, 400);
			}
			const knownGroups = new Set(getEffectiveModelGroups(db).map((g) => g.id));
			const unknownGroup = parsed.data.groups.find((g) => !knownGroups.has(g));
			if (unknownGroup !== undefined) {
				return c.json({ error: `Unknown model group "${unknownGroup}"` }, 422);
			}
			try {
				const additions = getStoredPromptAdditions(db);
				additions[id.data] = {
					name: parsed.data.name,
					text: parsed.data.text,
					groups: [...new Set(parsed.data.groups)].sort(),
					models: [...new Set(parsed.data.models)].sort(),
				};
				saveStoredPromptAdditions(db, additions, resolveSiteId());
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to save prompt addition", details: message }, 500);
			}
		})

		// DELETE /prompt-additions/:id — remove a prompt addition everywhere.
		.delete("/prompt-additions/:id", (c) => {
			const id = c.req.param("id");
			try {
				const additions = getStoredPromptAdditions(db);
				if (additions[id]) {
					delete additions[id];
					saveStoredPromptAdditions(db, additions, resolveSiteId());
				}
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to delete prompt addition", details: message }, 500);
			}
		})

		// POST /prompt-additions/:id/attach and /detach — one-click (de)attachment
		// of an addition to one group or one logical model.
		.post("/prompt-additions/:id/:op{attach|detach}", async (c) => {
			const id = c.req.param("id");
			const attach = c.req.param("op") === "attach";
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}
			const parsed = attachmentBodySchema.safeParse(body);
			if (!parsed.success) {
				return c.json({ error: "Body must name exactly one of group or model" }, 400);
			}
			const additions = getStoredPromptAdditions(db);
			const addition = additions[id];
			if (!addition) return c.json({ error: `Unknown prompt addition "${id}"` }, 404);
			const { group, model } = parsed.data;
			if (group !== undefined && attach) {
				if (!getEffectiveModelGroups(db).some((g) => g.id === group)) {
					return c.json({ error: `Unknown model group "${group}"` }, 422);
				}
			}
			const toggle = (list: string[], value: string): string[] => {
				const set = new Set(list);
				if (attach) set.add(value);
				else set.delete(value);
				return [...set].sort();
			};
			if (group !== undefined) addition.groups = toggle(addition.groups, group);
			if (model !== undefined) addition.models = toggle(addition.models, model);
			try {
				saveStoredPromptAdditions(db, additions, resolveSiteId());
				return c.json({ ok: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to update attachment", details: message }, 500);
			}
		});

	function readPromptAdditionState() {
		const additions = getStoredPromptAdditions(db);
		return {
			groups: getEffectiveModelGroups(db),
			additions: Object.keys(additions)
				.sort()
				.map((id) => ({ id, ...(additions[id] as NonNullable<(typeof additions)[string]>) })),
		};
	}

	return app;
}
