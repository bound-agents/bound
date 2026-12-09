/**
 * Runtime reasoning-effort controls (2026-11-21-model-routing.md §5.6).
 *
 * Two synced `cluster_config` rows let an operator change reasoning effort
 * cluster-wide without editing `model_backends` or restarting a daemon:
 *
 * - `routing.default_effort` — JSON string, the cluster default effort.
 * - `routing.model_efforts` — JSON object, logical model → effort.
 *
 * The executing host reads both rows at inference time and resolves one
 * requested effort under a fixed precedence (see {@link resolveRequestedEffort}).
 * The router then applies its per-backend reasoning gates (tool-thinking
 * suppression, non-reasoning suppression, ladder clamp) to whichever value won,
 * exactly as it does to the static `model_backends` value.
 */

/** `cluster_config` key holding the cluster default effort (JSON string). */
export const ROUTING_DEFAULT_EFFORT_KEY = "routing.default_effort";

/** `cluster_config` key holding the logical model → effort map (JSON object). */
export const ROUTING_MODEL_EFFORTS_KEY = "routing.model_efforts";

/**
 * The accepted runtime effort vocabulary, in ascending strength. The router's
 * ladder clamp walks this same order to pick the nearest value a model lists.
 */
export const REASONING_EFFORT_LEVELS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type ReasoningEffortLevel = (typeof REASONING_EFFORT_LEVELS)[number];

/** True when `value` is one of {@link REASONING_EFFORT_LEVELS}. */
export function isReasoningEffortLevel(value: unknown): value is ReasoningEffortLevel {
	return (
		typeof value === "string" && (REASONING_EFFORT_LEVELS as readonly string[]).includes(value)
	);
}

/** The parsed runtime effort rows. Invalid stored values are dropped, never thrown. */
export interface ClusterEffortConfig {
	defaultEffort?: ReasoningEffortLevel;
	modelEfforts: Record<string, ReasoningEffortLevel>;
}

function parseJson(raw: string | null | undefined): unknown {
	if (raw === null || raw === undefined || raw === "") return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

/**
 * Parse the raw `cluster_config.value` text of the two effort rows. A missing
 * row, malformed JSON, a non-string default, a non-object map, or an entry
 * outside the vocabulary contributes nothing, so a bad write can never wedge
 * inference: resolution falls through to the next precedence level.
 */
export function parseClusterEffortConfig(
	defaultRaw: string | null | undefined,
	modelEffortsRaw: string | null | undefined,
): ClusterEffortConfig {
	const config: ClusterEffortConfig = { modelEfforts: Object.create(null) };
	const parsedDefault = parseJson(defaultRaw);
	if (isReasoningEffortLevel(parsedDefault)) config.defaultEffort = parsedDefault;
	const parsedMap = parseJson(modelEffortsRaw);
	if (parsedMap && typeof parsedMap === "object" && !Array.isArray(parsedMap)) {
		for (const [model, effort] of Object.entries(parsedMap as Record<string, unknown>)) {
			if (model.length > 0 && isReasoningEffortLevel(effort)) config.modelEfforts[model] = effort;
		}
	}
	return config;
}

/** Which precedence level supplied the requested effort. */
export type RequestedEffortSource = "explicit" | "model" | "cluster-default";

export interface RequestedEffortInputs {
	/** Per-invocation effort (aux invoke `effort`, Yard `infer()` `effort`, a relay payload). */
	explicit?: string;
	/** The logical model the executing backend serves. */
	logicalModel?: string;
	cluster: ClusterEffortConfig;
}

/**
 * Resolve the requested effort under the runtime precedence:
 * explicit invocation > logical-model override > cluster default. Returns
 * undefined when no level is set, so the caller falls back to the static
 * `model_backends` effort. An explicit value outside the vocabulary is skipped
 * here; callers reject it at their own input boundary first.
 *
 * There is no persistent aux-identity or thread level: neither `agents` nor
 * `threads` has a compatible field, and the precedence deliberately adds no
 * synced column. A background aux invocation's effort is durable through its
 * seed message metadata and re-enters here as `explicit`.
 */
export function resolveRequestedEffort(
	inputs: RequestedEffortInputs,
): { effort: ReasoningEffortLevel; source: RequestedEffortSource } | undefined {
	if (isReasoningEffortLevel(inputs.explicit)) {
		return { effort: inputs.explicit, source: "explicit" };
	}
	const modelEffort =
		inputs.logicalModel !== undefined &&
		Object.hasOwn(inputs.cluster.modelEfforts, inputs.logicalModel)
			? inputs.cluster.modelEfforts[inputs.logicalModel]
			: undefined;
	if (modelEffort !== undefined) return { effort: modelEffort, source: "model" };
	if (inputs.cluster.defaultEffort !== undefined) {
		return { effort: inputs.cluster.defaultEffort, source: "cluster-default" };
	}
	return undefined;
}

/**
 * Clamp `effort` to the nearest value in a model's resolved `ladder`
 * (`2026-11-21-model-catalog.md` §3.1). An exact match passes through. Otherwise
 * the nearest listed level by {@link REASONING_EFFORT_LEVELS} rank wins; a tie
 * keeps the first-seen ladder entry. A value or ladder entry outside the known
 * order, or an absent/empty ladder, leaves nothing to clamp against, so the
 * value passes through and the driver's own protocol gate decides.
 */
export function clampEffortToLadder(effort: string, ladder: readonly string[] | undefined): string {
	if (!ladder || ladder.length === 0) return effort;
	if (ladder.includes(effort)) return effort;
	const order: readonly string[] = REASONING_EFFORT_LEVELS;
	const target = order.indexOf(effort);
	if (target < 0) return effort;
	let best: string | undefined;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const level of ladder) {
		const rank = order.indexOf(level);
		if (rank < 0) continue;
		const dist = Math.abs(rank - target);
		if (dist < bestDist) {
			bestDist = dist;
			best = level;
		}
	}
	return best ?? effort;
}

/**
 * Reasoning surface a serving host advertises for one route
 * (`HostModelEntry.reasoning`): whether that host would send effort to the
 * model at all, and the resolved effort ladder when the catalog lists one.
 */
export interface AdvertisedReasoning {
	supported: boolean;
	effort_values?: string[];
}

/**
 * Requester-side reasoning gates for an effort that crosses the relay. The
 * requester cannot rely on the executing host to gate: an older executor
 * forwards `payload.effort` to its driver as-is. So before sending, omit effort
 * when the selected route uses Bound's think tool or does not advertise
 * reasoning support, and clamp it to the advertised ladder otherwise.
 */
export function gateRemoteEffort(
	effort: string | undefined,
	route: { thinkingMode?: "tool"; reasoning?: AdvertisedReasoning } | undefined,
): string | undefined {
	if (effort === undefined || route === undefined) return undefined;
	if (route.thinkingMode === "tool") return undefined;
	if (route.reasoning?.supported !== true) return undefined;
	return clampEffortToLadder(effort, route.reasoning.effort_values);
}
