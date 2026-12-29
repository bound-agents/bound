import type { Database } from "bun:sqlite";
import { findOwnAdvisoryByTitlePrefix, updateRow } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { applyAdvisory, createAdvisory, softDeleteAdvisory } from "./advisories";

/** An index the running daemon left for the offline command, and why. */
export interface MissingDeferredIndex {
	name: string;
	reason: string;
}

/**
 * What a host loses while each deferred index is missing (#991). `degraded`
 * marks a feature that does not run or misses results, not one that is only
 * slower. Keep in step with the table in `docs/design/core-infrastructure.md`.
 */
export const DEFERRED_INDEX_EFFECTS: Readonly<
	Record<string, { effect: string; degraded: boolean }>
> = {
	idx_messages_created_host: {
		effect:
			"the outbox audit skips its recent-rows pass for messages, and clusterinfo scans every message",
		degraded: true,
	},
	idx_messages_live_user_thread: {
		effect: "the threads list walks each thread's messages",
		degraded: false,
	},
	idx_messages_mcp_tool_calls: { effect: "MCP call counts scan every message", degraded: false },
	idx_messages_mcp_shell_calls: { effect: "MCP call counts scan every message", degraded: false },
	idx_messages_redacted: {
		effect: "the heartbeat pass that clears summaries covering a later redaction does not run",
		degraded: true,
	},
	idx_messages_parks: {
		effect:
			"a usage-limit resume whose task row has not synced yet is found only from the thread's newest 500 messages, and can run twice when its park is older",
		degraded: true,
	},
	idx_change_log_entity_hlc: {
		effect:
			"erased-memory checks assume every memory was erased, so the prompt cache is rebuilt more often, and the heartbeat change_log validations do not run",
		degraded: true,
	},
	idx_change_log_timestamp: {
		effect: "the heartbeat change_log validations do not run",
		degraded: true,
	},
	idx_change_log_table_timestamp: {
		effect: "the heartbeat change_log validations do not run",
		degraded: true,
	},
};

const UNKNOWN_EFFECT = { effect: "the features that use it read without it", degraded: false };

/**
 * Fixed start of the title. With the raising site's ID it identifies the advisory;
 * the host name after it is display only, since a container's changes on every
 * upgrade and two hosts can share one.
 */
const TITLE_PREFIX = "Indexes not built while running: run boundctl db build-indexes";

function title(hostName: string): string {
	return `${TITLE_PREFIX} (${hostName})`;
}

function effectOf(name: string) {
	return DEFERRED_INDEX_EFFECTS[name] ?? UNKNOWN_EFFECT;
}

function detail(hostName: string, missing: ReadonlyArray<MissingDeferredIndex>): string {
	const lines = missing.map(
		({ name, reason }) => `- ${name}: ${reason}. Until it is built, ${effectOf(name).effect}.`,
	);
	return [
		`Bound on ${hostName} left these indexes for \`boundctl db build-indexes\` instead of building them while running, for the reason given with each:`,
		...lines,
		"",
		"Stop Bound, run `boundctl db build-indexes`, then start Bound again. This advisory is resolved once Bound finds the indexes built.",
	].join("\n");
}

function impact(missing: ReadonlyArray<MissingDeferredIndex>): string {
	const effects = missing.map(({ name }) => effectOf(name));
	const degraded = [...new Set(effects.filter((e) => e.degraded).map((e) => e.effect))];
	if (degraded.length === 0)
		return "Features that use these indexes are slower until they are built.";
	const slower = effects.some((e) => !e.degraded)
		? " Other features that use them are slower."
		: "";
	return `Until these indexes are built: ${degraded.join("; ")}.${slower}`;
}

/**
 * Keep one advisory per site for deferred indexes the daemon skipped (#991),
 * found by `created_by` and a fixed title prefix.
 *
 * - Indexes missing, none found or the found one applied: raise a new one.
 * - Indexes missing, one open: refresh it when the host name or the set of
 *   missing indexes changed. The skip reasons carry times and sizes measured
 *   on each boot, so they alone do not cause a synced rewrite.
 * - Indexes missing, one dismissed: leave it, even after the heartbeat prune
 *   soft-deleted it.
 * - Nothing missing: mark an open or dismissed one applied, so that a later
 *   loss of the indexes is reported again.
 */
export function reconcileDeferredIndexAdvisory(
	db: Database,
	options: {
		siteId: string;
		hostName: string;
		missing: ReadonlyArray<MissingDeferredIndex>;
		eventBus?: TypedEventEmitter;
	},
): "raised" | "resolved" | "retired" | "unchanged" {
	const { siteId, hostName, missing, eventBus } = options;
	const existing = findOwnAdvisoryByTitlePrefix(db, siteId, TITLE_PREFIX);
	if (missing.length > 0) {
		if (existing?.status === "dismissed") return "unchanged";
		const evidence = missing.map(({ name }) => name).join(", ");
		if (existing && existing.status !== "applied") {
			if (existing.title !== title(hostName) || existing.evidence !== evidence) {
				updateRow(
					db,
					"advisories",
					existing.id,
					{
						title: title(hostName),
						detail: detail(hostName, missing),
						impact: impact(missing),
						evidence,
					},
					siteId,
				);
			}
			return "unchanged";
		}
		// A resolved one from an earlier skip: replace it, so one row stays live.
		if (existing) softDeleteAdvisory(db, existing.id, siteId, eventBus);
		createAdvisory(
			db,
			{
				type: "general",
				status: "proposed",
				title: title(hostName),
				detail: detail(hostName, missing),
				action: "Stop Bound, run `boundctl db build-indexes`, then start Bound again.",
				impact: impact(missing),
				evidence,
			},
			siteId,
			null,
			eventBus,
		);
		return "raised";
	}
	if (!existing || existing.status === "applied") return "unchanged";
	const resolution = { note: "The indexes were built.", by: "agent" };
	if (existing.status === "dismissed") {
		// Applied, not deleted: a pruned (deleted) dismissal would otherwise keep
		// matching the lookup and hide the next loss.
		updateRow(
			db,
			"advisories",
			existing.id,
			{
				status: "applied",
				resolved_at: new Date().toISOString(),
				resolved_by: resolution.by,
				resolution_note: resolution.note,
			},
			siteId,
		);
		return "retired";
	}
	const applied = applyAdvisory(db, existing.id, resolution, siteId, eventBus);
	return applied.ok ? "resolved" : "unchanged";
}
