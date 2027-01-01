#!/usr/bin/env bun
/**
 * Runs the test suites for only the packages affected by the staged diff,
 * expanded across workspace reverse-dependencies so a change to a depended-on
 * package (e.g. @bound/shared) also tests its consumers.
 *
 * The full suite is serial and ~150s; gating every commit on all of it is a
 * non-starter. This scopes the pre-commit test gate to what the diff can break.
 *
 * Classification:
 *   - packages/<X>/...            -> package X is directly affected
 *   - a global file (bunfig.toml, root package.json, root tsconfig*, the test
 *     preload, this script, the hook itself) -> ALL packages affected
 *   - anything else (docs, .github, etc.) -> ignored
 *
 * The directly-affected set is expanded to include every package that
 * transitively depends on a directly-affected package, then `bun test` runs
 * once over the union of their source dirs.
 *
 * Two-layer selection. The package set above comes from the STAGED diff and is
 * the correctness floor. Within it, `bun test --changed` drops test files the
 * change cannot reach through the import graph — the file-level filter a
 * package-level graph walk cannot express (a one-line edit in @bound/shared
 * expands to all 12 packages by dependency, while only a couple of test files
 * import the touched module: measured 2/535 files vs 12 whole packages).
 *
 * `--changed` compares the WORKING TREE, not the index, so it is only ever a
 * narrowing layer over the staged determination. Partial staging (`git add -p`)
 * leaves the working tree a superset of the index, erring toward running MORE
 * tests. A global-file change skips the narrowing entirely: when bunfig or the
 * lockfile moves, every test is in scope regardless of what imports what.
 *
 * Source-scanning tests. Some tests read package sources from disk
 * (readFileSync, Bun.file, Bun.Glob, readdir) instead of importing them, e.g.
 * the guard that no repository module issues a raw db.query. `--changed` only
 * follows imports, so it never selects them and a violating commit passed the
 * gate (89e1cb85). Such a test carries a marker comment:
 *
 *   // @scans-sources                      scans its own package
 *   // @scans-sources packages/cli ...     also scans the named packages
 *   // @scans-sources *                    scans every package
 *
 * The selector finds marked tests with `git grep` and, on the narrowed path,
 * runs every one whose scanned packages intersect the affected set in one
 * extra serial `bun test` without `--changed`. The full path already runs them.
 *
 * Run:           bun run scripts/test-affected.ts
 * Inspect only:  bun run scripts/test-affected.ts --dry-run
 * Wired into:    .githooks/pre-commit
 */

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Glob } from "bun";

export interface WorkspaceGraph {
	/** package name (e.g. "@bound/agent") -> package dir (e.g. "packages/agent") */
	nameToDir: Map<string, string>;
	/** package dir -> set of @bound/* package names it depends on */
	deps: Map<string, Set<string>>;
	/** package dir -> set of package dirs that depend on it (direct) */
	dependents: Map<string, Set<string>>;
}

/**
 * Files outside any package that invalidate every package's test outcome when
 * changed (test infrastructure, dependency versions, base compiler config).
 * Note: the hook script and this selector are deliberately NOT here — they
 * cannot change a package test's result, only which tests are selected, and
 * the selector's own behavior is guarded by the scripts test suite (run via
 * shouldRunScriptsTests).
 */
const GLOBAL_FILE_PATTERNS = [
	"bunfig.toml",
	"package.json",
	"bun.lock",
	"bun.lockb",
	"tsconfig.json",
	"tsconfig.base.json",
	"scripts/test-preload.ts",
];

/**
 * Derives a package dir from a `packages/*\/package.json` glob match. Bun.Glob
 * yields OS-native separators — backslashes on Windows — so normalize to forward
 * slashes before stripping. This keeps graph keys consistent with git's
 * always-forward-slash paths (which `packageDirForFile` matches against) and with
 * `toTestPathArg`'s `./`-prefixed args; without it, every Windows graph key keeps
 * its `\package.json` suffix, `allDirs.has("packages/x")` always misses, and the
 * global-file branch emits `bun test ./packages\x\package.json` (matches nothing).
 */
export function pkgDirFromGlobMatch(rel: string): string {
	return rel.replaceAll("\\", "/").replace(/\/package\.json$/, "");
}

export function buildWorkspaceGraph(root: string): WorkspaceGraph {
	const nameToDir = new Map<string, string>();
	const deps = new Map<string, Set<string>>();

	const pkgGlob = new Glob("packages/*/package.json");
	for (const rel of pkgGlob.scanSync({ cwd: root })) {
		const dir = pkgDirFromGlobMatch(rel);
		const pkg = JSON.parse(readFileSync(resolve(root, rel), "utf8")) as {
			name?: string;
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
		if (!pkg.name) continue;
		nameToDir.set(pkg.name, dir);
		const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
		const boundDeps = new Set<string>();
		for (const depName of Object.keys(allDeps)) {
			if (depName.startsWith("@bound/") && depName !== pkg.name) {
				boundDeps.add(depName);
			}
		}
		deps.set(dir, boundDeps);
	}

	// Invert into a dir -> dependent-dirs map.
	const dependents = new Map<string, Set<string>>();
	for (const dir of deps.keys()) dependents.set(dir, new Set());
	for (const [dir, depNames] of deps) {
		for (const depName of depNames) {
			const depDir = nameToDir.get(depName);
			if (depDir) dependents.get(depDir)?.add(dir);
		}
	}

	return { nameToDir, deps, dependents };
}

/** True if a changed file forces the whole workspace to be retested. */
export function isGlobalFile(file: string): boolean {
	return GLOBAL_FILE_PATTERNS.includes(file);
}

/** Maps a changed file to its package dir, or null if it is not inside a package. */
export function packageDirForFile(file: string): string | null {
	const m = file.match(/^(packages\/[^/]+)\//);
	return m ? m[1] : null;
}

/**
 * True for files inside a package that no package test can observe:
 * everything under `packages/docs/**` (no unit tests, nothing depends on it)
 * and Markdown at a package root (`packages/<X>/README.md`,
 * `packages/<X>/CLAUDE.md`). Markdown below the root stays code-relevant:
 * tests read package-local docs such as
 * `src/bundled-skills/bound-reference/references/tools.md` and bundled-skill
 * `SKILL.md` files, so those still select their package.
 */
export function isNonCodePackageFile(file: string): boolean {
	if (file.startsWith("packages/docs/")) return true;
	return /^packages\/[^/]+\/[^/]+\.md$/i.test(file);
}

/**
 * True if any changed file lives under scripts/, meaning the scripts test
 * suite (which guards this selector itself) should run. Kept separate from the
 * package graph because scripts/ is not a workspace package.
 */
export function shouldRunScriptsTests(changedFiles: string[]): boolean {
	return changedFiles.some((f) => f.startsWith("scripts/"));
}

/**
 * `bun test <arg>` treats a bare arg as a NAME filter unless it already looks
 * like a path. A single-segment dir such as "scripts" therefore matches no
 * test files ("did not match any test files: scripts") and the gate exits 1,
 * while "packages/foo" happens to work only because the embedded slash makes
 * bun read it as a path. Prefix every dir with "./" so it is unambiguously a
 * path regardless of segment count — a no-op for the package dirs and the fix
 * for "scripts". Absolute / already-relative paths pass through untouched.
 */
export function toTestPathArg(dir: string): string {
	return dir.startsWith("./") || dir.startsWith("/") ? dir : `./${dir}`;
}

/**
 * Ignore patterns every local `bun test` invocation passes, mirroring CI's
 * unit-test phase selection (.github/workflows/ci.yml): the Windows lowbox
 * oracle runs there as its own dedicated step with BOUND_LOWBOX_HELPER and a
 * 30s per-test budget. The pre-commit gate has neither the env var nor the
 * budget, so without the same exclusion the file could only ever fail the
 * gate, never pass it.
 */
export function gateIgnoreArgs(): string[] {
	return ["--path-ignore-patterns=**/windows-lowbox-oracle.test.ts"];
}

/** Worker count for `--parallel`; stays inside the 3-Bun-process ceiling (hook + 2 workers). */
const GATE_PARALLEL_WORKERS = 2;

export interface TestInvocation {
	/** Dirs this invocation covers, for logging and failure attribution. */
	dirs: string[];
	/** Full argv, starting with "bun". */
	args: string[];
}

export interface TestExecutionPlanOptions {
	isFull: boolean;
	platform?: NodeJS.Platform;
	/** Marked source-scanning test files to run without `--changed` (narrowed path only). */
	sourceScanTests?: string[];
}

/**
 * Per-test timeout mirroring CI (.github/workflows/ci.yml unit-test step):
 * 30s on Windows, 15s elsewhere. Bun's 5s default produces false timeouts
 * when the gate runs under commit-time load.
 */
export function gateTimeoutArg(platform: NodeJS.Platform): string {
	return platform === "win32" ? "--timeout=30000" : "--timeout=15000";
}

/**
 * Whether a dir's test files may be spread across `--parallel` workers. Same
 * rule as CI: every Windows package and macOS packages/agent run serially,
 * because isolated workers there crash or flake timing-sensitive tests.
 */
export function isParallelSafeDir(dir: string, platform: NodeJS.Platform): boolean {
	if (platform === "win32") return false;
	if (platform === "darwin" && dir === "packages/agent") return false;
	return true;
}

/**
 * Builds the sequence of `bun test` invocations for the gate. Run them in
 * order and fail if any exits non-zero.
 *
 * - Narrowed path (`!isFull`): at most two invocations, both narrowed by
 *   `--changed=HEAD` — one over the parallel-safe dirs with
 *   `--parallel=2`, one over the serial dirs — plus, when any are given, one
 *   serial run of the source-scanning test files without `--changed`.
 * - Full path (a global file changed): one invocation per dir, so per-dir
 *   failures stay attributable, each with the platform timeout and
 *   `--parallel=2` where the dir is parallel-safe. Source-scanning tests are
 *   inside those dirs and need nothing extra.
 */
export function buildTestExecutionPlan(
	testableDirs: string[],
	options: TestExecutionPlanOptions,
): TestInvocation[] {
	const platform = options.platform ?? process.platform;
	const timeout = gateTimeoutArg(platform);
	const parallelArg = `--parallel=${GATE_PARALLEL_WORKERS}`;
	const base = ["bun", "--no-orphans", "test"];
	// Bun 1.4.5 deadlocked when `--no-orphans` and `--parallel` were combined on
	// the same `bun test` process (not reproduced locally on macOS under 1.4.5
	// or 1.5.0, so kept); the outer `bun --no-orphans run
	// scripts/test-affected.ts` already reaps child test processes on exit.
	const parallelBase = ["bun", "test"];

	if (options.isFull) {
		return testableDirs.map((dir) => {
			const parallel = isParallelSafeDir(dir, platform);
			return {
				dirs: [dir],
				args: [
					...(parallel ? parallelBase : base),
					toTestPathArg(dir),
					...(parallel ? [parallelArg] : []),
					timeout,
					...gateIgnoreArgs(),
				],
			};
		});
	}

	const parallelDirs = testableDirs.filter((d) => isParallelSafeDir(d, platform));
	const serialDirs = testableDirs.filter((d) => !isParallelSafeDir(d, platform));
	const plan: TestInvocation[] = [];
	if (parallelDirs.length > 0) {
		plan.push({
			dirs: parallelDirs,
			args: [
				...parallelBase,
				...parallelDirs.map(toTestPathArg),
				parallelArg,
				timeout,
				...gateIgnoreArgs(),
				"--changed=HEAD",
			],
		});
	}
	if (serialDirs.length > 0) {
		plan.push({
			dirs: serialDirs,
			args: [
				...base,
				...serialDirs.map(toTestPathArg),
				timeout,
				...gateIgnoreArgs(),
				"--changed=HEAD",
			],
		});
	}
	const scans = options.sourceScanTests ?? [];
	if (scans.length > 0) {
		// Serial: the files can live in packages/agent, which macOS and Windows
		// never run in parallel workers.
		plan.push({
			dirs: scans,
			args: [...base, ...scans.map(toTestPathArg), timeout, ...gateIgnoreArgs()],
		});
	}
	return plan;
}

export interface SourceScanTest {
	/** Repo-relative test file path. */
	file: string;
	/** Package dirs whose sources the test reads, or "all". */
	scans: string[] | "all";
}

const SOURCE_SCAN_MARKER = "@scans-sources";

/**
 * Parses a test file's `@scans-sources` marker. A bare marker scans the test's
 * own package; packages named after it are added; `*` means every package.
 */
export function parseSourceScanMarker(file: string, source: string): SourceScanTest | null {
	const m = source.match(/@scans-sources([^\n]*)/);
	if (!m) return null;
	const tokens = (m[1] ?? "")
		.replace(/\*\/\s*$/, "")
		.split(/\s+/)
		.filter((t) => t.length > 0);
	if (tokens.includes("*")) return { file, scans: "all" };
	const own = packageDirForFile(file);
	const scans = [...new Set([...(own ? [own] : []), ...tokens])];
	return { file, scans };
}

/** Every marked test file under packages/*\/src, tracked or untracked. */
export function findSourceScanTests(root: string): SourceScanTest[] {
	const proc = Bun.spawnSync(
		[
			"git",
			"grep",
			"-l",
			"--untracked",
			"-F",
			"-e",
			SOURCE_SCAN_MARKER,
			"--",
			"packages/*/src/**/*.test.ts",
			"packages/*/src/**/*.test.tsx",
		],
		{ cwd: root },
	);
	// git grep exits 1 when nothing matches.
	if (proc.exitCode !== 0 && proc.exitCode !== 1) {
		throw new Error(`git grep failed: ${proc.stderr.toString()}`);
	}
	const out: SourceScanTest[] = [];
	for (const file of proc.stdout.toString().split("\n")) {
		if (file.length === 0) continue;
		const parsed = parseSourceScanMarker(file, readFileSync(resolve(root, file), "utf8"));
		if (parsed) out.push(parsed);
	}
	return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** Files of the source-scanning tests that scan at least one affected package. */
export function selectSourceScanTests(tests: SourceScanTest[], affected: Set<string>): string[] {
	if (affected.size === 0) return [];
	return tests
		.filter((t) => t.scans === "all" || t.scans.some((dir) => affected.has(dir)))
		.map((t) => t.file);
}

/**
 * Detect tests in the working tree, including untracked tests but not ignored
 * build artifacts. Git prunes ignored directories before descending into them.
 */
export function hasTestFiles(dir: string, root: string): boolean {
	const proc = Bun.spawnSync(
		["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `${dir}/`],
		{ cwd: root },
	);
	// Git can warn about an unreadable directory without a nonzero exit code.
	if (proc.exitCode !== 0 || proc.stderr.length > 0) {
		throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
	}
	for (const file of proc.stdout.toString().split("\0")) {
		if (!/\.(test|spec)\.(ts|tsx|js|jsx)$/.test(file)) continue;
		try {
			if (statSync(resolve(root, file)).isFile()) return true;
		} catch (error) {
			// A tracked deletion or a file removed after Git listed it is not a test.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return false;
}

/**
 * Given the changed files and the workspace graph, returns the set of package
 * dirs whose tests should run. A global file change returns every package.
 * Otherwise, directly-changed packages are expanded across transitive
 * dependents.
 */
export function determineAffectedPackages(
	changedFiles: string[],
	graph: WorkspaceGraph,
): Set<string> {
	const allDirs = new Set(graph.deps.keys());

	if (changedFiles.some(isGlobalFile)) {
		return allDirs;
	}

	const directlyAffected = new Set<string>();
	for (const file of changedFiles) {
		if (isNonCodePackageFile(file)) continue;
		const dir = packageDirForFile(file);
		if (dir && allDirs.has(dir)) directlyAffected.add(dir);
	}

	// Transitive closure over dependents: if X changed, anything depending on X
	// (and anything depending on those, etc.) must also be tested.
	const affected = new Set<string>(directlyAffected);
	const queue = [...directlyAffected];
	while (queue.length > 0) {
		const dir = queue.pop();
		if (!dir) continue;
		for (const dependent of graph.dependents.get(dir) ?? []) {
			if (!affected.has(dependent)) {
				affected.add(dependent);
				queue.push(dependent);
			}
		}
	}

	return affected;
}

function stagedFiles(root: string): string[] {
	const proc = Bun.spawnSync(["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
		cwd: root,
	});
	if (proc.exitCode !== 0) {
		throw new Error(`git diff --cached failed: ${new TextDecoder().decode(proc.stderr)}`);
	}
	return new TextDecoder()
		.decode(proc.stdout)
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
}

const GIT_HOOK_ENV_VARS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
] as const;

/**
 * Strip repository-selecting variables (`GIT_DIR`, `GIT_INDEX_FILE`, …) that
 * `git commit` exports into `.githooks/pre-commit`. Left in place, they force
 * any `git init` / `git add` inside a temp-dir test (e.g. `install-git-hooks`,
 * `validate-coverage`) to target the parent worktree instead of its temp repo.
 */
export function sanitizedTestEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = { ...baseEnv };
	for (const key of GIT_HOOK_ENV_VARS) delete env[key];
	return env;
}

export function run(): void {
	const root = resolve(import.meta.dir, "..");
	const dryRun = process.argv.includes("--dry-run");

	const graph = buildWorkspaceGraph(root);
	const changed = stagedFiles(root);
	const affected = determineAffectedPackages(changed, graph);

	const dirs = [...affected].sort();
	if (shouldRunScriptsTests(changed)) dirs.push("scripts");

	const testableDirs = dirs.filter((d) => hasTestFiles(d, root));
	if (testableDirs.length === 0) {
		console.log("test-affected: no testable sources staged — skipping tests.");
		process.exit(0);
	}

	const pkgCount = affected.size;
	const isFull = pkgCount === graph.deps.size;
	const sourceScanTests = isFull ? [] : selectSourceScanTests(findSourceScanTests(root), affected);
	const skipped = dirs.filter((d) => !testableDirs.includes(d));
	console.log(
		`test-affected: ${testableDirs.length} test dir(s)${
			isFull ? " (full package suite — a global file changed)" : ""
		}:`,
	);
	for (const dir of testableDirs) console.log(`  - ${dir}`);
	if (skipped.length > 0) {
		console.log(`test-affected: ${skipped.length} dir(s) skipped (no test files):`);
		for (const dir of skipped) console.log(`  - ${dir}`);
	}
	if (sourceScanTests.length > 0) {
		console.log(
			`test-affected: ${sourceScanTests.length} source-scanning test(s), run without --changed:`,
		);
		for (const file of sourceScanTests) console.log(`  - ${file}`);
	}

	if (dryRun) {
		process.exit(0);
	}

	// Global-file change (`isFull`): every package's tests run, one `bun test
	// <dir>` per dir so each exit code is attributable, and without the
	// `--changed` narrowing — when bunfig or the lockfile moves, every test is
	// in scope regardless of what imports what.
	//
	// Otherwise narrow within the selected dirs by import-graph reachability.
	// The dirs come from the STAGED diff (authoritative for what this commit
	// ships); `--changed` then drops test files the change cannot reach — a
	// file-level filter the package-level graph walk cannot express: a one-line
	// edit in @bound/shared expands to all 12 packages by dependency, but only a
	// couple of test files import the touched module. `--changed` reads the
	// WORKING TREE, not the index, so it is a narrowing layer and never the
	// gate itself; partial staging errs toward running MORE tests. "No test
	// files are affected" exits 0.
	//
	// Source-scanning tests (marked `@scans-sources`) read sources from disk,
	// so `--changed` cannot reach them; the narrowed path runs the ones that
	// scan an affected package in one more serial invocation.
	//
	// Both paths take CI's per-test timeout and its `--parallel` rule
	// (buildTestExecutionPlan), capped at 2 workers.
	const env = sanitizedTestEnv();
	let lastExit = 0;
	for (const invocation of buildTestExecutionPlan(testableDirs, { isFull, sourceScanTests })) {
		const proc = Bun.spawnSync(invocation.args, {
			cwd: root,
			env,
			stdout: "inherit",
			stderr: "inherit",
		});
		const exitCode = proc.exitCode ?? 1;
		if (exitCode !== 0) {
			console.error(`test-affected: ${invocation.dirs.join(", ")} exited ${exitCode}`);
			lastExit = exitCode;
		}
	}
	process.exit(lastExit);
}

if (import.meta.main) {
	run();
}
