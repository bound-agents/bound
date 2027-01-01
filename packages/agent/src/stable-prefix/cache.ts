/**
 * Per-thread memoization cache for the rendered stable volatile subsection.
 *
 * Background. R-VC25 mandates that the stable-prefix subsection of the
 * volatile context be byte-stable across cold rebuilds within the cache TTL
 * window. The renderer (`composeStableVolatileSubsection`) is provably pure;
 * the collector (`collectStableVolatileInputs`) reads fresh DB state every
 * call, and that state CAN mutate within a TTL window through paths the
 * change-log doesn't track.
 *
 * The documented exception. `semantic_memory.last_accessed_at` is bumped by
 * `bumpRenderedDetailEntries` and other relevance-hint paths via direct SQL
 * — explicitly NOT routed through the change-log outbox per CONTRIBUTING.md
 * narrow exception #1. The Discoverable Archive renderer sorts detail entries
 * by `last_accessed_at DESC`, so any bump shifts the on-wire byte
 * representation of the stable subsection. The R-VC25 drift detector
 * classifies this as a `flavor:collect` violation.
 *
 * Live evidence (a 20-second window between two cold rebuilds on the
 * same thread):
 *
 *   - system block sha256 prefix mutated `eb0117b763bb` → `b55dff2241a9`
 *   - system text length identical (279,865 chars) — same length, different
 *     bytes, in-place reordering of the Discoverable Archive `Uncategorized`
 *     cluster
 *   - `tokens_cache_read` collapsed from 247,071 → 5,450 (every cumulative
 *     cache entry orphaned in a single turn)
 *   - `tokens_cache_write` ballooned to 248,278 to re-prime the new prefix
 *
 * Cache contract. The full invariant set lives in
 * `__tests__/cache.test.ts`; the load-bearing one is K1:
 *
 *   K1 Within-window byte stability — for a given thread within the TTL
 *      window, repeated calls return byte-identical output even if the
 *      underlying DB state mutated between calls.
 *
 * Scenario A (#178). A never-compacted thread carries a frozen sibling-summary
 * seed on its stable channel. The seed is per-thread, and so is this cache, so
 * the seed is rendered into the cached bytes and frozen with them: sibling
 * summaries that regenerate mid-window do not re-render the prefix. The entry
 * records whether it was seeded, and a call whose seed presence differs is a
 * miss — the Scenario A → B transition (first compaction) drops the seed
 * instead of duplicating it beside Scenario B's varying delta. Redaction is also
 * a miss (#909): frozen bytes must not keep serving a sibling summary whose
 * messages were redacted, or a memory that was erased. Ordinary memory edits and
 * deletions are not; they wait for the window to end.
 *
 * The cache is per-process / per-host. It does NOT need cross-host sync
 * because `last_accessed_at` is a per-host hint by design. Cache TTL aligns
 * with the Bedrock prompt cache TTL (1h) so cache window flips coincide
 * with the upstream cache also expiring — single coordinated refresh.
 */

import type { Database } from "bun:sqlite";
import {
	findThreadTitleById,
	type MemoryVersion,
	readRedactionMark,
	wasAnyMemoryErased,
} from "@bound/core";
import { capWorkingKnowledgeSummaries } from "../summary-extraction";
import { collectStableVolatileInputs } from "./collect";
import { composeStableVolatileSubsection, type StableSubsectionSeed } from "./compose";
import { fingerprintWithStableSeed, hashStableVolatileInputs } from "./hash";

/** TTL window matching the Bedrock 1h prompt cache TTL. */
export const STABLE_SUBSECTION_TTL_MS = 60 * 60 * 1000;

/** A sibling summary quoted in a prompt, and the redactions it reflected when quoted. */
export interface QuotedSummary {
	threadId: string;
	through: string;
	redactions: string | null;
	/** The stored title rendered beside the summary when quoted. */
	title: string | null;
}

export function quoteSummaries(
	db: Database,
	rows: ReadonlyArray<{ id: string; summary_through: string; title: string | null }>,
): QuotedSummary[] {
	return rows.map(({ id, summary_through, title }) => ({
		threadId: id,
		through: summary_through,
		redactions: readRedactionMark(db, id, summary_through),
		title,
	}));
}

/** Stored text a prompt repeats, and the version it repeats (#909). */
export interface PromptSources {
	summaries: ReadonlyArray<QuotedSummary>;
	memories: ReadonlyArray<MemoryVersion>;
	/**
	 * Other threads' titles shown without a summary, which only the tail does. A
	 * title beside a quoted summary goes stale with it.
	 */
	titles?: ReadonlyArray<{ threadId: string; title: string }>;
	/**
	 * Set when the prompt repeats a memory's text that has no ID to list, so a
	 * caller cannot tell whether redaction reached it (R-ET106).
	 */
	untracked?: boolean;
}

type RenderableMemory = { id?: string; key: string; modifiedAt: string };

/**
 * The memories whose text Working Knowledge shows, by ID, with `untracked` set
 * when one has no ID to list; the rest appear by key only (R-ET106).
 */
export function memorySources(input: {
	pinned: ReadonlyArray<RenderableMemory>;
	summaries: ReadonlyArray<RenderableMemory>;
}): Pick<PromptSources, "memories" | "untracked"> {
	const shown = [...input.pinned, ...capWorkingKnowledgeSummaries(input.summaries).kept];
	const memories = shown.flatMap(({ id, modifiedAt }) =>
		id === undefined ? [] : [{ id, modifiedAt }],
	);
	return memories.length < shown.length ? { memories, untracked: true } : { memories };
}

/**
 * False once redaction has reached anything the prompt repeats. Rows do not record
 * why a title changed, so any change to a listed one counts.
 */
export function arePromptSourcesCurrent(db: Database, sources: PromptSources): boolean {
	return (
		sources.summaries.every((q) => readRedactionMark(db, q.threadId, q.through) === q.redactions) &&
		!wasAnyMemoryErased(db, sources.memories) &&
		(sources.titles ?? []).every(
			({ threadId, title }) => findThreadTitleById(db, threadId)?.title === title,
		)
	);
}

interface CachedEntry {
	lines: string[];
	/** Fingerprint of the inputs that rendered `lines` (not of current DB state). */
	inputFingerprint: string;
	createdAtMs: number;
	budgetPressure: boolean;
	/** Whether `lines` carry a Scenario A cross-thread seed. */
	seeded: boolean;
	/** Stored text `lines` repeat. */
	sources: PromptSources;
}

/**
 * Rendered stable subsection plus the fingerprint of the exact inputs that
 * produced it. A cache hit returns the fingerprint captured at render time,
 * so the drift detector never pairs cached bytes with a fresh fingerprint of
 * inputs that did not render them (#303).
 */
export interface StableSubsectionSnapshot {
	lines: string[];
	inputFingerprint: string;
	/** Stored text `lines` repeat. */
	sources: PromptSources;
	/**
	 * Epoch ms at which `lines` were rendered (the collect instant of
	 * `inputFingerprint`). On a hit this is the original render time, not the
	 * current request, so the drift detector can open its change_log window
	 * where the fingerprint was actually taken.
	 */
	renderedAtMs: number;
}

export interface GetStableSubsectionParams {
	db: Database;
	threadId: string;
	budgetPressure: boolean;
	/**
	 * Current host's `host_name`, threaded into the cluster-model collector so
	 * the `<stable-context>` `local` flags reflect this host. Constant per
	 * process, so it does NOT participate in the per-thread cache key.
	 */
	siteId?: string;
	/**
	 * Scenario A's cross-thread seed as rendered by the caller on THIS call.
	 * Used only on a miss: a hit returns the seed frozen at render time even if
	 * the caller's current seed lines differ. Seed presence (not content)
	 * participates in the hit test.
	 */
	seed?: StableSubsectionSeed;
	/** Sibling summaries `seed` quotes. */
	quotes?: ReadonlyArray<QuotedSummary>;
	/** TTL override for tests. Defaults to STABLE_SUBSECTION_TTL_MS. */
	ttlMs?: number;
	/** Input collector override for tests. Defaults to collectStableVolatileInputs. */
	collect?: typeof collectStableVolatileInputs;
	/** Wall-clock override for tests. Defaults to Date.now(). */
	nowMs?: number;
}

/**
 * Per-thread memoization cache for the stable volatile subsection.
 *
 * The cache is intentionally an instance class (not a module-level
 * singleton) so tests can construct fresh instances and the agent loop
 * can reset it on cache-relevant invalidation events (summary regen,
 * skill activation/retirement, persona change).
 */
export class StableSubsectionCache {
	private readonly entries = new Map<string, CachedEntry>();

	/**
	 * Get the rendered stable volatile subsection for `threadId`.
	 *
	 * On cache hit (entry exists, matches the requested budget mode, and is
	 * within TTL, and repeats nothing redacted since), returns the cached lines.
	 *
	 * On cache miss, collects fresh inputs, renders, stores in cache, and returns.
	 */
	get(params: GetStableSubsectionParams): string[] {
		return this.getSnapshot(params).lines;
	}

	/** Same as {@link get}, also returning the fingerprint and render time of the rendering inputs. */
	getSnapshot(params: GetStableSubsectionParams): StableSubsectionSnapshot {
		const ttlMs = params.ttlMs ?? STABLE_SUBSECTION_TTL_MS;
		const nowMs = params.nowMs ?? Date.now();

		// Scavenge expired entries — keeps memory bounded across long-lived
		// processes with many threads. Cheap O(N) over current entries; runs
		// on every `get` so we never accumulate stale entries in lieu of
		// background sweeping.
		this.scavenge(ttlMs, nowMs);

		const seed = params.seed ?? {};
		const seeded = seed.crossThreadLines !== undefined;
		const cached = this.entries.get(params.threadId);
		if (
			cached &&
			cached.budgetPressure === params.budgetPressure &&
			cached.seeded === seeded &&
			nowMs - cached.createdAtMs < ttlMs &&
			arePromptSourcesCurrent(params.db, cached.sources)
		) {
			return {
				lines: cached.lines,
				inputFingerprint: cached.inputFingerprint,
				sources: cached.sources,
				renderedAtMs: cached.createdAtMs,
			};
		}

		const inputs = (params.collect ?? collectStableVolatileInputs)(
			params.db,
			params.budgetPressure,
			params.siteId,
		);
		const lines = composeStableVolatileSubsection(inputs, seed);
		const inputFingerprint = fingerprintWithStableSeed(hashStableVolatileInputs(inputs), seed);
		const sources: PromptSources = { summaries: params.quotes ?? [], ...memorySources(inputs) };
		this.entries.set(params.threadId, {
			lines,
			inputFingerprint,
			createdAtMs: nowMs,
			budgetPressure: params.budgetPressure,
			seeded,
			sources,
		});
		return { lines, inputFingerprint, sources, renderedAtMs: nowMs };
	}

	/**
	 * Force-invalidate the cache entry for `threadId`. The next `get`
	 * call will re-collect and re-render. Used by cache-relevant
	 * invalidation events (summary regen, persona change, etc).
	 */
	invalidate(threadId: string): void {
		this.entries.delete(threadId);
	}

	/**
	 * Drop every entry whose age exceeds `ttlMs`. Called automatically
	 * on `get` to keep memory bounded; exposed for tests + diagnostic
	 * tooling.
	 */
	scavenge(ttlMs: number, nowMs: number): number {
		let evicted = 0;
		for (const [key, entry] of this.entries) {
			if (nowMs - entry.createdAtMs >= ttlMs) {
				this.entries.delete(key);
				evicted++;
			}
		}
		return evicted;
	}

	/** Current number of cached entries. Diagnostic / test seam. */
	size(): number {
		return this.entries.size;
	}

	/** Drop all cached entries. Diagnostic / test seam. */
	clear(): void {
		this.entries.clear();
	}
}

/**
 * Process-wide singleton cache used by the agent loop. One instance is
 * shared across all threads on a host so per-thread cache entries can
 * be looked up by threadId. Tests construct their own instances via
 * `new StableSubsectionCache()` to keep state isolated.
 */
export const sharedStableSubsectionCache = new StableSubsectionCache();
