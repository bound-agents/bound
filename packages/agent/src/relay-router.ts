import type { Database } from "bun:sqlite";
import {
	findHostWorkSpoolCapabilityById,
	hostReachability,
	insertDurableWork,
	LOCAL_WORK_TARGET,
} from "@bound/core";
import { type CapabilityRequirements, turnModeExcludes } from "@bound/llm";
import type { HostModelEntry, RelayKind } from "@bound/shared";
import { hintMatchesLogicalModel, type NormalizeKeyFn } from "@bound/shared";
import { DURABLE_WORK_REGISTRY } from "./durable-work-registry";
import { resolveHubSiteId, resolveTopologyRole, type TopologyRole } from "./topology";

/**
 * Registry-declared TTL floor per kind. The durable-work registry is the
 * authority for each kind's terminal TTL (R-DW12): RPC request kinds declare
 * the RPC-class 300s window so the expiry sweep dead-letters a stale request
 * before it dispatches. Callers pass a raw request `timeoutMs` — a platform or
 * client-tool request rides a SHORT timeout (~15s). A terminal TTL shorter than
 * the 30s transfer-stale window is self-defeating: the row expires before it is
 * ever transfer-stale, so no transfer retry can fire and no live-work recovery
 * is reachable (the #253 incident). Clamping the caller's `timeoutMs` UP to at
 * least the registry ttlMs restores the declared TTL as the floor while leaving
 * a longer caller window (e.g. a 20-min inference) untouched — it is a floor,
 * not a ceiling. A kind with a null registry TTL (dispatch_message, task_fire)
 * or no registration keeps the caller's value verbatim.
 */
const REGISTRY_TTL_MS_BY_KIND: ReadonlyMap<string, number> = new Map(
	DURABLE_WORK_REGISTRY.flatMap((r) => (r.ttlMs != null ? [[r.kind, r.ttlMs] as const] : [])),
);

/**
 * The terminal `expires_at` for a durable request/response row, clamped so the
 * row's live window is never shorter than its kind's registry-declared TTL. See
 * {@link REGISTRY_TTL_MS_BY_KIND}.
 */
function durableExpiresAt(kind: string, now: Date, timeoutMs: number): string {
	const floorMs = REGISTRY_TTL_MS_BY_KIND.get(kind) ?? 0;
	return new Date(now.getTime() + Math.max(timeoutMs, floorMs)).toISOString();
}

export type { TopologyRole };
export { resolveTopologyRole };

export interface EligibleHost {
	site_id: string;
	host_name: string;
	sync_url: string | null;
	online_at: string | null;
	modified_at: string | null;
	/** Capability metadata from the host's HostModelEntry. Present for verified hosts only. */
	capabilities?: {
		streaming?: boolean;
		tool_use?: boolean;
		system_prompt?: boolean;
		prompt_caching?: boolean;
		vision?: boolean;
		max_context?: number;
		/** Advertised output modality; absent means `chat`. */
		modality?: "chat" | "decision";
	};
	/** Per-response output-token ceiling from the matching HostModelEntry. */
	maxOutputTokens?: number;
	/** Advertised RouteId (`${siteId}:${provider}:${backendId}`), when present. */
	routeId?: string;
	/** Bound-side reasoning transport advertised by the serving host. */
	thinkingMode?: "tool";
	/** Advertised turn mode (R-ET2); absent means `native`. */
	turnMode?: "native" | "external";
	/** Advertised reasoning surface (`HostModelEntry.reasoning`); absent on older peers. */
	reasoning?: { supported: boolean; effort_values?: string[] };
	/**
	 * Whether this host entry was parsed from legacy string format (no metadata).
	 * Unverified hosts are used as fallback when no verified match exists.
	 */
	unverified?: boolean;
}

/** Stable key for a remote route, including peers that omit the advertised RouteId. */
export function relayHostRouteKey(host: Pick<EligibleHost, "routeId" | "site_id">): string {
	return host.routeId ?? `site:${host.site_id}`;
}

export interface RelayRoutingResult {
	ok: true;
	hosts: EligibleHost[];
}

export interface RelayRoutingError {
	ok: false;
	error: string;
}

export function findEligibleHosts(
	db: Database,
	toolCommandName: string,
	localSiteId: string,
): RelayRoutingResult | RelayRoutingError {
	const rows = db
		.query(
			`SELECT site_id, host_name, sync_url, mcp_tools, online_at, modified_at
			 FROM hosts
			 WHERE deleted = 0 AND site_id != ?`,
		)
		.all(localSiteId) as Array<{
		site_id: string;
		host_name: string;
		sync_url: string | null;
		mcp_tools: string | null;
		online_at: string | null;
		modified_at: string | null;
	}>;

	const eligible: EligibleHost[] = [];
	for (const row of rows) {
		if (!row.mcp_tools) continue;
		let tools: string[];
		try {
			tools = JSON.parse(row.mcp_tools);
		} catch (_error) {
			// Skip hosts with corrupted mcp_tools — no logger available in this context
			continue;
		}
		if (!Array.isArray(tools) || !tools.includes(toolCommandName)) continue;
		eligible.push({
			site_id: row.site_id,
			host_name: row.host_name,
			sync_url: row.sync_url,
			online_at: row.online_at,
			modified_at: row.modified_at,
		});
	}

	if (eligible.length === 0) {
		return { ok: false, error: `Tool "${toolCommandName}" not available on any remote host` };
	}

	// Sort by modified_at descending (most recent first), falling back to online_at, nulls last
	eligible.sort((a, b) => {
		const aTs = a.modified_at ?? a.online_at;
		const bTs = b.modified_at ?? b.online_at;
		if (!aTs && !bTs) return 0;
		if (!aTs) return 1;
		if (!bTs) return -1;
		return new Date(bTs).getTime() - new Date(aTs).getTime();
	});

	return { ok: true, hosts: eligible };
}

export function findEligibleHostsByModel(
	db: Database,
	modelId: string,
	localSiteId: string,
	requirements?: CapabilityRequirements,
	prefs?: {
		/** Per-model route_order (RouteId[]) — listed routes rank first (§5.2). */
		routeOrder?: string[] | null;
		/** Drained or excluded route keys, including the fallback key for peers without a RouteId. */
		drainedRouteIds?: ReadonlySet<string>;
		/** Hard pin: admit only this route, even before literal-id precedence. */
		onlyRouteId?: string;
		/**
		 * Structural normalizer (`@bound/llm`'s `normalizeModelKey`), injected so a
		 * `modelId` that matches no advertised entry id LITERALLY can still resolve
		 * THROUGH the logical model: a host advertising the expanded backend under
		 * the same normalized `logical_model` key is pooled in. Literal id matches
		 * take precedence and the logical-model fallback never crosses to a
		 * different logical model (§2.1). Omitted → literal-only matching (today's
		 * behavior).
		 */
		normalizeKey?: NormalizeKeyFn;
	},
): RelayRoutingResult | RelayRoutingError {
	const rows = db
		.query(
			`SELECT site_id, host_name, sync_url, models, online_at, modified_at
			 FROM hosts
			 WHERE deleted = 0 AND site_id != ?`,
		)
		.all(localSiteId) as Array<{
		site_id: string;
		host_name: string;
		sync_url: string | null;
		models: string | null;
		online_at: string | null;
		modified_at: string | null;
	}>;

	// Literal-id matches and logical-model fallback are collected into SEPARATE
	// buckets. Literal id matches win: when any host advertises the requested id
	// (legacy string or HostModelEntry.id) the logical buckets are discarded, so
	// an exact backend id behaves exactly as before. Only when NO host matches the
	// id literally does the logical fallback supply candidates — every route whose
	// advertised logical model normalizes to the same key as the hint, pooled
	// together and never crossing to a different logical model (§2.1).
	const verified: EligibleHost[] = [];
	const unverified: EligibleHost[] = [];
	const logicalVerified: EligibleHost[] = [];
	const logicalUnverified: EligibleHost[] = [];
	const normalizeKey = prefs?.normalizeKey;
	const matchesLogical = (candidate: string): boolean =>
		!!normalizeKey && hintMatchesLogicalModel(modelId, candidate, normalizeKey);

	const reachable = hostReachability(db);
	for (const row of rows) {
		if (!row.models) continue;
		if (!reachable(row)) continue;

		let rawModels: unknown;
		try {
			rawModels = JSON.parse(row.models);
		} catch (_error) {
			// Malformed JSON — skip host (no logger available in this context)
			continue;
		}

		if (!Array.isArray(rawModels)) continue;

		// Parse each entry as either a legacy string or a HostModelEntry object
		for (const entry of rawModels) {
			if (typeof entry === "string") {
				if (
					requirements?.modality === "decision" ||
					prefs?.onlyRouteId ||
					prefs?.drainedRouteIds?.has(relayHostRouteKey(row))
				)
					continue;
				// Legacy format: plain model ID string, no capability metadata. A legacy
				// advertisement carries no logical_model, so its only logical identity is
				// the id itself.
				const isLiteral = entry === modelId;
				if (isLiteral || matchesLogical(entry)) {
					(isLiteral ? unverified : logicalUnverified).push({
						site_id: row.site_id,
						host_name: row.host_name,
						sync_url: row.sync_url,
						online_at: row.online_at,
						modified_at: row.modified_at,
						unverified: true,
					});
				}
			} else if (
				entry &&
				typeof entry === "object" &&
				typeof (entry as HostModelEntry).id === "string"
			) {
				// New object format: HostModelEntry with id, route metadata, capabilities.
				const hostEntry = entry as HostModelEntry;
				// A restarting host keeps its pre-restart models listed as loading
				// until its namespace finishes discovery (#1080); it cannot serve them yet.
				if (hostEntry.loading_until) continue;
				// Literal id match wins; else fall back to logical-model match against the
				// advertised logical_model (the key the expanded backend groups under),
				// falling back to its id when it carries no logical_model.
				const isLiteral = hostEntry.id === modelId;
				const isLogical = !isLiteral && matchesLogical(hostEntry.logical_model ?? hostEntry.id);
				if (!isLiteral && !isLogical) continue;
				if (prefs?.onlyRouteId && hostEntry.route_id !== prefs.onlyRouteId) continue;
				// Filter output modality before literal precedence, capability fallback or ranking.
				if (
					(requirements?.modality === "decision") !==
					(hostEntry.capabilities?.modality === "decision")
				)
					continue;
				const host: EligibleHost = {
					site_id: row.site_id,
					host_name: row.host_name,
					sync_url: row.sync_url,
					online_at: row.online_at,
					modified_at: row.modified_at,
					capabilities: hostEntry.capabilities,
					maxOutputTokens: hostEntry.max_output_tokens,
					routeId: hostEntry.route_id,
					thinkingMode: hostEntry.thinking_mode,
					...(hostEntry.turn_mode === "external" ? { turnMode: "external" as const } : {}),
					reasoning: hostEntry.reasoning,
					unverified: false,
				};
				if (prefs?.drainedRouteIds?.has(relayHostRouteKey(host))) continue;
				// R-ET20: an external route serves neither caller-run tools nor decisions.
				if (turnModeExcludes(hostEntry.turn_mode, requirements)) continue;
				const verifiedBucket = isLiteral ? verified : logicalVerified;
				const unverifiedBucket = isLiteral ? unverified : logicalUnverified;

				// Apply capability filter (only for verified hosts)
				if (requirements) {
					const caps = hostEntry.capabilities;
					if (!caps) {
						// No capability metadata → treat as unverified fallback
						unverifiedBucket.push({ ...host, unverified: true });
						continue;
					}
					if (requirements.vision && !caps.vision) continue; // Exclude
					if (requirements.tool_use && !caps.tool_use) continue;
					if (requirements.system_prompt && !caps.system_prompt) continue;
					if (requirements.prompt_caching && !caps.prompt_caching) continue;
				}

				verifiedBucket.push(host);
			}
		}
	}

	// Literal id matches take precedence (§2.1): when any host advertised the
	// requested id literally, resolve to those and discard the logical-model
	// fallback buckets entirely. Only when NO host matched the id literally do the
	// logical buckets supply candidates. Within whichever set wins, the
	// requirements/verified split is unchanged (AC7.3/AC7.4): verified matches
	// first, unverified as fallback when no verified match exists; no requirements
	// → all combined, verified first.
	const hasLiteral = verified.length > 0 || unverified.length > 0;
	const v = hasLiteral ? verified : logicalVerified;
	const u = hasLiteral ? unverified : logicalUnverified;
	let eligible: EligibleHost[];
	if (requirements && v.length > 0) {
		eligible = v;
	} else if (requirements && v.length === 0) {
		// No verified match — fall back to unverified hosts
		eligible = u;
	} else {
		// No requirements — combine all, verified first
		eligible = [...v, ...u];
	}

	if (eligible.length === 0) {
		return { ok: false, error: `Model "${modelId}" not available on any remote host` };
	}

	// Sort deterministically without consulting heartbeat freshness (R-RT8):
	// per-model route_order first (§5.2), then verified before unverified, then
	// stable RouteId lexical order (falling back to site_id when a legacy
	// advertisement carries no route_id). Heartbeat timestamps gate liveness
	// (staleness filtering upstream) only; they never break ties between live
	// routes. `tier` is gone (R-RT3).
	const order = prefs?.routeOrder ?? [];
	const orderIndex = new Map<string, number>();
	order.forEach((id, i) => {
		if (!orderIndex.has(id)) orderIndex.set(id, i);
	});
	const rank = (h: EligibleHost): number =>
		h.routeId ? (orderIndex.get(h.routeId) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
	eligible.sort((a, b) => {
		const ar = rank(a);
		const br = rank(b);
		if (ar !== br) return ar - br;
		if (!a.unverified && b.unverified) return -1;
		if (a.unverified && !b.unverified) return 1;
		const aKey = a.routeId ?? a.site_id;
		const bKey = b.routeId ?? b.site_id;
		return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
	});

	return { ok: true, hosts: eligible };
}

/**
 * Finds any eligible remote host with any available model.
 * Used for hub-only mode where the local default model ID is empty and the hub
 * relies entirely on remote spoke inference.
 * Returns the first model/host pair ordered by stable RouteId (R-RT8).
 */
export function findAnyRemoteModel(
	db: Database,
	localSiteId: string,
	requirements?: CapabilityRequirements,
	excludedRouteIds?: ReadonlySet<string>,
): (RelayRoutingResult & { modelId: string }) | RelayRoutingError {
	const rows = db
		.query(
			`SELECT site_id, host_name, sync_url, models, online_at, modified_at
			 FROM hosts
			 WHERE deleted = 0 AND site_id != ?`,
		)
		.all(localSiteId) as Array<{
		site_id: string;
		host_name: string;
		sync_url: string | null;
		models: string | null;
		online_at: string | null;
		modified_at: string | null;
	}>;

	const candidates: Array<EligibleHost & { modelId: string }> = [];

	const reachable = hostReachability(db);
	for (const row of rows) {
		if (!row.models) continue;
		if (!reachable(row)) continue;

		let rawModels: unknown;
		try {
			rawModels = JSON.parse(row.models);
		} catch (_error) {
			// Malformed JSON — skip host (no logger available in this context)
			continue;
		}
		if (!Array.isArray(rawModels)) continue;

		for (const entry of rawModels) {
			const modelId =
				typeof entry === "string"
					? entry
					: entry && typeof entry === "object" && typeof (entry as HostModelEntry).id === "string"
						? (entry as HostModelEntry).id
						: null;
			if (!modelId) continue;

			const hostEntry = entry && typeof entry === "object" ? (entry as HostModelEntry) : undefined;
			if (hostEntry?.loading_until) continue;
			const capabilities = hostEntry?.capabilities;
			if ((requirements?.modality === "decision") !== (capabilities?.modality === "decision"))
				continue;
			if (excludedRouteIds?.has(relayHostRouteKey({ ...row, routeId: hostEntry?.route_id })))
				continue;
			if (requirements?.vision && !capabilities?.vision) continue;
			if (requirements?.tool_use && !capabilities?.tool_use) continue;
			if (requirements?.system_prompt && !capabilities?.system_prompt) continue;
			if (requirements?.prompt_caching && !capabilities?.prompt_caching) continue;
			if (turnModeExcludes(hostEntry?.turn_mode, requirements)) continue;

			candidates.push({
				site_id: row.site_id,
				host_name: row.host_name,
				sync_url: row.sync_url,
				online_at: row.online_at,
				modified_at: row.modified_at,
				routeId: hostEntry?.route_id,
				capabilities,
				maxOutputTokens: hostEntry?.max_output_tokens,
				thinkingMode: hostEntry?.thinking_mode,
				...(hostEntry?.turn_mode === "external" ? { turnMode: "external" as const } : {}),
				reasoning: hostEntry?.reasoning,
				modelId,
			});
		}
	}

	if (candidates.length === 0) {
		return { ok: false, error: "No remote inference backends available in cluster" };
	}

	// Sort deterministically without heartbeat freshness (R-RT8): stable RouteId
	// lexical order, falling back to site_id when no route_id is advertised.
	// `tier` is gone (R-RT3).
	candidates.sort((a, b) => {
		const aKey = a.routeId ?? a.site_id;
		const bKey = b.routeId ?? b.site_id;
		return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
	});

	const best = candidates[0];
	return {
		ok: true,
		hosts: [
			{
				site_id: best.site_id,
				host_name: best.host_name,
				sync_url: best.sync_url,
				online_at: best.online_at,
				modified_at: best.modified_at,
				routeId: best.routeId,
				capabilities: best.capabilities,
				maxOutputTokens: best.maxOutputTokens,
				thinkingMode: best.thinkingMode,
				...(best.turnMode ? { turnMode: best.turnMode } : {}),
				reasoning: best.reasoning,
			},
		],
		modelId: best.modelId,
	};
}

/**
 * Serialize only a valid W3C trace carrier for a durable relay envelope.
 * Baggage and unrelated propagation fields must not cross a host boundary.
 */
export function serializeRelayTraceCarrier(carrier: Record<string, string> | null): string | null {
	const traceparent = carrier?.traceparent;
	if (
		!traceparent ||
		!/^\d{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(traceparent) ||
		/^\d{2}-0{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(traceparent) ||
		/^\d{2}-[0-9a-f]{32}-0{16}-[0-9a-f]{2}$/i.test(traceparent)
	) {
		return null;
	}
	const sanitized: Record<string, string> = { traceparent };
	if (carrier?.tracestate) sanitized.tracestate = carrier.tracestate.slice(0, 512);
	return JSON.stringify(sanitized);
}

/** Inputs for the durable relay routing decision. */
export interface RelayDurableRoutingContext {
	/** Final destination of the request. */
	targetSiteId: string;
	/** This host's own site id. */
	localSiteId: string;
	/** This host's cluster role, used to identify the hub hop for a spoke. */
	topologyRole: TopologyRole | undefined;
}

/**
 * Decide whether an active non-stream REQUEST bound for a PEER `targetSiteId`
 * should ride the durable work spool. Durable IFF every hop the row must
 * traverse advertises `work_spool_capable` (R-DW14):
 *
 *   - the final target, always; plus
 *   - the hub, when this host is a SPOKE and the target is not the hub itself
 *     (a spoke->hub->target row buffers at the hub, so the hub must be able to
 *     hold and forward it).
 *
 * Returns false when a hop does not advertise capability: the peer is then
 * unreachable for relay, which the router surfaces as a typed routing error. This is a stale-topology /
 * version-skew guard, not a normal path — every live host advertises the bit.
 *
 * Self-targeted requests are NOT routed here: they take the in-process
 * `LOCAL_WORK_TARGET` loopback path (see {@link routeRelayRequest}).
 *
 * Reads capability locally from the synced `hosts` table via
 * {@link findHostWorkSpoolCapabilityById}; a missing/legacy advertisement is
 * conservatively treated as not-capable.
 */
export function shouldRouteRelayDurable(db: Database, ctx: RelayDurableRoutingContext): boolean {
	const advertises = (siteId: string): boolean =>
		!!findHostWorkSpoolCapabilityById(db, siteId)?.work_spool_capable;

	if (!advertises(ctx.targetSiteId)) return false;

	// On a spoke, a row to any peer other than the hub must transit the hub, so
	// the hub hop must also advertise capability — otherwise the row would strand
	// pending here with no willing carrier. When the target IS the hub, there is
	// no intermediate hop to gate.
	if (ctx.topologyRole === "spoke") {
		const hubSiteId = resolveHubSiteId(db, ctx.topologyRole, ctx.localSiteId);
		if (hubSiteId && ctx.targetSiteId !== hubSiteId && !advertises(hubSiteId)) {
			return false;
		}
	}

	return true;
}

/** Parameters for routing one active non-stream relay REQUEST. */
export interface RouteRelayRequestParams {
	targetSiteId: string;
	sourceSiteId: string;
	kind: RelayKind;
	payload: string;
	timeoutMs: number;
	/** Correlation ref for the eventual response (e.g. a cancel's original id). */
	refId?: string;
	/** Deterministic idempotency key; when omitted the minted row id serves as a
	 * redelivery-stable key (R-DW5/6). */
	idempotencyKey?: string;
	streamId?: string;
	traceContext?: string;
	/**
	 * Clock read that derives `expires_at`. Rows that form
	 * one envelope (every `inference_part` of one split request) must share a single
	 * read: the receiver rejects a part set whose `expires_at` values disagree.
	 * Defaults to a fresh `new Date()`.
	 */
	now?: Date;
	/** Cluster role, for the spoke hub-hop capability gate. */
	topologyRole: TopologyRole | undefined;
}

/**
 * Outcome of routing a relay request/response: where it went and the id to
 * await on. `path` is `"durable"` (a peer-targeted `durable_work` row that
 * transfers to the target) or `"local"` (a `LOCAL_WORK_TARGET` row consumed
 * in-process — the loopback replacement for the retired single-host relay
 * pass). A destination that does not advertise `work_spool_capable` yields
 * `path: "error"` (see {@link RouteRelayError}).
 */
export type RouteRelayRequestResult =
	| {
			path: "durable" | "local";
			/** The correlation id the requester awaits via readDurableResponseByRefId.
			 * On both paths this is the written row's id: the durable relay lane writes
			 * responses with ref_id = this row id. */
			id: string;
			/** True only when this call inserted a new row rather than colliding with
			 * the durable-work idempotency fence. */
			inserted: boolean;
	  }
	| RouteRelayError;

/**
 * A relay request/response could not be routed: its peer destination does not
 * advertise `work_spool_capable`. This is a stale-topology / version-skew guard — every live host
 * advertises the bit — surfaced to the caller as a retriable relay failure.
 */
interface RouteRelayError {
	path: "error";
	/** The unreachable destination. */
	targetSiteId: string;
	/** Operator-facing reason. */
	reason: string;
}

/**
 * Route one active non-stream relay REQUEST. A self-targeted request takes the
 * in-process `LOCAL_WORK_TARGET` loopback path; a peer target rides the durable
 * work spool when every hop advertises capability ({@link shouldRouteRelayDurable}).
 * A peer that does not advertise capability yields a {@link RouteRelayError} —
 * the legacy `relay_outbox` fallback is gone after release N+1.
 *
 * Returns the id the requester awaits on (`readDurableResponseByRefId(db, id)`);
 * it is the written row's id, so response correlation is transparent to the
 * caller. On both the durable and local paths the durable-work relay lane writes
 * the response back with `ref_id` = this row id. The key rides verbatim when
 * supplied (#254 contracts), else the minted row id serves as a deterministic,
 * retry-stable key (R-DW5/6).
 */
export function routeRelayRequest(
	db: Database,
	params: RouteRelayRequestParams,
): RouteRelayRequestResult {
	const selfTargeted = params.targetSiteId === params.sourceSiteId;
	if (
		!selfTargeted &&
		!shouldRouteRelayDurable(db, {
			targetSiteId: params.targetSiteId,
			localSiteId: params.sourceSiteId,
			topologyRole: params.topologyRole,
		})
	) {
		return {
			path: "error",
			targetSiteId: params.targetSiteId,
			reason: `relay target ${params.targetSiteId} does not advertise work_spool_capable; no legacy fallback after release N+1 (stale hosts snapshot or version-skewed peer)`,
		};
	}

	// Self-targeted requests loop back in-process: a LOCAL_WORK_TARGET durable row,
	// claimed and dispatched by this host's own relay lane. This is the mechanism
	// dispatch wakeups already use; it replaces the retired single-host loopback
	// pass over relay_outbox. The response (also self-targeted) rides LOCAL_WORK_TARGET
	// too, and readDurableResponseByRefId's WHERE unions (ownSiteId, LOCAL_WORK_TARGET)
	// so the awaiter finds it by ref_id unchanged.
	const id = crypto.randomUUID();
	const now = params.now ?? new Date();
	const inserted = insertDurableWork(db, {
		id,
		target_site_id: selfTargeted ? LOCAL_WORK_TARGET : params.targetSiteId,
		kind: params.kind,
		payload: params.payload,
		// Verbatim key when the caller carries one; otherwise the row id itself is a
		// deterministic, redelivery-stable key (R-DW5/6).
		idempotency_key: params.idempotencyKey ?? id,
		expires_at: durableExpiresAt(params.kind, now, params.timeoutMs),
		ref_id: params.refId ?? null,
		stream_id: params.streamId ?? null,
		// Stamp the originating site so the relay lane can address the response back.
		// A dispatch:"sync" request whose source_site is absent is dead-lettered at
		// the hub guard (#253); every RPC request kind routes through here.
		source_site: params.sourceSiteId,
		// Carry the active OTEL trace carrier so the consumer's receive span parents
		// under the producer's request span across the durable spool hop (#261).
		trace_context: params.traceContext ?? null,
	});
	return { path: selfTargeted ? "local" : "durable", id, inserted };
}

/** Parameters for routing one relay RESPONSE (result/error/chunk/etc.) back to a requester. */
export interface RouteRelayResponseParams {
	/** The original requester — the site that awaits this response. */
	targetSiteId: string;
	/** This host (the responder). */
	sourceSiteId: string;
	/** A `dispatch: "response"` kind (result, error, client_result, stream_chunk, stream_end, trace_data). */
	kind: RelayKind;
	payload: string;
	timeoutMs: number;
	/** Correlation ref: the request's row id. Required — the awaiter reads by this. */
	refId: string;
	/**
	 * Deterministic, redelivery-stable dedup key. Scalar responses pass
	 * `response:<refId>`; stream chunks pass `stream:<streamId>:<seq>`. On the
	 * durable path this is the `(kind, idempotency_key)` fence, so a redelivered
	 * SPOOL_TRANSFER of the identical response row is idempotent (INSERT OR
	 * IGNORE). One request yields exactly one response outcome (a handler writes
	 * result XOR error, never both), so `result`/`error` never both land — the
	 * fence exists to absorb a re-shipped copy of the SAME row, not to collide
	 * two distinct outcomes.
	 */
	idempotencyKey: string;
	streamId?: string;
	traceContext?: string;
	/** Cluster role, for the spoke hub-hop capability gate. */
	topologyRole: TopologyRole | undefined;
}

/**
 * Route one relay RESPONSE back to the awaiting requester. Responses are the
 * other half of the same RPC transport as {@link routeRelayRequest}: a
 * self-targeted response (the requester is this host) rides the in-process
 * `LOCAL_WORK_TARGET` loopback; a peer requester rides the durable spool when
 * every hop advertises capability, else yields a {@link RouteRelayError}. Returns the written row's id and whether
 * it was newly inserted (false = the durable fence already held a copy — a
 * redelivered response).
 *
 * The row is inserted PENDING with `ref_id` = the request's id; the requester's
 * awaiter ({@link readDurableResponseByRefId} / {@link readDurableResponsesByStreamId})
 * claims + delivers + acks it — its WHERE matches both ownSiteId and LOCAL_WORK_TARGET
 * so a self-targeted response resolves by ref_id unchanged. The durable relay
 * lane deliberately does NOT claim response kinds; the awaiter is the sole
 * response consumer.
 */
export function routeRelayResponse(
	db: Database,
	params: RouteRelayResponseParams,
): RouteRelayRequestResult {
	const selfTargeted = params.targetSiteId === params.sourceSiteId;
	if (
		!selfTargeted &&
		!shouldRouteRelayDurable(db, {
			targetSiteId: params.targetSiteId,
			localSiteId: params.sourceSiteId,
			topologyRole: params.topologyRole,
		})
	) {
		return {
			path: "error",
			targetSiteId: params.targetSiteId,
			reason: `relay response target ${params.targetSiteId} does not advertise work_spool_capable; no legacy fallback after release N+1 (stale hosts snapshot or version-skewed peer)`,
		};
	}

	const id = crypto.randomUUID();
	const now = new Date();
	const inserted = insertDurableWork(db, {
		id,
		target_site_id: selfTargeted ? LOCAL_WORK_TARGET : params.targetSiteId,
		kind: params.kind,
		payload: params.payload,
		idempotency_key: params.idempotencyKey,
		expires_at: durableExpiresAt(params.kind, now, params.timeoutMs),
		ref_id: params.refId,
		stream_id: params.streamId ?? null,
		// Stamp the responder's own site as origin (parity with the request path);
		// responses correlate by ref_id and never hit the sync-dispatch guard, but
		// the row still carries an unambiguous origin (#253).
		source_site: params.sourceSiteId,
		// Carry the responder's active trace carrier so the requester's awaiter can
		// parent its delivery span under the response span across the hop (#261).
		trace_context: params.traceContext ?? null,
	});
	return { path: selfTargeted ? "local" : "durable", id, inserted };
}
