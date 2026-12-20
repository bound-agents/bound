import { isAbsolute, resolve } from "node:path";
import type { ContentBlock } from "@bound/llm";
/** Leading marker of every boundless tool-result provenance block. */
export const BOUNDLESS_PROVENANCE_PREFIX = "[boundless]";

export function formatProvenance(hostname: string, cwd: string, toolName: string): ContentBlock {
	return {
		type: "text",
		text: `${BOUNDLESS_PROVENANCE_PREFIX} host=${hostname} cwd=${cwd} tool=${toolName}`,
	};
}

export function formatMcpProvenance(
	hostname: string,
	serverName: string,
	toolName: string,
): ContentBlock {
	return {
		type: "text",
		text: `[boundless:mcp] host=${hostname} server=${serverName} tool=${toolName}`,
	};
}

/**
 * Resolve a tool call's optional `cwd` argument against the session working
 * directory. Mirrors `boundless_shell`'s `spawnCwd`: an absolute arg wins, a
 * relative arg resolves against the session cwd, anything else falls back to
 * the session cwd. This only moves where relative paths resolve — it never
 * moves write confinement, which stays anchored to the session cwd.
 */
export function resolveEffectiveCwd(sessionCwd: string, cwdArg: unknown): string {
	if (typeof cwdArg === "string" && cwdArg.length > 0) {
		return isAbsolute(cwdArg) ? cwdArg : resolve(sessionCwd, cwdArg);
	}
	return sessionCwd;
}
