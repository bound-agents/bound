import {
	findHostNameAndVersionById,
	findHostSiteIdAndNameById,
	findHostSiteIdByName,
	listHostSiteIdAndName,
} from "@bound/core";
import {
	compareSemver,
	formatError,
	LOG_SEARCH_DEFAULT_MAX_LINES,
	LOG_SEARCH_MAX_LINES,
	LOG_SEARCH_MIN_VERSION,
	type LogSearchRequest,
	type LogSearchResult,
	logSearchRequestPayloadSchema,
	logSearchResultSchema,
	resolveLogDir,
	resolveServiceLogDir,
	searchLogDir,
} from "@bound/shared";
import { z } from "zod";
import { awaitPlatformRequestResponse } from "../relay-await-helpers.js";
import { routeRelayRequest } from "../relay-router.js";
import type { RegisteredTool, ToolContext } from "../types.js";
import { defineToolSchema } from "./tool-schema.js";

/** Foreground wait for a peer's `log_search` answer. */
const LOG_SEARCH_RELAY_TIMEOUT_MS = 30_000;

const logsSchema = z.object({
	pattern: z
		.string()
		.describe("Text to find in each log line (a JavaScript regular expression when regex is true)"),
	host: z
		.string()
		.optional()
		.describe("Host name or site_id whose logs to search (default: this host)"),
	source: z
		.enum(["daemon", "supervisor"])
		.optional()
		.describe(
			"Search the daemon log and its rotations (default), or allowlisted supervisor events",
		),
	regex: z.boolean().optional().describe("Treat pattern as a regular expression"),
	ignore_case: z.boolean().optional().describe("Case-insensitive match"),
	since: z
		.string()
		.optional()
		.describe("ISO 8601 lower bound on the record time; lines without a time are skipped"),
	until: z
		.string()
		.optional()
		.describe("ISO 8601 upper bound on the record time; lines without a time are skipped"),
	max_lines: z
		.number()
		.int()
		.optional()
		.describe(
			`Most recent matches to return (default ${LOG_SEARCH_DEFAULT_MAX_LINES}, max ${LOG_SEARCH_MAX_LINES})`,
		),
});

const DESCRIPTION =
	"Search a host's own Bound logs for a pattern. The default daemon source searches bound.log and its rotations; the supervisor source searches only allowlisted service events, not raw process output. Time bounds skip untimed events. The target daemon runs the read-only search itself (locally or over the relay); output is capped and omitted matches are counted.";

type HostRef = { site_id: string; host_name: string };

function resolveHost(ctx: ToolContext, host: string | undefined): HostRef | string {
	if (!host) {
		return (
			findHostSiteIdAndNameById(ctx.db, ctx.siteId) ?? {
				site_id: ctx.siteId,
				host_name: ctx.siteId,
			}
		);
	}
	const byId = findHostSiteIdAndNameById(ctx.db, host);
	if (byId) return byId;
	const byName = findHostSiteIdByName(ctx.db, host);
	if (byName) return { site_id: byName.site_id, host_name: host };
	const known = listHostSiteIdAndName(ctx.db)
		.map((h) => h.host_name)
		.sort();
	return `Error: unknown host "${host}"${known.length ? `; known hosts: ${known.join(", ")}` : ""}`;
}

/**
 * Capability gate (#745): a peer whose advertised release predates
 * {@link LOG_SEARCH_MIN_VERSION} has no `log_search` handler, so relaying would
 * only wait out the deadline. Dev and unparseable versions pass through; such a
 * peer answers an unknown kind with an explicit unsupported-kind error.
 */
function unsupportedPeerError(ctx: ToolContext, host: HostRef): string | null {
	const version = findHostNameAndVersionById(ctx.db, host.site_id)?.version;
	if (!version || compareSemver(version, LOG_SEARCH_MIN_VERSION) !== -1) return null;
	return `Error: host ${host.host_name} does not support log search (version ${version}; needs ${LOG_SEARCH_MIN_VERSION} or later); upgrade it`;
}

async function relaySearch(
	ctx: ToolContext,
	targetSiteId: string,
	req: LogSearchRequest,
): Promise<LogSearchResult> {
	const routed = routeRelayRequest(ctx.db, {
		targetSiteId,
		sourceSiteId: ctx.siteId,
		kind: "log_search",
		payload: JSON.stringify(req),
		timeoutMs: LOG_SEARCH_RELAY_TIMEOUT_MS,
		topologyRole: ctx.topologyRole,
	});
	if (routed.path === "error") throw new Error(routed.reason);
	const raw = await awaitPlatformRequestResponse({ db: ctx.db, siteId: ctx.siteId }, routed.id, {
		deadline: Date.now() + (ctx.logSearchTimeoutMs ?? LOG_SEARCH_RELAY_TIMEOUT_MS),
		targetSiteId,
		pollIntervalMs: 100,
	});
	const parsed = logSearchResultSchema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(`Invalid log_search answer from ${targetSiteId}: ${parsed.error.message}`);
	}
	return parsed.data;
}

function formatLogSearchResult(host: HostRef, result: LogSearchResult): string {
	const lines: string[] = [];
	lines.push(`host: ${host.host_name} (${host.site_id})`);
	lines.push(`log dir: ${result.log_dir}`);
	if (result.files.length > 0) {
		lines.push(
			`files: ${result.files
				.map((f) => `${f.name} (${f.bytes} bytes${f.error ? `, ${f.error}` : ""})`)
				.join(", ")}`,
		);
	}
	if (result.error) lines.push(`error: ${result.error}`);
	lines.push(
		`matches: ${result.total_matches} total, ${result.matches.length} shown${
			result.truncated
				? `, ${result.omitted_matches} older omitted (truncated: ${result.truncated_reason})`
				: ""
		}`,
	);
	lines.push("");
	for (const m of result.matches) {
		const cut = m.line_chars ? ` [line cut from ${m.line_chars} chars]` : "";
		lines.push(`${m.time ?? "-"} ${m.file}:${m.line} ${m.text}${cut}`);
	}
	if (result.truncated) {
		lines.push("");
		lines.push(
			`[truncated: ${result.omitted_matches} older matches omitted; narrow the pattern or time window, or raise max_lines]`,
		);
	}
	return lines.join("\n");
}

export function createLogsTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema("logs", DESCRIPTION, logsSchema);
	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		readOnly: true,
		idempotent: true,
		execute: async (raw: Record<string, unknown>): Promise<string> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const { host, source, ...rest } = parsed.value;
			const request = logSearchRequestPayloadSchema.safeParse({
				...rest,
				// Omit the default source on the wire for older peers with a strict schema.
				...(source === "supervisor" ? { source: "supervisor_events" } : {}),
			});
			if (!request.success) {
				const issues = request.error.issues
					.map((i) => `${i.path.join(".")}: ${i.message}`)
					.join("; ");
				return `Error: invalid parameters for "logs": ${issues}`;
			}
			const target = resolveHost(ctx, host);
			if (typeof target === "string") return target;
			if (target.site_id !== ctx.siteId) {
				const unsupported = unsupportedPeerError(ctx, target);
				if (unsupported) return unsupported;
			}
			try {
				const req = request.data;
				const result =
					target.site_id === ctx.siteId
						? await searchLogDir(
								req.source === "supervisor_events"
									? (ctx.serviceLogDir ?? resolveServiceLogDir(ctx.db.filename))
									: (ctx.logDir ?? resolveLogDir()),
								req,
							)
						: await relaySearch(ctx, target.site_id, req);
				return formatLogSearchResult(target, result);
			} catch (error) {
				return `Error: log search on ${target.host_name} failed: ${formatError(error)}`;
			}
		},
	};
}
