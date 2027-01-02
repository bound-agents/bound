/**
 * Reasoning-effort display helpers for the TUI (#392). The effort knob is the
 * cluster-wide per-model override (`routing.model_efforts`); the model's
 * reasoning surface comes from the `reasoning` field on the model APIs.
 */

import type { ClusterModelInfo, ModelReasoningInfo, ModelRoutingInfo } from "@bound/client";
import { truncateLabel } from "../views/picker-label";

// `/effort` banner texts. Each stays within 50 columns, the room an 80-column
// terminal leaves inside the banner's border, icon and dismiss hint, so the
// banner is one text line even with every level listed.
const BANNER_MODEL_MAX = 16;

/** `/effort`: the model's levels with the current one in brackets. */
export function effortShowMessage(current: string | null, levels: readonly string[]): string {
	if (current && levels.includes(current)) {
		return `Effort: ${levels.map((l) => (l === current ? `[${l}]` : l)).join("/")}`;
	}
	return `[${current ?? "default"}]/${levels.join("/")}`;
}

/** `/effort <bad level>`: what the model accepts. */
export function effortUnknownMessage(levels: readonly string[]): string {
	return `Use ${levels.join("/")}/clear`;
}

/** A saved level, or null after `clear`. */
export function effortSavedMessage(model: string, level: string | null): string {
	return `${truncateLabel(model, BANNER_MODEL_MAX)} effort: ${level ?? "default"} (cluster-wide)`;
}

export function effortUnsupportedMessage(model: string): string {
	return `${truncateLabel(model, BANNER_MODEL_MAX)} does not support reasoning effort`;
}

/**
 * A logical model's merged reasoning surface: the routing API's entry, else the
 * `/models` row's. Undefined when neither says (an older server): support unknown.
 */
export function modelReasoningFor(
	logicalModel: string,
	models: readonly ClusterModelInfo[],
	routing: readonly ModelRoutingInfo[] = [],
): ModelReasoningInfo | undefined {
	return (
		routing.find((m) => m.logical_model === logicalModel)?.reasoning ??
		models.find((m) => (m.logical_model ?? m.id) === logicalModel)?.reasoning
	);
}

/**
 * The status-bar effort segment: the override or `default` for a reasoning
 * model, nothing for a model known not to reason, and only an override when
 * support is unknown.
 */
export function statusEffortLabel(
	reasoning: ModelReasoningInfo | undefined,
	override: string | null | undefined,
): string | null {
	if (reasoning?.supported === false) return null;
	if (reasoning?.supported === true) return override || "default";
	return override || null;
}
