import { isAbsolute, resolve } from "node:path";
import {
	type CodeIntelResult,
	findSymbols,
	formatCodeIntelResults,
	queryStructure,
	type SymbolKindFilter,
} from "@bound/shared";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import type { ResolvedSandboxConfig } from "./sandbox-policy";
import { collectPaths, readLazily } from "./search";
import { TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

type ScopedArgs = { path?: unknown; paths?: unknown; max_results?: unknown };

function errorResult(provenance: ToolResult["content"][number], message: string): ToolResult {
	return { content: [provenance, { type: "text", text: `Error: ${message}` }], isError: true };
}

/** Resolve path/paths scopes to relative candidate files, or an error message. */
function collectScopedFiles(
	args: ScopedArgs,
	effectiveCwd: string,
	sandbox?: ResolvedSandboxConfig,
): string[] | string {
	if (
		args.paths !== undefined &&
		(!Array.isArray(args.paths) || !args.paths.every((p) => typeof p === "string" && p.length > 0))
	) {
		return "paths must be an array of path strings";
	}
	if (args.path !== undefined && typeof args.path !== "string") return "path must be a string";
	if (
		args.max_results !== undefined &&
		(typeof args.max_results !== "number" ||
			!Number.isFinite(args.max_results) ||
			args.max_results < 1)
	) {
		return "max_results must be a number >= 1";
	}
	const rootArgs: string[] = [];
	if (typeof args.path === "string" && args.path.length > 0) rootArgs.push(args.path);
	if (Array.isArray(args.paths)) rootArgs.push(...(args.paths as string[]));
	const roots =
		rootArgs.length > 0
			? rootArgs.map((p) => (isAbsolute(p) ? p : resolve(effectiveCwd, p)))
			: [effectiveCwd];
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const root of roots) {
		// Sorted so hits come back in a stable order across platforms and runs.
		for (const rel of collectPaths(root, effectiveCwd, sandbox).sort()) {
			if (seen.has(rel)) continue;
			seen.add(rel);
			paths.push(rel);
		}
	}
	return paths;
}

function createCodeIntelTool(
	hostname: string,
	toolName: string,
	run: (
		args: Record<string, unknown>,
		files: ReturnType<typeof readLazily>,
	) => CodeIntelResult | string,
): ToolHandler {
	return async (args, _signal, cwd, context) => {
		const effectiveCwd = resolveEffectiveCwd(cwd, args.cwd);
		const provenance = formatProvenance(hostname, effectiveCwd, toolName);
		const paths = collectScopedFiles(args, effectiveCwd, context?.sandbox);
		if (typeof paths === "string") return errorResult(provenance, paths);
		try {
			const result = run(args, readLazily(paths, effectiveCwd));
			if (typeof result === "string") return errorResult(provenance, result);
			return { content: [provenance, { type: "text", text: formatCodeIntelResults(result) }] };
		} catch (err) {
			return errorResult(provenance, err instanceof Error ? err.message : String(err));
		}
	};
}

const SYMBOL_KINDS: ReadonlySet<string> = new Set(["all", "definition", "reference"]);

export function createFindSymbolTool(hostname: string): ToolHandler {
	return createCodeIntelTool(hostname, TOOL_NAMES.findSymbol, (args, files) => {
		if (typeof args.symbol !== "string" || args.symbol.length === 0) {
			return "symbol is required and must be a non-empty string";
		}
		if (
			args.kind !== undefined &&
			(typeof args.kind !== "string" || !SYMBOL_KINDS.has(args.kind))
		) {
			return 'kind must be one of "all", "definition", "reference"';
		}
		return findSymbols(files, {
			symbol: args.symbol,
			kind: args.kind as SymbolKindFilter | undefined,
			caseInsensitive: args.case_insensitive === true,
			prefix: args.prefix === true,
			maxResults: args.max_results as number | undefined,
		});
	});
}

export function createAstQueryTool(hostname: string): ToolHandler {
	return createCodeIntelTool(hostname, TOOL_NAMES.astQuery, (args, files) => {
		if (typeof args.query !== "string" || args.query.trim().length === 0) {
			return "query is required and must be a non-empty string";
		}
		if (args.language !== undefined && typeof args.language !== "string") {
			return "language must be a string";
		}
		return queryStructure(files, {
			query: args.query,
			language: args.language as string | undefined,
			maxResults: args.max_results as number | undefined,
		});
	});
}
