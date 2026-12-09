/**
 * Consolidation context builder — assembles the prompt for the built-in
 * consolidation task type.
 *
 * The consolidation task keeps the main agent's memory lifecycle moving:
 * `default`-tier notes accumulate, consolidation rolls related ones into
 * `_summary:<topic>` entries (linked with `summarizes` edges, children demoted
 * to `detail`), refreshes summaries whose children changed, and keeps the
 * `summary` tier under the Working Knowledge cap so summaries do not spill into
 * `<older-summaries>`.
 *
 * Like the heartbeat, the context builder does detection (what needs
 * consolidating) in code; the agent reads the candidates and does the
 * synthesis. Every read is scoped to the main-agent namespace.
 */

import type { Database } from "bun:sqlite";
import {
	type ConsolidationMemoryRow,
	findActiveMemoryEntryByKey,
	listMemoryTierCountsForConsolidation,
	listStaleSummariesForConsolidation,
	listSummaryTierEntriesForConsolidation,
	listUncoveredDefaultMemoryForConsolidation,
} from "@bound/core";
import { WORKING_KNOWLEDGE_SUMMARY_CAP } from "./summary-extraction";

const DEFAULT_CONSOLIDATION_INSTRUCTIONS = `1. For each uncovered cluster, write or update _summary:<prefix> (tier 'summary', 2-4 sentences), connect a 'summarizes' edge to each child, and set the children to tier 'detail'. When a cluster names an existing summary, fold the new children into it instead of creating a second one.
2. For each stale summary, re-read its children and rewrite it.
3. When the summary tier is over cap, demote completed or ephemeral notes (old _outcome:* entries, finished burndown and issue logs) to 'detail', or roll related entries into one topic _summary:*.
4. Work the highest-impact items first and stay bounded per pass. If nothing needs attention, respond briefly.`;

/**
 * A date-shaped trailing key segment: a 4-digit year optionally followed by
 * a month/day (`-MM`, `-MM-DD`, `MMDD`), a quarter (`-Q1`..`-Q4`), and an
 * optional time component (`T0930`, `T09:30:00Z`). Non-date segments that
 * merely start with digits (`2027-plan`, `123`) do not match.
 */
const DATE_SUFFIX_RE = /^\d{4}(?:-Q[1-4]|-\d{2}(?:-\d{2})?|\d{4})?(?:T[\d:.]+Z?)?$/;

/** Auto-extracted per-thread facts (`thread_<uuid>_fact_<n>`). */
const THREAD_FACT_RE = /^thread_[0-9a-f-]+_fact_\d+$/i;

/** Minimum entries for a group to count as a cluster. */
const MIN_CLUSTER_SIZE = 3;
/** Clusters rendered per pass. */
const MAX_CLUSTERS = 10;
/** Entries listed per cluster. */
const MAX_ENTRIES_PER_CLUSTER = 10;
/** Stale summaries listed per pass. */
const MAX_STALE_SUMMARIES = 20;
/** Top-level prefixes shown in the summary-tier overflow breakdown. */
const MAX_OVERFLOW_PREFIXES = 8;
/** Oldest non-`_summary:` summary-tier entries offered as demotion candidates. */
const MAX_OVERFLOW_CANDIDATES = 15;

export function buildConsolidationContext(db: Database): string {
	const instructions = loadConsolidationInstructions(db);
	const uncovered = listUncoveredDefaultMemoryForConsolidation(db);
	const threadFacts = uncovered.filter((e) => THREAD_FACT_RE.test(e.key));
	const topical = uncovered.filter((e) => !THREAD_FACT_RE.test(e.key));

	const candidateSection = buildCandidateSection(db, topical, threadFacts.length);
	const overflowSection = buildSummaryOverflowSection(db);
	const staleSection = buildStaleSummarySection(db);
	const statsSection = buildStatsSection(db, threadFacts.length);

	return `You are running a scheduled memory consolidation pass.

## Standing Instructions
These are your self-maintained consolidation policies. You can update them via the memory tool (key: \`_consolidation_instructions\`). Constraints: (1) each instruction must be a consolidation rule or response policy. (2) The total instruction set is capped at 2000 characters. (3) A healthy pass works the sections below and exits — do not create work beyond what they show.

${instructions}

## Uncovered Default-Tier Clusters
${candidateSection}

## Summary-Tier Overflow
${overflowSection}

## Stale Summaries
${staleSection}

## Memory Stats
${statsSection}

Work the sections above, highest impact first. If nothing needs attention, respond briefly with what you observed.`;
}

/** Agent-editable consolidation policy text (`_consolidation_instructions` key), falling back to {@link DEFAULT_CONSOLIDATION_INSTRUCTIONS} when never customized. */
function loadConsolidationInstructions(db: Database): string {
	return (
		findActiveMemoryEntryByKey(db, "_consolidation_instructions", null)?.value ??
		DEFAULT_CONSOLIDATION_INSTRUCTIONS
	);
}

/** Collapse whitespace so a multi-line value stays on one prompt line. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Key with a trailing date-shaped segment removed, when present. */
function stripDateSuffix(key: string): string {
	const colonIdx = key.lastIndexOf(":");
	if (colonIdx > 0 && DATE_SUFFIX_RE.test(key.slice(colonIdx + 1))) {
		return key.slice(0, colonIdx);
	}
	return key;
}

interface Cluster {
	prefix: string;
	entries: ConsolidationMemoryRow[];
}

/**
 * Group namespaced entries hierarchically, each entry landing in at most one
 * cluster: (1) exact key after date-suffix stripping, (2) the first two
 * segments for keys with 3+ segments, (3) the top-level namespace. A group
 * becomes a cluster at {@link MIN_CLUSTER_SIZE} entries; smaller groups fall
 * through to the next, coarser level.
 */
function clusterConsolidationCandidates(entries: ConsolidationMemoryRow[]): Cluster[] {
	const clusters: Cluster[] = [];
	let remaining = entries
		.filter((e) => e.key.includes(":"))
		.map((entry) => ({ entry, segments: stripDateSuffix(entry.key).split(":") }));

	const levels: Array<(segments: string[]) => string | null> = [
		(segments) => segments.join(":"),
		(segments) => (segments.length >= 3 ? `${segments[0]}:${segments[1]}` : null),
		(segments) => segments[0] ?? null,
	];

	for (const groupKeyOf of levels) {
		const groups = new Map<string, typeof remaining>();
		for (const item of remaining) {
			const groupKey = groupKeyOf(item.segments);
			if (groupKey === null) continue;
			const group = groups.get(groupKey) ?? [];
			group.push(item);
			groups.set(groupKey, group);
		}
		const claimed = new Set<ConsolidationMemoryRow>();
		for (const [prefix, items] of groups) {
			if (items.length < MIN_CLUSTER_SIZE) continue;
			clusters.push({ prefix, entries: items.map((i) => i.entry) });
			for (const i of items) claimed.add(i.entry);
		}
		remaining = remaining.filter((i) => !claimed.has(i.entry));
	}

	return clusters.sort(
		(a, b) => b.entries.length - a.entries.length || a.prefix.localeCompare(b.prefix),
	);
}

function buildCandidateSection(
	db: Database,
	topical: ConsolidationMemoryRow[],
	threadFactCount: number,
): string {
	const factLine =
		threadFactCount > 0
			? `${threadFactCount} auto-extracted thread facts (thread_<id>_fact_<n>) are uncovered; fold durable ones into topic entries, leave the rest.`
			: null;

	if (topical.length === 0) {
		return factLine ?? "No unconsolidated entries found.";
	}

	const clusters = clusterConsolidationCandidates(topical);
	const blocks: string[] = [];
	for (const cluster of clusters.slice(0, MAX_CLUSTERS)) {
		const summaryKey = `_summary:${cluster.prefix}`;
		const existing = findActiveMemoryEntryByKey(db, summaryKey, null)
			? ` (existing summary: ${summaryKey} — update & link new children)`
			: "";
		const shown = cluster.entries.slice(0, MAX_ENTRIES_PER_CLUSTER);
		const lines = shown.map((e) => `- ${e.key}: ${oneLine(e.snippet)}`);
		const hidden = cluster.entries.length - shown.length;
		if (hidden > 0) lines.push(`- ... and ${hidden} more`);
		blocks.push(
			`### ${cluster.prefix} (${cluster.entries.length} entries)${existing}\n${lines.join("\n")}`,
		);
	}

	const hiddenClusters = clusters.slice(MAX_CLUSTERS);
	if (hiddenClusters.length > 0) {
		const hiddenEntries = hiddenClusters.reduce((n, c) => n + c.entries.length, 0);
		blocks.push(
			`... and ${hiddenClusters.length} more clusters (${hiddenEntries} entries) for later passes.`,
		);
	}
	if (blocks.length === 0) {
		blocks.push(`No clusters of ${MIN_CLUSTER_SIZE}+ uncovered entries.`);
	}
	if (factLine) blocks.push(factLine);
	return blocks.join("\n\n");
}

/** Top-level namespace of a key (text before the first `:`, or the whole key). */
function topLevelPrefix(key: string): string {
	const idx = key.indexOf(":");
	return idx > 0 ? key.slice(0, idx) : key;
}

function calendarDate(iso: string): string {
	return iso.slice(0, 10);
}

function buildSummaryOverflowSection(db: Database): string {
	const summaries = listSummaryTierEntriesForConsolidation(db);
	const cap = WORKING_KNOWLEDGE_SUMMARY_CAP;
	if (summaries.length <= cap) return `Within cap (${summaries.length}/${cap}).`;

	const overflow = summaries.length - cap;
	const lines = [
		`Over cap (${summaries.length}/${cap} — ${overflow} entries overflowing into <older-summaries>).`,
		"",
		"By prefix:",
	];

	// Rows arrive oldest-first, so the first row seen per prefix is its oldest.
	const byPrefix = new Map<string, { n: number; oldest: string; newest: string }>();
	for (const s of summaries) {
		const prefix = topLevelPrefix(s.key);
		const stat = byPrefix.get(prefix);
		if (stat) {
			stat.n++;
			stat.newest = s.modified_at;
		} else {
			byPrefix.set(prefix, { n: 1, oldest: s.modified_at, newest: s.modified_at });
		}
	}
	const prefixes = [...byPrefix.entries()].sort(
		(a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]),
	);
	for (const [prefix, stat] of prefixes.slice(0, MAX_OVERFLOW_PREFIXES)) {
		lines.push(
			`- ${prefix}: ${stat.n} (oldest ${calendarDate(stat.oldest)}, newest ${calendarDate(stat.newest)})`,
		);
	}

	const candidates = summaries
		.filter((s) => !s.key.startsWith("_summary:"))
		.slice(0, MAX_OVERFLOW_CANDIDATES);
	if (candidates.length > 0) {
		lines.push("", "Oldest demotion / roll-up candidates:");
		for (const c of candidates) {
			lines.push(`- ${c.key} (${calendarDate(c.modified_at)}): ${oneLine(c.snippet)}`);
		}
	}
	return lines.join("\n");
}

function buildStaleSummarySection(db: Database): string {
	const stale = listStaleSummariesForConsolidation(db);
	if (stale.length === 0) return "No stale summaries found.";

	const lines = stale
		.slice(0, MAX_STALE_SUMMARIES)
		.map((s) => `- ${s.key}: ${s.stale_children} children modified since last summary`);
	const hidden = stale.length - MAX_STALE_SUMMARIES;
	if (hidden > 0) lines.push(`- ... and ${hidden} more stale summaries`);
	return lines.join("\n");
}

const TIER_ORDER = ["pinned", "summary", "default", "detail"];

function buildStatsSection(db: Database, threadFactCount: number): string {
	const { main, auxActive } = listMemoryTierCountsForConsolidation(db);
	const counts = new Map(main.map((r) => [r.tier, r.n]));
	const tiers = [...TIER_ORDER, ...[...counts.keys()].filter((t) => !TIER_ORDER.includes(t))];
	const parts = tiers.map((t) => `${t}=${counts.get(t) ?? 0}`).join(", ");
	const total = main.reduce((sum, r) => sum + r.n, 0);

	const lines = [`${total} total (${parts})`];
	if (auxActive > 0) {
		lines.push(`Aux-agent namespaces: ${auxActive} entries (not consolidated by this pass)`);
	}
	if (threadFactCount > 0) lines.push(`Unlinked thread facts: ${threadFactCount}`);
	return lines.join("\n");
}
