#!/usr/bin/env bun
/**
 * Validates that tracked files do not hardcode machine-local home-directory
 * paths or personal usernames (macOS `/Users/<name>`, Linux `/home/<name>`,
 * Windows `C:\Users\<name>` or `C:/Users/<name>`, including 8.3 short names
 * like `NAME~1`).
 *
 * Instead of embedding any real username in a public repository, this gate
 * uses a closed allowlist of generic fixture/system names (`user`, `alice`,
 * `test`, `operator`, `Public`, `Default`, etc.) and flags everything else.
 *
 * Run: bun run scripts/validate-no-local-paths.ts
 * Wired into: `bun check` (.githooks/pre-commit) and CI (`lint` job).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Lowercased usernames permitted in home-directory path literals across
 * tests, fixtures, VFS paths (`/home/user`), and docs.
 */
export const ALLOWED_HOME_USERNAMES: ReadonlySet<string> = new Set([
	"a",
	"alice",
	"alice-other",
	"aliceextra",
	"default",
	"harness",
	"k",
	"kara",
	"karashiiro",
	"me",
	"op",
	"operator",
	"public",
	"test",
	"u",
	"user",
	"user-other",
	"user~1",
]);

const SKIP_FILE_PATTERN =
	/(?:^|\/)bun\.lock$|\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|otf|wasm|exe|dll|so|dylib|node|pdf|zip|tar|gz)$/i;

/**
 * Matches macOS `/Users/<name>`, Linux `/home/<name>`, and Windows
 * `<drive>:\Users\<name>` / `<drive>:/Users/<name>` (including escaped
 * backslashes in string literals). The negative lookbehind avoids matching
 * URL path segments such as `example.com/home/docs`.
 */
const HOME_PATH_PATTERN =
	/(?:(?<![A-Za-z0-9_.:-])\/(?:Users|home)\/|[A-Za-z]:(?:\\{1,4}|\/)[Uu]sers(?:\\{1,4}|\/))([A-Za-z0-9_~-]+(?:\.[A-Za-z0-9_~-]+)*)/g;

export interface LocalPathMatch {
	match: string;
	username: string;
}

export interface Violation {
	file: string;
	line: number;
	username: string;
	match: string;
	text: string;
}

export function findLocalPathsInLine(line: string): LocalPathMatch[] {
	const results: LocalPathMatch[] = [];
	for (const hit of line.matchAll(HOME_PATH_PATTERN)) {
		const username = hit[1];
		if (!username || ALLOWED_HOME_USERNAMES.has(username.toLowerCase())) {
			continue;
		}
		results.push({ match: hit[0], username });
	}
	return results;
}

export function scanContent(file: string, content: string): Violation[] {
	const violations: Violation[] = [];
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const hits = findLocalPathsInLine(lines[i]);
		for (const hit of hits) {
			violations.push({
				file,
				line: i + 1,
				username: hit.username,
				match: hit.match,
				text: lines[i].trim().slice(0, 120),
			});
		}
	}
	return violations;
}

export function shouldSkipFile(relPath: string): boolean {
	return SKIP_FILE_PATTERN.test(relPath);
}

export function main(): void {
	const root = resolve(import.meta.dir, "..");
	const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root })
		.toString("utf8")
		.split("\0")
		.filter(Boolean);

	const violations: Violation[] = [];
	for (const relPath of tracked) {
		if (shouldSkipFile(relPath)) continue;
		let content: string;
		try {
			content = readFileSync(resolve(root, relPath), "utf8");
		} catch {
			// File removed in working tree but still in index; skip.
			continue;
		}
		if (content.includes("\0")) continue;
		violations.push(...scanContent(relPath, content));
	}

	if (violations.length === 0) {
		console.log("no-local-paths: no disallowed home-directory paths found");
		process.exit(0);
	}

	console.error(
		`no-local-paths violated: ${violations.length} disallowed home-directory path(s) found\n`,
	);
	for (const v of violations) {
		console.error(`  ${v.file}:${v.line} (username "${v.username}" in "${v.match}")`);
		console.error(`    ${v.text}`);
	}
	console.error(
		"\nDo not hardcode machine-local home paths or personal usernames in tracked files. " +
			"Use os.homedir() / process.env at runtime, or a generic fixture name " +
			"(e.g. user, alice, test, operator) in tests and comments.",
	);
	process.exit(1);
}

if (import.meta.main) {
	main();
}
