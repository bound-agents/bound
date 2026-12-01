import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Per-directory instruction files, in precedence pairs: the AGENTS variant is
 * the cross-agent open standard and wins over its CLAUDE counterpart in the
 * same directory, mirroring `collectContextFiles`. README.md, CONTRIBUTING.md,
 * and custom `contextFiles` are deliberately absent — subtree guidance is
 * strictly agent instruction files.
 */
const SUBTREE_GUIDANCE_PAIRS = [
	["AGENTS.md", "CLAUDE.md"],
	["AGENTS.local.md", "CLAUDE.local.md"],
] as const;

/** Opening tag of the trailing read-result block; renderers key off it. */
export const SUBTREE_CONTEXT_PREFIX = "<subtree-context";

const SUBTREE_CONTEXT_NOTE =
	"Directory guidance for the subtree you just read from, included once per session on first read under that directory. It narrows the root context files in your system prompt; follow both, with the deeper directory taking precedence where they conflict.";

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Whether `child` is strictly inside `root` (both canonical). */
function isStrictlyInside(root: string, child: string): boolean {
	const rel = relative(root, child);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Directories between `root` (exclusive) and `dir` (inclusive), ordered
 * outermost first. Empty when `dir` is the root or lies outside it — a read
 * outside the session root never walks host ancestors.
 */
function subtreeDirs(root: string, dir: string): string[] {
	const dirs: string[] = [];
	let current = dir;
	while (isStrictlyInside(root, current)) {
		dirs.push(current);
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return dirs.reverse();
}

function readNonEmpty(path: string): string | null {
	try {
		const text = readFileSync(path, "utf8").trim();
		return text.length > 0 ? text : null;
	} catch {
		return null;
	}
}

export interface SubtreeGuidanceTracker {
	/**
	 * Collect not-yet-injected guidance for the given successfully-read files
	 * (absolute paths). Returns the wrapped block text, or null when nothing new.
	 */
	collect(sessionRoot: string, readFiles: readonly string[]): string | null;
}

/**
 * One tracker per tool set (= per boundless session): the `seen` set makes
 * each instruction file inject at most once, and counts an explicit read of
 * the file itself as already delivered.
 */
export function createSubtreeGuidanceTracker(): SubtreeGuidanceTracker {
	const seen = new Set<string>();
	return {
		collect(sessionRoot, readFiles) {
			const root = canonical(sessionRoot);
			const files = readFiles.map(canonical);
			for (const file of files) seen.add(file);

			const nodes: string[] = [];
			for (const file of files) {
				for (const dir of subtreeDirs(root, dirname(file))) {
					for (const pair of SUBTREE_GUIDANCE_PAIRS) {
						for (const name of pair) {
							const path = join(dir, name);
							const text = readNonEmpty(path);
							if (text === null) continue;
							// First existing variant in the pair wins, whether or not
							// it was already delivered — a seen AGENTS.md still shadows
							// its CLAUDE.md sibling.
							const key = canonical(path);
							if (!seen.has(key)) {
								seen.add(key);
								const display = relative(root, key).split(sep).join("/");
								nodes.push(`<subtree-context path="${display}">\n${text}\n</subtree-context>`);
							}
							break;
						}
					}
				}
			}
			if (nodes.length === 0) return null;
			return `<subtree-context-files note="${SUBTREE_CONTEXT_NOTE}">\n${nodes.join("\n\n")}\n</subtree-context-files>`;
		},
	};
}
