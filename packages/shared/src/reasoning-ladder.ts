/**
 * The reasoning surface of one logical model, merged from the routes that
 * serve it. Both chat UIs (web LineView, boundless TUI) read this to decide
 * whether to offer an effort control and which levels to list.
 */

import { REASONING_EFFORT_LEVELS } from "./reasoning-effort";

/** A logical model's merged reasoning surface (`reasoning` on the model APIs). */
export interface ModelReasoning {
	/** True when at least one route would send effort to its model. */
	supported: boolean;
	/**
	 * The union of the supporting routes' ladders, in {@link REASONING_EFFORT_LEVELS}
	 * order. Absent when any supporting route publishes no ladder: that route
	 * passes every level through, so no level can be ruled out.
	 */
	effort_values?: string[];
}

/** The route fields the merge reads (`HostModelEntry` and route supply rows carry them). */
export interface ReasoningRoute {
	thinking_mode?: "tool";
	reasoning?: { supported: boolean; effort_values?: string[] };
}

/**
 * Merge the advertised reasoning of a logical model's routes.
 *
 * - A route using Bound's think tool (`thinking_mode: "tool"`) suppresses effort,
 *   so it counts as known and not supporting.
 * - The model supports effort when any other route advertises `supported: true`.
 *   The executing host clamps to its own ladder, so the offered ladder is the
 *   union of the supporting routes' ladders.
 * - Returns undefined when no route says anything (an older host's
 *   advertisement): support is unknown.
 */
export function mergeRouteReasoning(routes: readonly ReasoningRoute[]): ModelReasoning | undefined {
	let known = false;
	let supported = false;
	let unbounded = false;
	const listed = new Set<string>();
	for (const route of routes) {
		if (route.thinking_mode === "tool") {
			known = true;
			continue;
		}
		if (!route.reasoning) continue;
		known = true;
		if (!route.reasoning.supported) continue;
		supported = true;
		const ladder = route.reasoning.effort_values ?? [];
		if (ladder.length === 0) unbounded = true;
		for (const level of ladder) listed.add(level);
	}
	if (!known) return undefined;
	if (!supported) return { supported: false };
	const ladder = REASONING_EFFORT_LEVELS.filter((level) => listed.has(level));
	return unbounded || ladder.length === 0
		? { supported: true }
		: { supported: true, effort_values: ladder };
}

/**
 * The levels to offer for a model: its advertised ladder, else the whole
 * {@link REASONING_EFFORT_LEVELS} vocabulary.
 */
export function effortChoices(reasoning: ModelReasoning | undefined): string[] {
	return reasoning?.effort_values?.length
		? [...reasoning.effort_values]
		: [...REASONING_EFFORT_LEVELS];
}
