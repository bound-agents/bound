import type { ThreadHistoryMark } from "@bound/core";
import type { LLMMessage, ToolDefinition } from "@bound/llm";
import type { ContextDebugInfo, ContextReductionReport, ContextSection } from "@bound/shared";
import { compareBytewise } from "@bound/shared";
import type { AnnotationState } from "./annotation/annotate";
import type { PromptSources } from "./stable-prefix";

/**
 * Inputs baked into a cached prompt and its message projection, other than the
 * message rows. Any difference, including appearing or being cleared, means the
 * cached state must be rebuilt.
 */
export interface WarmStateKey {
	/** Hash of the tool definitions the model receives. */
	toolFingerprint: string;
	/** `cluster_config['persona']`; `null` when unset. */
	persona: string | null;
	/** `cluster_config['agent_name']` (#349); `null` when unset. */
	agentName: string | null;
	/** Session-frozen prompt bytes (boundless git-context and context-files). */
	frozenSessionPrompt: string | undefined;
	/** Per-route suffix plus the model's prompt additions (#568). */
	systemPromptSuffix: string | undefined;
	/** Resolved model whose provider-facing projection produced the messages. */
	modelId: string | undefined;
	/** Vision support used when image blocks were projected. */
	vision: boolean | undefined;
	/** Effective file read scope, canonicalized from resolveReadScope. */
	readScope: string;
}

type ColdReason = NonNullable<ContextDebugInfo["cachePathReason"]>;

const KEY_CHANGE_REASONS: Record<keyof WarmStateKey, ColdReason> = {
	toolFingerprint: "tool-change",
	persona: "persona-change",
	agentName: "persona-change",
	frozenSessionPrompt: "session-prompt-change",
	systemPromptSuffix: "session-prompt-change",
	modelId: "model-change",
	vision: "model-change",
	readScope: "read-scope-change",
};

/**
 * The one rule for reusing warm state: the key is equal, no message row the
 * state was built from has changed, and nothing its prompt repeats from elsewhere
 * has been redacted. Returns why it is stale, or undefined when it is still valid.
 */
export function warmStateStaleReason(
	cached: CachedTurnState | undefined,
	current: WarmStateKey,
	historyUnchanged: (mark: ThreadHistoryMark) => boolean,
	sourcesCurrent: (sources: PromptSources) => boolean,
): ColdReason | undefined {
	if (!cached) return "no-stored-state";
	for (const field of Object.keys(KEY_CHANGE_REASONS) as Array<keyof WarmStateKey>) {
		if (cached.key[field] !== current[field]) return KEY_CHANGE_REASONS[field];
	}
	if (!historyUnchanged(cached.history)) return "history-changed";
	return sourcesCurrent(cached.promptSources) ? undefined : "source-redacted";
}

export interface CachedTurnState {
	/** The stored messages array from the previous turn */
	messages: LLMMessage[];
	/** The system prompt string (stable content only) */
	systemPrompt: string;
	/** Indices of cache messages in the stored array */
	cacheMessagePositions: number[];
	/** Index of the fixed cache message (set on cold path, never moves while warm) */
	fixedCacheIdx: number;
	/** Message rows the stored array was built from; later rows are the warm delta. */
	history: ThreadHistoryMark;
	/** Every other input it was built from. */
	key: WarmStateKey;
	/**
	 * Other threads' summaries and memories `systemPrompt` repeats (#909). Not part
	 * of the key: they are checked for redaction, not compared with current ones. The
	 * tail is rebuilt every turn, so its sources are not kept.
	 */
	promptSources: PromptSources;
	/**
	 * The AssemblyClock instant (epoch ms) the stored messages were annotated
	 * with. Reused on warm hits so a delegated warm turn ships the SAME nowMs the
	 * history rows were rendered under — the consumer's range re-annotation then
	 * matches byte-for-byte (R-UD4). Optional for backward compat with older
	 * cached-state fixtures.
	 */
	assemblyNowMs?: number;
	/**
	 * #885: whether the cold build ran under budget pressure. Warm turns keep
	 * the reduced tail caps it chose, as the inner-loop refresh does.
	 */
	budgetPressure?: boolean;
	/** Cold row-converter state, continued only by appended rows. */
	annotationState?: AnnotationState;
	/**
	 * Section breakdown captured from the cold-path build. Reused on warm hits
	 * so context_debug.sections stays populated across the warm-path lifecycle.
	 * Stable-prefix sections (system, skill-context, tools) are reused as-is;
	 * dynamic ones (history, memory, task-digest, volatile-other) are recomputed
	 * from the current turn's volatile context and stored messages.
	 */
	debugSections?: ContextSection[];
	/**
	 * #483: the cold build's reduction report. Warm turns carry its tier
	 * partition forward (warm never re-tiers) and add their own deltas/stubs.
	 */
	reduction?: ContextReductionReport;
	/**
	 * #1099: delivered background rows these messages already show as developer
	 * messages, and the latest delivery instant among them.
	 */
	projectedDeliveries?: import("./background-delivery").ProjectedDeliveries;
}

/**
 * Canonicalize a value for hashing so the result is independent of object-key
 * insertion order. `JSON.stringify` preserves key order, so a `parameters`
 * schema re-parsed or rebuilt with its keys in a different order between turns
 * would otherwise serialize differently and flip the tool fingerprint. Arrays
 * keep their order (semantically meaningful); object keys are sorted bytewise
 * (locale-independent, matching the tool-name sort) and recursed.
 */
function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonicalize);
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort(compareBytewise)) {
			out[key] = canonicalize((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

/**
 * Compute a deterministic fingerprint for the current tool set.
 * Independent of tool array order (sorted by name) and of parameter-schema key
 * order (canonicalized), so the same logical tool set always hashes the same —
 * a different fingerprint means the tool set genuinely changed. Returns a
 * 16-character hex string (SHA256 truncated).
 *
 * Pass the tool list the model actually receives (the merged registry +
 * client + platform set), not a partial slice, so the fingerprint tracks
 * exactly what a turn-to-turn change would alter.
 */
export function computeToolFingerprint(tools: ToolDefinition[] | undefined): string {
	if (!tools || tools.length === 0) return "empty";

	// Defensive: skip any malformed entry without a function definition. The
	// fingerprint is a cache-keying hint — a bad entry must degrade the hash,
	// never throw and abort the agent loop.
	const valid = tools.filter((t) => t?.function?.name !== undefined);
	if (valid.length === 0) return "empty";

	// Sort by tool name for determinism, then stringify.
	// Bytewise, not localeCompare: the fingerprint must be identical across
	// hosts regardless of ICU locale, or warm-path tool-set comparison and
	// cross-host delegation would see phantom tool changes.
	const sorted = [...valid].sort((a, b) => compareBytewise(a.function.name, b.function.name));

	const key = sorted
		.map((t) => `${t.function.name}:${JSON.stringify(canonicalize(t.function.parameters))}`)
		.join("|");

	// Use Bun's CryptoHasher for SHA256
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(key);
	return hasher.digest("hex").slice(0, 16);
}
