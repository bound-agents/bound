import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	formatSearchResults,
	isLikelyBinary,
	type SearchFileInput,
	searchFiles,
	shouldSearchPath,
} from "@bound/shared";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import { isReadDenied, type ResolvedSandboxConfig } from "./sandbox-policy";
import { TOOL_NAMES, type ToolHandler } from "./types";

/** Skip individual files larger than this to avoid pulling huge blobs into memory. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Forward-slash relative path so grep-style output is identical across platforms. */
function toRel(cwd: string, abs: string): string {
	return relative(cwd, abs).split(sep).join("/");
}

/**
 * Recursively collect searchable file paths under `root`, pruning excluded
 * directories early (so we never descend into node_modules/.git/etc). Paths are
 * returned relative to `cwd` for readable output. Enumeration is cheap — it does
 * not read file content; that happens lazily in the search generator. A `root`
 * that names a single file yields just that file (when it passes the exclude
 * filter), so callers can search specific files. Under a deny-read sandbox
 * (strict profile) a denied root, directory, or file is skipped silently, so a
 * walk never enumerates or reads a credential store.
 */
export function collectPaths(root: string, cwd: string, sandbox?: ResolvedSandboxConfig): string[] {
	const out: string[] = [];
	if (isReadDenied(root, sandbox)) return out;
	try {
		if (statSync(root).isFile()) {
			const rel = toRel(cwd, root);
			if (shouldSearchPath(rel)) out.push(rel);
			return out;
		}
	} catch {
		return out; // missing root — nothing to search
	}
	const stack: string[] = [root];
	while (stack.length > 0) {
		const dir = stack.pop();
		if (dir === undefined) continue;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue; // unreadable directory — skip
		}
		for (const entry of entries) {
			const abs = join(dir, entry.name);
			if (isReadDenied(abs, sandbox)) continue;
			// shouldSearchPath normalizes internally, so exclusion matching is unaffected.
			const rel = toRel(cwd, abs);
			if (entry.isDirectory()) {
				// shouldSearchPath checks excluded dir segments; append "/" so a
				// directory named e.g. "dist" is matched by the "dist/" exclude.
				if (shouldSearchPath(`${rel}/`)) stack.push(abs);
			} else if (entry.isFile()) {
				if (shouldSearchPath(rel)) out.push(rel);
			}
		}
	}
	return out;
}

/**
 * Lazily yield `{ path, content }` for each candidate path. Reading is deferred
 * until the consumer (the shared search core) pulls the file, so once the core
 * hits its match cap and stops iterating, remaining files are never read.
 */
export function* readLazily(paths: string[], cwd: string): Generator<SearchFileInput> {
	for (const rel of paths) {
		let content: string;
		try {
			const buffer = readFileSync(resolve(cwd, rel));
			if (buffer.length > MAX_FILE_BYTES) continue;
			content = buffer.toString("utf-8");
		} catch {
			continue; // unreadable file — skip
		}
		if (isLikelyBinary(content)) continue;
		yield { path: rel, content };
	}
}

export function createSearchTool(hostname: string): ToolHandler {
	return async (args, _signal, cwd, context) => {
		const sandbox = context?.sandbox;
		const effectiveCwd = resolveEffectiveCwd(cwd, args.cwd);
		const provenance = formatProvenance(hostname, effectiveCwd, TOOL_NAMES.search);
		const {
			pattern,
			path: searchPath,
			paths: searchPaths,
			case_insensitive,
			fixed_strings,
		} = args as {
			pattern?: string;
			path?: string;
			paths?: unknown;
			case_insensitive?: boolean;
			fixed_strings?: boolean;
		};

		if (!pattern || typeof pattern !== "string") {
			return {
				content: [
					provenance,
					{ type: "text", text: "Error: pattern is required and must be a string" },
				],
				isError: true,
			};
		}

		if (
			searchPaths !== undefined &&
			(!Array.isArray(searchPaths) ||
				!searchPaths.every((p) => typeof p === "string" && p.length > 0))
		) {
			return {
				content: [
					provenance,
					{ type: "text", text: "Error: paths must be an array of path strings" },
				],
				isError: true,
			};
		}

		const rootArgs: string[] = [];
		if (typeof searchPath === "string" && searchPath.length > 0) rootArgs.push(searchPath);
		if (Array.isArray(searchPaths)) rootArgs.push(...(searchPaths as string[]));
		const roots =
			rootArgs.length > 0
				? rootArgs.map((p) => (isAbsolute(p) ? p : resolve(effectiveCwd, p)))
				: [effectiveCwd];

		try {
			// Collect across every root, deduplicating in first-seen order so
			// overlapping roots (a dir plus a file inside it) report each file once.
			const seen = new Set<string>();
			const paths: string[] = [];
			for (const root of roots) {
				for (const rel of collectPaths(root, effectiveCwd, sandbox)) {
					if (seen.has(rel)) continue;
					seen.add(rel);
					paths.push(rel);
				}
			}
			const result = searchFiles(readLazily(paths, effectiveCwd), {
				pattern,
				flags: case_insensitive ? "i" : undefined,
				fixedStrings: fixed_strings === true,
			});
			return {
				content: [provenance, { type: "text", text: formatSearchResults(result) }],
			};
		} catch (err) {
			// compileSearchPattern throws on an invalid regex — surface it cleanly.
			const message = err instanceof Error ? err.message : String(err);
			return {
				content: [provenance, { type: "text", text: `Error: ${message}` }],
				isError: true,
			};
		}
	};
}
