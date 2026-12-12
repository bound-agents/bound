import type { Database } from "bun:sqlite";
import {
	parseWebSearchProviderSetting,
	WEB_SEARCH_PROVIDER_KEY,
	type WebSearchProviderSetting,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { getOne, queryBuilder } from "../query-builder";

/**
 * Web search provider selection (#169): one `cluster_config` row keyed
 * `websearch.provider`. Writes go through the outbox (invariant #1); a re-set
 * after a clear un-tombstones the existing row rather than colliding on the PK.
 */

export type WebSearchProviderState =
	| { status: "unset" }
	| { status: "ok"; setting: WebSearchProviderSetting; modified_at: string }
	| { status: "invalid"; modified_at: string };

/** The live web search provider selection: unset, parsed, or present but malformed. */
export function getWebSearchProviderSetting(db: Database): WebSearchProviderState {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["value", "modified_at"])
			.where("key", "=", WEB_SEARCH_PROVIDER_KEY)
			.where("deleted", "=", 0),
	);
	if (!row) return { status: "unset" };
	const setting = parseWebSearchProviderSetting(row.value);
	return setting === "invalid"
		? { status: "invalid", modified_at: row.modified_at }
		: { status: "ok", setting, modified_at: row.modified_at };
}

/** Create or replace the web search provider selection. */
export function setWebSearchProviderSetting(
	db: Database,
	setting: WebSearchProviderSetting,
	siteId: string,
): void {
	const value = JSON.stringify(setting);
	const existing = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", WEB_SEARCH_PROVIDER_KEY),
	);
	if (existing) {
		updateRow(db, "cluster_config", WEB_SEARCH_PROVIDER_KEY, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{
				key: WEB_SEARCH_PROVIDER_KEY,
				value,
				modified_at: new Date().toISOString(),
				deleted: 0,
			},
			siteId,
		);
	}
}

/** Soft-delete the selection (back to the `"random"` default). False when none existed. */
export function clearWebSearchProviderSetting(db: Database, siteId: string): boolean {
	const live = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", WEB_SEARCH_PROVIDER_KEY)
			.where("deleted", "=", 0),
	);
	if (!live) return false;
	softDelete(db, "cluster_config", WEB_SEARCH_PROVIDER_KEY, siteId);
	return true;
}
