import type { Database } from "bun:sqlite";
import {
	clearWebSearchProviderSetting,
	getClusterNetworkPolicy,
	getHostMetaSiteId,
	getWebSearchProviderSetting,
	setWebSearchProviderSetting,
} from "@bound/core";
import {
	DEFAULT_WEB_SEARCH_PROVIDER_SETTING,
	KEYLESS_WEB_SEARCH_PROVIDERS,
	mergeNetworkPolicies,
	type NetworkPolicyLayer,
	WEB_SEARCH_PROVIDER_ENV,
	WEB_SEARCH_PROVIDER_IDS,
	WEB_SEARCH_PROVIDER_NAMES,
	type WebSearchProviderId,
	webSearchCredentialId,
	webSearchProviderSettingSchema,
} from "@bound/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { HostNetworkConfigGetter } from "./network-policy";

/** One provider row as the live service reports it. */
export interface WebSearchProviderStatusRow {
	id: WebSearchProviderId;
	keyless: boolean;
	key: "credential" | "env" | "none";
	eligible: boolean;
	cooldown_until: string | null;
}

/** The process-wide web search service's status surface. */
export interface WebSearchStatusSource {
	status(): WebSearchProviderStatusRow[];
}

const putBodySchema = z.strictObject({ provider: webSearchProviderSettingSchema });

/**
 * Web search provider selection (#169) at `/api/web-search`.
 *
 * `GET /` returns the replicated `websearch.provider` selection (the value in
 * effect is `"random"` when unset), whether this host's effective network
 * policy blocks the web tools, and per-provider key source, eligibility, and
 * cooldown. `PUT /` replaces the selection (replicates to every host);
 * `DELETE /` clears it back to `"random"`.
 */
export function createWebSearchRoutes(
	db: Database,
	options: { hostNetwork?: HostNetworkConfigGetter; service?: WebSearchStatusSource | null } = {},
) {
	function providers(): WebSearchProviderStatusRow[] {
		if (options.service) return options.service.status();
		// No live service on this process: report static capability only.
		return WEB_SEARCH_PROVIDER_IDS.map((id) => {
			const keyless = KEYLESS_WEB_SEARCH_PROVIDERS.includes(id);
			return { id, keyless, key: "none" as const, eligible: keyless, cooldown_until: null };
		});
	}

	function snapshot() {
		const state = getWebSearchProviderSetting(db);
		const cluster = getClusterNetworkPolicy(db);
		const clusterLayer: NetworkPolicyLayer =
			cluster.status === "unset" ? null : cluster.status === "ok" ? cluster.policy : "invalid";
		const host = options.hostNetwork ? options.hostNetwork() : null;
		const network = mergeNetworkPolicies(clusterLayer, host);
		return {
			setting: {
				status: state.status,
				value: state.status === "ok" ? state.setting : null,
				modified_at: state.status === "unset" ? null : state.modified_at,
			},
			effective:
				state.status === "ok"
					? state.setting
					: state.status === "unset"
						? DEFAULT_WEB_SEARCH_PROVIDER_SETTING
						: false,
			network_blocked: network === "deny",
			providers: providers().map((row) => ({
				...row,
				name: WEB_SEARCH_PROVIDER_NAMES[row.id],
				env: WEB_SEARCH_PROVIDER_ENV[row.id],
				credential_id: webSearchCredentialId(row.id),
			})),
		};
	}

	return new Hono()
		.get("/", (c) => {
			try {
				return c.json(snapshot());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to read web search settings", details: message }, 500);
			}
		})
		.put("/", async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Body must be JSON" }, 400);
			}
			const parsed = putBodySchema.safeParse(body);
			if (!parsed.success) {
				return c.json(
					{
						error: "Invalid web search provider",
						details: `provider must be "random", false, or one of ${WEB_SEARCH_PROVIDER_IDS.join(", ")}`,
					},
					400,
				);
			}
			try {
				setWebSearchProviderSetting(db, parsed.data.provider, getHostMetaSiteId(db));
				return c.json(snapshot());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to save web search provider", details: message }, 500);
			}
		})
		.delete("/", (c) => {
			try {
				clearWebSearchProviderSetting(db, getHostMetaSiteId(db));
				return c.json(snapshot());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to clear web search provider", details: message }, 500);
			}
		});
}
