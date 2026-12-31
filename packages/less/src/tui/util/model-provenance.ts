/**
 * Model identity, availability, and per-turn routing provenance for the TUI
 * (#390, #392). Pure helpers: App/PickerView/MessageBlock/StatusBar feed them
 * the `/models`, `/routing/models`, and `/threads/:id/provenance` payloads.
 */

import type {
	ClusterModelInfo,
	FallbackPolicyInfo,
	ModelRoutingInfo,
	TurnProvenanceInfo,
} from "@bound/client";
import type { Message } from "@bound/shared";

/** Backend id of a RouteId (`${siteId}:${provider}:${backendId}`; the backend id may hold colons). */
function routeBackendId(routeId: string): string {
	return routeId.split(":").slice(2).join(":");
}

/** Site id of a RouteId. */
function routeSiteId(routeId: string): string {
	return routeId.split(":")[0] ?? "";
}

/**
 * Concrete id → logical model, built from both catalogs. Keys cover each
 * `/models` row's backend id and logical id plus every route's backend id and
 * provider model id, so a backend served on another host still resolves.
 */
export function buildLogicalModelIndex(
	models: readonly ClusterModelInfo[],
	routing: readonly ModelRoutingInfo[] = [],
): Map<string, string> {
	const index = new Map<string, string>();
	for (const m of routing) {
		index.set(m.logical_model, m.logical_model);
		for (const r of m.routes) {
			const backend = routeBackendId(r.route_id);
			if (backend && !index.has(backend)) index.set(backend, m.logical_model);
			if (r.provider_model_id && !index.has(r.provider_model_id)) {
				index.set(r.provider_model_id, m.logical_model);
			}
		}
	}
	for (const m of models) {
		const logical = m.logical_model ?? m.id;
		if (!index.has(logical)) index.set(logical, logical);
		if (!index.has(m.id)) index.set(m.id, logical);
	}
	return index;
}

/** The logical model a concrete id belongs to; the id itself when unknown. */
export function toLogicalModel(id: string, index: ReadonlyMap<string, string>): string {
	return index.get(id) ?? id;
}

/** site id → host display name, from the routing catalog's route rows. */
export function buildSiteHostIndex(routing: readonly ModelRoutingInfo[]): Map<string, string> {
	const hosts = new Map<string, string>();
	for (const m of routing) {
		for (const r of m.routes) {
			if (r.site_id && r.host_name && !hosts.has(r.site_id)) hosts.set(r.site_id, r.host_name);
		}
	}
	return hosts;
}

export type ModelAvailability = "available" | "degraded" | "drained" | "offline";

/**
 * Availability of one logical model.
 * - `drained`: every advertised route is drained by an operator.
 * - `offline`: no undrained route is on a live host (every `/models` row is `offline?`).
 * - `degraded`: servable, but every undrained route is in backoff.
 * - `available`: otherwise (also when no signal exists at all).
 */
export function modelAvailability(
	logicalModel: string,
	models: readonly ClusterModelInfo[],
	routing: readonly ModelRoutingInfo[] = [],
): ModelAvailability {
	const info = routing.find((m) => m.logical_model === logicalModel);
	if (info && info.routes.length > 0) {
		const open = info.routes.filter((r) => !r.drained);
		if (open.length === 0) return "drained";
		if (open.every((r) => r.health === "backoff")) return "degraded";
	}
	const rows = models.filter((m) => (m.logical_model ?? m.id) === logicalModel);
	if (rows.length > 0 && rows.every((m) => m.status === "offline?")) return "offline";
	return "available";
}

/** Short label for a non-available model; null when available. */
export function availabilityLabel(availability: ModelAvailability): string | null {
	switch (availability) {
		case "drained":
			return "drained";
		case "offline":
			return "offline";
		case "degraded":
			return "backoff";
		default:
			return null;
	}
}

/**
 * Compact fallback-policy indicator. `auto` is the default and renders
 * nothing; `never` and `custom` are the operator overrides worth surfacing.
 */
export function formatFallbackPolicy(policy: FallbackPolicyInfo | null | undefined): string | null {
	if (!policy) return null;
	if (policy.mode === "never") return "no fallback";
	if (policy.mode === "custom") {
		return policy.models.length > 0 ? `fallback → ${policy.models.join(", ")}` : "no fallback";
	}
	return null;
}

/** What a substituted or failed-over turn renders as its durable annotation. */
export interface MessageProvenance {
	/** The model the thread requested, when a different model served the turn. */
	substitutedFrom: string | null;
	/** The model (backend id) that served the turn. */
	servedModel: string;
	/** Host that finally served the turn after one or more route failures. */
	failoverHost: string | null;
	/** Route that finally served the turn after one or more route failures. */
	failoverRoute: string | null;
}

/**
 * Provenance worth annotating for one turn, or null for a plain turn (served
 * by the requested model on its first route).
 */
export function describeTurnProvenance(
	turn: TurnProvenanceInfo,
	siteHosts: ReadonlyMap<string, string> = new Map(),
): MessageProvenance | null {
	const failedRoute = (turn.attempts ?? []).some((a) => a.outcome === "route-error");
	const failoverRoute = failedRoute ? turn.route_id : null;
	const failoverHost = failoverRoute
		? (siteHosts.get(routeSiteId(failoverRoute)) ?? routeSiteId(failoverRoute))
		: null;
	if (!turn.substituted_from && !failoverRoute) return null;
	return {
		substitutedFrom: turn.substituted_from,
		servedModel: turn.model_id,
		failoverHost: failoverHost || null,
		failoverRoute,
	};
}

/** One-line annotation text for a provenance record. */
export function formatMessageProvenance(
	provenance: MessageProvenance,
	displayName: (id: string) => string = (id) => id,
): string {
	const parts: string[] = [];
	if (provenance.substitutedFrom) {
		parts.push(
			`fallback: ${displayName(provenance.servedModel)} served (requested ${displayName(provenance.substitutedFrom)})`,
		);
	}
	if (provenance.failoverRoute) {
		parts.push(`failover: served via ${provenance.failoverHost ?? provenance.failoverRoute}`);
	}
	return parts.join(" · ");
}

/**
 * When a message was written, in ms. After a future-dated message `created_at` runs
 * ahead of the clock and `modified_at` holds the write time (#917); an edit only moves
 * `modified_at` later, so the earlier of the two is used.
 */
export function messageWrittenAt(message: Pick<Message, "created_at" | "modified_at">): number {
	const created = Date.parse(message.created_at);
	const modified = Date.parse(message.modified_at ?? "");
	return modified < created ? modified : created;
}

/**
 * Pair each assistant message with the latest finished turn recorded at or
 * before it (the same rule attach uses for cache usage) and return the
 * annotations. An open turn (status `open`) has not served anything yet, so it
 * never labels a reply.
 */
export function buildMessageProvenanceMap(
	messages: readonly Message[],
	turns: readonly TurnProvenanceInfo[],
	siteHosts: ReadonlyMap<string, string> = new Map(),
): Map<string, MessageProvenance> {
	const out = new Map<string, MessageProvenance>();
	if (turns.length === 0) return out;
	const ordered = turns
		.filter((turn) => turn.status !== "open")
		.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const t = messageWrittenAt(message);
		let match: TurnProvenanceInfo | null = null;
		for (const turn of ordered) {
			if (Date.parse(turn.created_at) <= t) match = turn;
			else break;
		}
		if (!match) continue;
		const provenance = describeTurnProvenance(match, siteHosts);
		if (provenance) out.set(message.id, provenance);
	}
	return out;
}

/**
 * The latest finished turn (#1087): an open turn has not served anything, so the
 * status bar reads the newest turn of any other status.
 */
export function latestFinishedTurn(
	turns: readonly TurnProvenanceInfo[],
): TurnProvenanceInfo | null {
	let latest: TurnProvenanceInfo | null = null;
	for (const turn of turns) {
		if (turn.status === "open") continue;
		if (!latest || Date.parse(turn.created_at) >= Date.parse(latest.created_at)) latest = turn;
	}
	return latest;
}

/** Fold provenance annotations into message metadata (`metadata.provenance`). */
export function annotateMessagesWithProvenance(
	messages: Message[],
	provenance: ReadonlyMap<string, MessageProvenance>,
): Message[] {
	if (provenance.size === 0) return messages;
	let changed = false;
	const next = messages.map((message) => {
		const p = provenance.get(message.id);
		if (!p) return message;
		let metadata: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(message.metadata ?? "null");
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed;
		} catch {
			// Malformed metadata: the annotation still lands.
		}
		changed = true;
		return { ...message, metadata: JSON.stringify({ ...metadata, provenance: p }) };
	});
	return changed ? next : messages;
}

/** Read a provenance annotation back out of message metadata. */
export function readMessageProvenance(
	metadata: string | null | undefined,
): MessageProvenance | null {
	try {
		const parsed = JSON.parse(metadata ?? "null") as { provenance?: unknown } | null;
		const p = parsed?.provenance as Partial<MessageProvenance> | undefined;
		if (!p || typeof p.servedModel !== "string") return null;
		return {
			substitutedFrom: typeof p.substitutedFrom === "string" ? p.substitutedFrom : null,
			servedModel: p.servedModel,
			failoverHost: typeof p.failoverHost === "string" ? p.failoverHost : null,
			failoverRoute: typeof p.failoverRoute === "string" ? p.failoverRoute : null,
		};
	} catch {
		return null;
	}
}

export type AlertSeverity = "notice" | "error";

const NOTICE_PATTERN =
	/\b(substituted|substituting|fell back|falling back|failed over|failing over|failover|served by|now serving)\b/i;
const FATAL_PATTERN =
	/\b(error|refused|unavailable|decommissioned|no (eligible )?fallback|not substitutable|failed(?! over))\b/i;

/**
 * Informational fallback/substitution notices vs fatal alerts. An explicit
 * `metadata.severity` of `info`/`notice`/`warning` wins; otherwise the text is
 * a notice only when it names a substitution/failover and nothing fatal.
 */
export function classifyAlert(text: string, metadata?: string | null): AlertSeverity {
	try {
		const parsed = JSON.parse(metadata ?? "null") as { severity?: unknown } | null;
		const severity = parsed?.severity;
		if (severity === "info" || severity === "notice" || severity === "warning") return "notice";
		if (severity === "error") return "error";
	} catch {
		// Fall through to text classification.
	}
	if (NOTICE_PATTERN.test(text) && !FATAL_PATTERN.test(text)) return "notice";
	return "error";
}
