/**
 * Detects an installed package that is a directory skeleton (#447): the
 * package dir exists but carries no `package.json`, usually because the bun
 * install cache holds a zero-file `<name>@<version>@@@1_patch_hash=<hash>`
 * entry left by an interrupted install. bun treats that entry as a cache hit,
 * so every later install links the same empty directories. Postinstall
 * scripts use this to fail with the poisoned cache entry and the command that
 * clears it, instead of a misleading "Run `bun install` first".
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Count regular (non-directory) entries beneath `dir`, stopping at `limit`. */
export function countFiles(dir: string, limit = Number.POSITIVE_INFINITY): number {
	let count = 0;
	const walk = (path: string): void => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(path, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (count >= limit) return;
			if (entry.isDirectory()) walk(join(path, entry.name));
			else count++;
		}
	};
	walk(dir);
	return count;
}

/** bun install caches worth checking, in priority order, deduplicated. */
export function bunCacheDirs(env: NodeJS.ProcessEnv = process.env): string[] {
	const dirs = [
		env.BUN_INSTALL_CACHE_DIR,
		join(tmpdir(), "bound-bun-install-cache"),
		join(env.BUN_INSTALL ?? join(homedir(), ".bun"), "install", "cache"),
	].filter((d): d is string => typeof d === "string" && d.length > 0);
	return [...new Set(dirs)];
}

/** Zero-file patched cache entries for `pkgName` across `cacheDirs`. */
export function findSkeletonCacheEntries(pkgName: string, cacheDirs: readonly string[]): string[] {
	const slash = pkgName.lastIndexOf("/");
	const scope = slash >= 0 ? pkgName.slice(0, slash) : "";
	const base = slash >= 0 ? pkgName.slice(slash + 1) : pkgName;
	const found: string[] = [];
	for (const cache of cacheDirs) {
		const parent = scope ? join(cache, scope) : cache;
		let names: string[];
		try {
			names = readdirSync(parent);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.startsWith(`${base}@`) || !name.includes("_patch_hash=")) continue;
			const path = join(parent, name);
			if (countFiles(path, 1) === 0) found.push(path);
		}
	}
	return found;
}

/**
 * Return an actionable error message when any of `candidates` is an installed
 * skeleton of `pkgName` (directory present, no `package.json`), else undefined.
 */
export function describeSkeletonPackage(
	pkgName: string,
	candidates: readonly string[],
	cacheDirs: readonly string[] = bunCacheDirs(),
): string | undefined {
	const skeleton = candidates.find((dir) => {
		try {
			return statSync(dir).isDirectory() && !existsSync(join(dir, "package.json"));
		} catch {
			return false;
		}
	});
	if (!skeleton) return undefined;
	const files = countFiles(skeleton);
	const entries = findSkeletonCacheEntries(pkgName, cacheDirs);
	const clear =
		entries.length > 0
			? `Remove the empty bun cache entr${entries.length === 1 ? "y" : "ies"} and reinstall: ${entries.map((e) => `rm -rf "${e}"`).join(" && ")} && bun install`
			: `Find the zero-file \`${pkgName.split("/").pop()}@*_patch_hash=*\` entry in your bun install cache (${cacheDirs.join(", ")}), remove it, and re-run \`bun install\``;
	return `${pkgName} is installed as an empty skeleton at ${skeleton} (no package.json, ${files} file(s)); the bun install cache holds a zero-file patched entry (#447). ${clear}.`;
}
