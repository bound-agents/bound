/**
 * Coverage for buildConsolidationContext and its private section builders.
 *
 * Exercises hierarchical candidate grouping, existing-summary hints, coverage
 * exclusion, namespace scoping, thread-fact separation, the summary-tier
 * overflow section, stale-summary detection, prompt bounds, and the stats block
 * against a real schema'd SQLite DB.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import { buildConsolidationContext } from "../consolidation-context";
import { WORKING_KNOWLEDGE_SUMMARY_CAP } from "../summary-extraction";

const SITE = "00000000-0000-0000-0000-00000000c0de";

function addMemory(
	db: Database,
	key: string,
	value: string,
	opts: { tier?: string; modifiedAt?: string; agentId?: string | null } = {},
): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"semantic_memory",
		{
			id: randomUUID(),
			key,
			value,
			source: "test",
			created_at: now,
			modified_at: opts.modifiedAt ?? now,
			last_accessed_at: now,
			deleted: 0,
			tier: opts.tier ?? "default",
			agent_id: opts.agentId ?? null,
		},
		SITE,
	);
}

function addEdge(
	db: Database,
	sourceKey: string,
	targetKey: string,
	agentId: string | null = null,
): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"memory_edges",
		{
			id: randomUUID(),
			source_key: sourceKey,
			target_key: targetKey,
			relation: "summarizes",
			weight: 1,
			created_at: now,
			modified_at: now,
			deleted: 0,
			context: null,
			agent_id: agentId,
		},
		SITE,
	);
}

/** Text of one `## <title>` section (up to the next `## ` heading). */
function section(out: string, title: string): string {
	const start = out.indexOf(`## ${title}\n`);
	expect(start).toBeGreaterThanOrEqual(0);
	const rest = out.slice(start + title.length + 4);
	const end = rest.indexOf("\n## ");
	return end === -1 ? rest : rest.slice(0, end);
}

describe("buildConsolidationContext", () => {
	let db: Database;

	beforeAll(() => {
		db = createDatabase(":memory:");
		applySchema(db);
	});

	beforeEach(() => {
		db.run("DELETE FROM semantic_memory");
		db.run("DELETE FROM memory_edges");
	});

	afterAll(() => {
		db.close();
	});

	it("uses the default instruction text when no custom policy is stored", () => {
		const out = buildConsolidationContext(db);
		expect(out).toContain("scheduled memory consolidation pass");
		expect(out).toContain("write or update _summary:<prefix>");
		expect(out).toContain("re-read its children");
		expect(out).toContain("summary tier is over cap");
		expect(out).toContain("respond briefly");
		expect(out).toContain("No unconsolidated entries found.");
		expect(out).toContain("No stale summaries found.");
		expect(out).toContain(`Within cap (0/${WORKING_KNOWLEDGE_SUMMARY_CAP}).`);
	});

	it("loads custom standing instructions from _consolidation_instructions", () => {
		addMemory(db, "_consolidation_instructions", "Custom rule: never merge code notes.");
		const out = buildConsolidationContext(db);
		expect(out).toContain("Custom rule: never merge code notes.");
		expect(out).not.toContain("write or update _summary:<prefix>");
		// The instruction key is never itself a candidate.
		expect(section(out, "Uncovered Default-Tier Clusters")).toContain(
			"No unconsolidated entries found.",
		);
	});

	it("ignores an aux-namespace _consolidation_instructions override", () => {
		addMemory(db, "_consolidation_instructions", "Aux-only rule.", { agentId: "aux-1" });
		const out = buildConsolidationContext(db);
		expect(out).not.toContain("Aux-only rule.");
		expect(out).toContain("write or update _summary:<prefix>");
	});

	it("surfaces clusters of 3+ entries, grouping date suffixes together", () => {
		addMemory(db, "curiosity:topic-a:2026-01-01", "first body about topic a");
		addMemory(db, "curiosity:topic-a:2026-02-02", "second body\nabout topic a");
		addMemory(db, "curiosity:topic-a:2025-12-31", "third body about topic a");
		const out = buildConsolidationContext(db);
		expect(out).toContain("### curiosity:topic-a (3 entries)\n");
		expect(out).toContain("- curiosity:topic-a:2026-01-01: first body about topic a");
		// Multi-line values are flattened onto one prompt line.
		expect(out).toContain("- curiosity:topic-a:2026-02-02: second body about topic a");
	});

	it("clusters namespaces beyond curiosity:/research:", () => {
		for (const d of ["2027-01-01", "2027-02-01", "2027-03-01"]) {
			addMemory(db, `universalis:scylla-latency:${d}`, `u ${d}`);
			addMemory(db, `_feedback:correction:tone-${d}`, `f ${d}`);
		}
		const out = buildConsolidationContext(db);
		expect(out).toContain("### universalis:scylla-latency (3 entries)");
		expect(out).toContain("### _feedback:correction (3 entries)");
	});

	it("groups by the first two segments when exact keys are unique", () => {
		addMemory(db, "bound:issue:27:shipped", "a");
		addMemory(db, "bound:issue:474:closed", "b");
		addMemory(db, "bound:issue:489:closed", "c");
		addMemory(db, "bound:issue:530:opened:2027-01-01", "d");
		const out = buildConsolidationContext(db);
		expect(out).toContain("### bound:issue (4 entries)");
	});

	it("falls back to the top-level namespace for scattered keys", () => {
		addMemory(db, "research:alpha", "a");
		addMemory(db, "research:beta:one", "b");
		addMemory(db, "research:gamma:2027-05-05", "c");
		const out = buildConsolidationContext(db);
		expect(out).toContain("### research (3 entries)");
	});

	it("assigns each entry to the most specific cluster only", () => {
		for (const d of ["2027-01-01", "2027-01-02", "2027-01-03"]) {
			addMemory(db, `bound:release:v1:${d}`, d);
		}
		addMemory(db, "bound:alpha", "x");
		addMemory(db, "bound:beta", "y");
		const out = buildConsolidationContext(db);
		expect(out).toContain("### bound:release:v1 (3 entries)");
		// The two leftovers do not reach the 3-entry threshold at the top level.
		expect(out).not.toContain("### bound (");
		expect(out).not.toContain("### bound:release (");
	});

	it("drops groups below 3 entries and ignores keys with no namespace", () => {
		addMemory(db, "research:small:2026-01-01", "a");
		addMemory(db, "research:small:2026-01-02", "b");
		addMemory(db, "plain-one", "p1");
		addMemory(db, "plain-two", "p2");
		addMemory(db, "plain-three", "p3");
		const out = buildConsolidationContext(db);
		expect(out).toContain("No clusters of 3+ uncovered entries.");
		expect(out).not.toContain("### research");
	});

	it("still surfaces a cluster with an existing summary, with an update hint", () => {
		addMemory(db, "curiosity:done:2026-01-01", "x");
		addMemory(db, "curiosity:done:2026-01-02", "y");
		addMemory(db, "curiosity:done:2026-01-03", "z");
		addMemory(db, "_summary:curiosity:done", "existing summary", { tier: "summary" });
		const out = buildConsolidationContext(db);
		expect(out).toContain(
			"### curiosity:done (3 entries) (existing summary: _summary:curiosity:done — update & link new children)",
		);
	});

	it("does not hint an existing summary that lives in an aux namespace", () => {
		for (const d of ["2026-01-01", "2026-01-02", "2026-01-03"]) {
			addMemory(db, `curiosity:aux-sum:${d}`, d);
		}
		addMemory(db, "_summary:curiosity:aux-sum", "aux summary", {
			tier: "summary",
			agentId: "aux-1",
		});
		const out = buildConsolidationContext(db);
		expect(out).toContain("### curiosity:aux-sum (3 entries)\n");
		expect(out).not.toContain("existing summary:");
	});

	it("excludes children already covered by a summarizes edge", () => {
		addMemory(db, "curiosity:covered:2026-01-01", "a");
		addMemory(db, "curiosity:covered:2026-01-02", "b");
		addMemory(db, "curiosity:covered:2026-01-03", "c");
		addMemory(db, "_summary:curiosity:covered", "s", { tier: "summary" });
		addEdge(db, "_summary:curiosity:covered", "curiosity:covered:2026-01-01");
		const out = buildConsolidationContext(db);
		expect(out).not.toContain("### curiosity:covered");
		expect(out).not.toContain("curiosity:covered:2026-01-01:");
	});

	it("excludes aux-namespace entries from candidates and main tier counts", () => {
		for (const d of ["2026-01-01", "2026-01-02", "2026-01-03"]) {
			addMemory(db, `curiosity:aux-topic:${d}`, d, { agentId: "aux-1" });
		}
		addMemory(db, "curiosity:main:2026-01-01", "m");
		const out = buildConsolidationContext(db);
		expect(out).not.toContain("curiosity:aux-topic");
		const stats = section(out, "Memory Stats");
		expect(stats).toContain("1 total (pinned=0, summary=0, default=1, detail=0)");
		expect(stats).toContain("Aux-agent namespaces: 3 entries");
	});

	it("separates auto-extracted thread facts from clusters and counts them", () => {
		const tid = randomUUID();
		for (let i = 0; i < 4; i++) addMemory(db, `thread_${tid}_fact_${i}`, `fact ${i}`);
		const out = buildConsolidationContext(db);
		expect(out).not.toContain(`### thread_${tid}`);
		expect(out).not.toContain(`thread_${tid}_fact_0:`);
		expect(section(out, "Uncovered Default-Tier Clusters")).toContain(
			"4 auto-extracted thread facts",
		);
		expect(section(out, "Memory Stats")).toContain("Unlinked thread facts: 4");
	});

	it("bounds the prompt to 10 clusters and 10 entries per cluster", () => {
		for (let i = 0; i < 14; i++) addMemory(db, `big:topic:${2027 + i}-01-01`, `b${i}`);
		for (let c = 0; c < 12; c++) {
			for (let i = 0; i < 3; i++) addMemory(db, `ns${String(c).padStart(2, "0")}:t:202${i}`, "x");
		}
		const out = buildConsolidationContext(db);
		const clusters = section(out, "Uncovered Default-Tier Clusters");
		expect(clusters).toContain("### big:topic (14 entries)");
		expect(clusters).toContain("- ... and 4 more");
		expect(clusters.match(/^### /gm)).toHaveLength(10);
		// Largest first, then lexicographic: ns00..ns08 shown, ns09..ns11 hidden.
		expect(clusters).toContain("### ns08:t (3 entries)");
		expect(clusters).not.toContain("### ns09:t");
		expect(clusters).toContain("... and 3 more clusters (9 entries) for later passes.");
	});

	it("reports stale summaries whose children were modified after the summary", () => {
		const old = "2026-01-01T00:00:00.000Z";
		const newer = "2026-06-01T00:00:00.000Z";
		addMemory(db, "_summary:topic", "summary body", { tier: "summary", modifiedAt: old });
		addMemory(db, "curiosity:topic:child", "child body", { modifiedAt: newer });
		addEdge(db, "_summary:topic", "curiosity:topic:child");
		const out = buildConsolidationContext(db);
		expect(out).toContain("_summary:topic: 1 children modified since last summary");
	});

	it("does not report summaries whose children predate them", () => {
		const newer = "2026-06-01T00:00:00.000Z";
		const old = "2026-01-01T00:00:00.000Z";
		addMemory(db, "_summary:fresh", "summary body", { tier: "summary", modifiedAt: newer });
		addMemory(db, "curiosity:fresh:child", "child body", { modifiedAt: old });
		addEdge(db, "_summary:fresh", "curiosity:fresh:child");
		const out = buildConsolidationContext(db);
		expect(out).toContain("No stale summaries found.");
	});

	it("ignores stale aux-namespace summaries", () => {
		const old = "2026-01-01T00:00:00.000Z";
		const newer = "2026-06-01T00:00:00.000Z";
		addMemory(db, "_summary:aux", "s", { tier: "summary", modifiedAt: old, agentId: "aux-1" });
		addMemory(db, "aux:child", "c", { modifiedAt: newer, agentId: "aux-1" });
		addEdge(db, "_summary:aux", "aux:child", "aux-1");
		const out = buildConsolidationContext(db);
		expect(out).toContain("No stale summaries found.");
	});

	it("caps the stale-summary list at 20 with an overflow note", () => {
		const old = "2026-01-01T00:00:00.000Z";
		const newer = "2026-06-01T00:00:00.000Z";
		for (let i = 0; i < 23; i++) {
			addMemory(db, `_summary:s${i}`, "s", { tier: "summary", modifiedAt: old });
			addMemory(db, `child:${i}`, "c", { tier: "detail", modifiedAt: newer });
			addEdge(db, `_summary:s${i}`, `child:${i}`);
		}
		const stale = section(buildConsolidationContext(db), "Stale Summaries");
		expect(stale.match(/children modified since last summary/g)).toHaveLength(20);
		expect(stale).toContain("- ... and 3 more stale summaries");
	});

	it("reports the summary tier within cap", () => {
		for (let i = 0; i < 5; i++) addMemory(db, `_summary:t${i}`, "s", { tier: "summary" });
		const overflow = section(buildConsolidationContext(db), "Summary-Tier Overflow");
		expect(overflow.trim()).toBe(`Within cap (5/${WORKING_KNOWLEDGE_SUMMARY_CAP}).`);
	});

	it("reports summary-tier overflow with a prefix breakdown and oldest candidates", () => {
		const cap = WORKING_KNOWLEDGE_SUMMARY_CAP;
		const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();
		// 40 _outcome:* (oldest), 15 _summary:*, 5 bound:* → 60 total, 10 over cap.
		for (let i = 0; i < 40; i++) {
			addMemory(db, `_outcome:heartbeat:${i}`, `outcome ${i}`, {
				tier: "summary",
				modifiedAt: day(i),
			});
		}
		for (let i = 0; i < 15; i++) {
			addMemory(db, `_summary:topic${i}`, "s", { tier: "summary", modifiedAt: day(i) });
		}
		for (let i = 0; i < 5; i++) {
			addMemory(db, `bound:burndown:${i}`, "b", { tier: "summary", modifiedAt: day(100 + i) });
		}
		// Aux summaries never count toward the main cap.
		for (let i = 0; i < 20; i++) {
			addMemory(db, `_summary:aux${i}`, "a", { tier: "summary", agentId: "aux-1" });
		}
		const overflow = section(buildConsolidationContext(db), "Summary-Tier Overflow");
		expect(overflow).toContain(
			`Over cap (60/${cap} — 10 entries overflowing into <older-summaries>).`,
		);
		expect(overflow).toContain("- _outcome: 40 (oldest 2026-01-01, newest 2026-02-09)");
		expect(overflow).toContain("- _summary: 15 (oldest 2026-01-01, newest 2026-01-15)");
		expect(overflow).toContain("- bound: 5 (oldest 2026-04-11, newest 2026-04-15)");
		const candidates = overflow.slice(overflow.indexOf("Oldest demotion"));
		expect(candidates.match(/^- /gm)).toHaveLength(15);
		expect(candidates).toContain("- _outcome:heartbeat:0 (2026-01-01): outcome 0");
		expect(candidates).not.toContain("_summary:");
	});

	it("limits the overflow prefix breakdown to 8 prefixes", () => {
		for (let p = 0; p < 10; p++) {
			for (let i = 0; i < 6; i++) addMemory(db, `p${p}:e${i}`, "x", { tier: "summary" });
		}
		const overflow = section(buildConsolidationContext(db), "Summary-Tier Overflow");
		const byPrefix = overflow.slice(overflow.indexOf("By prefix:"), overflow.indexOf("Oldest"));
		expect(byPrefix.match(/^- /gm)).toHaveLength(8);
	});

	it("renders the memory-stats block with per-tier counts and total", () => {
		addMemory(db, "curiosity:p:2026-01-01", "a", { tier: "default" });
		addMemory(db, "_summary:p", "s", { tier: "summary" });
		addMemory(db, "_pinned:p", "pin", { tier: "pinned" });
		const stats = section(buildConsolidationContext(db), "Memory Stats");
		expect(stats).toContain("3 total (pinned=1, summary=1, default=1, detail=0)");
		expect(stats).not.toContain("Aux-agent namespaces");
		expect(stats).not.toContain("Unlinked thread facts");
	});
});
