import { isAbsolute, resolve } from "node:path";
import {
	type CodeIntelResult,
	findSymbols,
	formatCodeIntelResults,
	queryStructure,
	type SymbolKindFilter,
} from "@bound/shared";
import { fsErrorLabel } from "./fs-errors";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import type { ResolvedSandboxConfig } from "./sandbox-policy";
import { collectPaths, readLazily, type SearchDiagnostics } from "./search";
import { TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

type ScopedArgs = { path?: unknown; paths?: unknown; max_results?: unknown };

/** Denied entries named individually in the footer before collapsing to a count. */
const DENIED_LIST_CAP = 10;

function errorResult(provenance: ToolResult["content"][number], message: string): ToolResult {
	return { content: [provenance, { type: "text", text: `Error: ${message}` }], isError: true };
}

interface ScopedFiles {
	paths: string[];
	diag: SearchDiagnostics;
	/** `access denied: <arg>` / `path not found: <arg>` per failed root. */
	failedRoots: string[];
	rootCount: number;
}

/**
 * Resolve path/paths scopes to relative candidate files, or an error message.
 * Missing and denied roots, and entries the OS refused during the walk, are
 * recorded so the result never reads as "no matches" over a tree the tool
 * never saw (#742).
 */
function collectScopedFiles(
	args: ScopedArgs,
	effectiveCwd: string,
	sandbox?: ResolvedSandboxConfig,
): ScopedFiles | string {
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
	const diag: SearchDiagnostics = { rootFailures: [], deniedEntries: [] };
	const failedRoots: string[] = [];
	roots.forEach((root, index) => {
		const before = diag.rootFailures.length;
		// Sorted so hits come back in a stable order across platforms and runs.
		for (const rel of collectPaths(root, effectiveCwd, sandbox, diag).sort()) {
			if (seen.has(rel)) continue;
			seen.add(rel);
			paths.push(rel);
		}
		const failure = diag.rootFailures[before];
		if (failure) {
			failedRoots.push(
				`${failure.kind === "other" ? "unreadable" : fsErrorLabel(failure.kind)}: ${rootArgs[index] ?? "."}`,
			);
		}
	});
	return { paths, diag, failedRoots, rootCount: roots.length };
}

function diagnosticNotes(scoped: ScopedFiles): string[] {
	const notes = scoped.failedRoots.map((f) => `Note: ${f}`);
	const denied = scoped.diag.deniedEntries;
	if (denied.length > 0) {
		const n = denied.length;
		const shown = denied.slice(0, DENIED_LIST_CAP).join(", ");
		const more = n > DENIED_LIST_CAP ? `, … ${n - DENIED_LIST_CAP} more` : "";
		notes.push(
			`Note: skipped ${n} unreadable ${n === 1 ? "entry" : "entries"} (access denied): ${shown}${more}`,
		);
	}
	return notes;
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
		const scoped = collectScopedFiles(args, effectiveCwd, context?.sandbox);
		if (typeof scoped === "string") return errorResult(provenance, scoped);
		// #742: every root missing or denied is an error, not an empty result.
		if (scoped.failedRoots.length > 0 && scoped.failedRoots.length === scoped.rootCount) {
			return {
				content: [
					provenance,
					{ type: "text", text: scoped.failedRoots.map((f) => `Error: ${f}`).join("\n") },
				],
				isError: true,
			};
		}
		try {
			const result = run(args, readLazily(scoped.paths, effectiveCwd, scoped.diag));
			if (typeof result === "string") return errorResult(provenance, result);
			const text = [formatCodeIntelResults(result), ...diagnosticNotes(scoped)].join("\n");
			return { content: [provenance, { type: "text", text }] };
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
