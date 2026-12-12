/**
 * `web_search` (#169b): search the web through the cluster's configured
 * provider (`cluster_config['websearch.provider']`) and return Markdown
 * sections inside an untrusted-content envelope.
 */
import { formatError } from "@bound/shared";
import { z } from "zod";
import type { RegisteredTool, ToolContext } from "../types.js";
import { resolveWebNetworkPolicy, webPolicyBlockReason } from "../web/network-access.js";
import { formatWebSearchResults, WebSearchService } from "../web-search/service.js";
import { defineToolSchema } from "./tool-schema.js";
import { wrapUntrustedWebContent } from "./web-fetch.js";

/** Whole-search deadline, failover attempts included. */
const WEB_SEARCH_TIMEOUT_MS = 60_000;
const MAX_QUERY_CHARS = 2000;

const webSearchSchema = z.object({
	query: z.string().min(1).max(MAX_QUERY_CHARS).describe("What to search the web for."),
});

export function createWebSearchTool(ctx: ToolContext): RegisteredTool {
	const service =
		ctx.webSearch ??
		new WebSearchService({ db: ctx.db, resolveVaultKey: ctx.resolveVaultKey ?? null });
	const toolSchema = defineToolSchema(
		"web_search",
		"Search the web and return the top results as Markdown sections (title, URL, publish date when known, and an excerpt). Use web_fetch to read a result in full.",
		webSearchSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Read-only: a provider query with no local state beyond provider affinity.
		idempotent: true,
		readOnly: true,
		execute: async (raw: Record<string, unknown>): Promise<string> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const query = parsed.value.query.trim();
			if (query === "") return "Error: query must not be blank";

			const policy = resolveWebNetworkPolicy(ctx.db, ctx.hostNetworkPolicy);
			const blocked = webPolicyBlockReason(policy);
			if (blocked) return `Error: web_search is unavailable: ${blocked}.`;

			const deadline = AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS);
			const signal = ctx.abortSignal ? AbortSignal.any([deadline, ctx.abortSignal]) : deadline;
			try {
				const outcome = await service.search({
					query,
					threadId: ctx.threadId,
					policy,
					signal,
					...(ctx.webTransport && { transport: ctx.webTransport }),
				});
				if (!outcome.ok) return `Error: web_search failed: ${outcome.error}`;
				return wrapUntrustedWebContent(formatWebSearchResults(query, outcome.results), {
					source: "web_search",
					provider: outcome.provider,
					query,
					results: outcome.results.length,
				});
			} catch (error) {
				if (deadline.aborted)
					return `Error: web_search timed out after ${WEB_SEARCH_TIMEOUT_MS / 1000}s`;
				if (ctx.abortSignal?.aborted) return "Error: web_search was cancelled";
				return `Error: web_search failed: ${formatError(error)}`;
			}
		},
	};
}
