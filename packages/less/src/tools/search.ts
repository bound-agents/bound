import { closeSync, type Dirent, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	formatSearchResults,
	isLikelyBinary,
	type SearchFileInput,
	searchFiles,
	shouldSearchPath,
} from "@bound/shared";
import { classifyFsError, type FsErrorKind, fsErrorLabel } from "./fs-errors";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import { isReadDenied, type ResolvedSandboxConfig } from "./sandbox-policy";
import { TOOL_NAMES, type ToolHandler } from "./types";

/** Skip individual files larger than this to avoid pulling huge blobs into memory. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Denied entries named individually in the search footer before collapsing to a count. */
const DENIED_LIST_CAP = 10;

/** Forward-slash relative path so grep-style output is identical across platforms. */
function toRel(cwd: string, abs: string): string {
	return relative(cwd, abs).split(sep).join("/");
}

/**
 * What a walk could not read (#738). A root that is missing or denied, and any
 * directory or file below it the OS refused, is recorded here so the tool can
 * say so instead of answering "No matches" over a tree it never saw. Sandbox
 * deny-read skips (strict profile) are deliberately not recorded.
 */
export interface SearchDiagnostics {
	rootFailures: { root: string; kind: FsErrorKind }[];
	/** cwd-relative paths of entries skipped because the OS denied access. */
	deniedEntries: string[];
}

/**
 * Recursively collect searchable file paths under `root`, pruning excluded
 * directories early (so we never descend into node_modules/.git/etc). Paths are
 * returned relative to `cwd` for readable output. Enumeration is cheap — it does
 * not read file content; that happens lazily in the search generator. A `root`
 * that names a single file yields just that file (when it passes the exclude
 * filter), so callers can search specific files. Under a deny-read sandbox
 * (strict profile) a denied root, directory, or file is skipped silently, so a
 * walk never enumerates or reads a credential store. OS failures are reported
 * into `diag` when one is passed.
 */
export function collectPaths(
	root: string,
	cwd: string,
	sandbox?: ResolvedSandboxConfig,
	diag?: SearchDiagnostics,
): string[] {
	const out: string[] = [];
	if (isReadDenied(root, sandbox)) return out;
	try {
		if (statSync(root).isFile()) {
			// #742: a file root the OS refuses is a root failure, like a denied
			// directory root, not a silent skip that leaves "0 files searched".
			closeSync(openSync(root, "r"));
			const rel = toRel(cwd, root);
			if (shouldSearchPath(rel)) out.push(rel);
			return out;
		}
	} catch (err) {
		diag?.rootFailures.push({ root, kind: classifyFsError(err) });
		return out;
	}
	const stack: string[] = [root];
	while (stack.length > 0) {
		const dir = stack.pop();
		if (dir === undefined) continue;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			const kind = classifyFsError(err);
			if (dir === root) diag?.rootFailures.push({ root, kind });
			else if (kind === "access_denied") diag?.deniedEntries.push(toRel(cwd, dir));
			continue;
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
export function* readLazily(
	paths: string[],
	cwd: string,
	diag?: SearchDiagnostics,
): Generator<SearchFileInput> {
	for (const rel of paths) {
		let content: string;
		try {
			const buffer = readFileSync(resolve(cwd, rel));
			if (buffer.length > MAX_FILE_BYTES) continue;
			content = buffer.toString("utf-8");
		} catch (err) {
			if (classifyFsError(err) === "access_denied") diag?.deniedEntries.push(rel);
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
			const diag: SearchDiagnostics = { rootFailures: [], deniedEntries: [] };
			const seen = new Set<string>();
			const paths: string[] = [];
			const failedRoots: string[] = [];
			roots.forEach((root, index) => {
				const before = diag.rootFailures.length;
				for (const rel of collectPaths(root, effectiveCwd, sandbox, diag)) {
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
			// #738: every root missing or denied is an error, not an empty result.
			if (failedRoots.length === roots.length) {
				return {
					content: [
						provenance,
						{ type: "text", text: failedRoots.map((f) => `Error: ${f}`).join("\n") },
					],
					isError: true,
				};
			}
			const result = searchFiles(readLazily(paths, effectiveCwd, diag), {
				pattern,
				flags: case_insensitive ? "i" : undefined,
				fixedStrings: fixed_strings === true,
			});
			const notes = failedRoots.map((f) => `Note: ${f}`);
			if (diag.deniedEntries.length > 0) {
				const n = diag.deniedEntries.length;
				const shown = diag.deniedEntries.slice(0, DENIED_LIST_CAP).join(", ");
				const more = n > DENIED_LIST_CAP ? `, … ${n - DENIED_LIST_CAP} more` : "";
				notes.push(
					`Note: skipped ${n} unreadable ${n === 1 ? "entry" : "entries"} (access denied): ${shown}${more}`,
				);
			}
			const text = [formatSearchResults(result), ...notes].join("\n");
			return {
				content: [provenance, { type: "text", text }],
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
