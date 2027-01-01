import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanupTmpDir } from "../../packages/shared/src/test-utils";
import {
	buildTestExecutionPlan,
	buildWorkspaceGraph,
	determineAffectedPackages,
	findSourceScanTests,
	gateIgnoreArgs,
	gateTimeoutArg,
	hasTestFiles,
	isGlobalFile,
	isNonCodePackageFile,
	isParallelSafeDir,
	packageDirForFile,
	parseSourceScanMarker,
	pkgDirFromGlobMatch,
	sanitizedTestEnv,
	selectSourceScanTests,
	shouldRunScriptsTests,
	toTestPathArg,
	type WorkspaceGraph,
} from "../test-affected";

/**
 * A hand-built graph mirroring the real workspace shape closely enough to
 * exercise the closure logic:
 *   shared <- core <- agent <- {cli, sync, web}
 *   shared <- llm <- agent
 *   shared (leaf dep, depended on by everything)
 */
function fixtureGraph(): WorkspaceGraph {
	const nameToDir = new Map<string, string>([
		["@bound/shared", "packages/shared"],
		["@bound/core", "packages/core"],
		["@bound/llm", "packages/llm"],
		["@bound/agent", "packages/agent"],
		["@bound/cli", "packages/cli"],
		["@bound/sync", "packages/sync"],
		["@bound/web", "packages/web"],
	]);
	const deps = new Map<string, Set<string>>([
		["packages/shared", new Set()],
		["packages/core", new Set(["@bound/shared"])],
		["packages/llm", new Set(["@bound/shared"])],
		["packages/agent", new Set(["@bound/core", "@bound/llm", "@bound/shared"])],
		["packages/cli", new Set(["@bound/agent"])],
		["packages/sync", new Set(["@bound/agent", "@bound/core"])],
		["packages/web", new Set(["@bound/agent", "@bound/sync"])],
	]);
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

describe("test-affected: packageDirForFile", () => {
	it("maps a file inside a package to its dir", () => {
		expect(packageDirForFile("packages/agent/src/tools/notify.ts")).toBe("packages/agent");
	});
	it("returns null for a file outside any package", () => {
		expect(packageDirForFile("docs/design/specs/foo.md")).toBeNull();
		expect(packageDirForFile("README.md")).toBeNull();
	});
});

describe("test-affected: isGlobalFile", () => {
	it("flags test-infra config that affects every package's test outcome", () => {
		expect(isGlobalFile("bunfig.toml")).toBe(true);
		expect(isGlobalFile("package.json")).toBe(true);
		expect(isGlobalFile("scripts/test-preload.ts")).toBe(true);
	});
	it("does NOT flag the hook or the selector itself (they change selection, not outcomes)", () => {
		expect(isGlobalFile(".githooks/pre-commit")).toBe(false);
		expect(isGlobalFile("scripts/test-affected.ts")).toBe(false);
	});
	it("does not flag package-local or doc files", () => {
		expect(isGlobalFile("packages/agent/package.json")).toBe(false);
		expect(isGlobalFile("docs/foo.md")).toBe(false);
	});
});

describe("test-affected: shouldRunScriptsTests", () => {
	it("is true when a scripts/ file changed (guards the selector itself)", () => {
		expect(shouldRunScriptsTests(["scripts/test-affected.ts"])).toBe(true);
		expect(shouldRunScriptsTests(["scripts/validate-outbox-invariant.ts"])).toBe(true);
	});
	it("is false when nothing under scripts/ changed", () => {
		expect(shouldRunScriptsTests(["packages/agent/src/x.ts", "docs/foo.md"])).toBe(false);
	});
});

describe("test-affected: toTestPathArg", () => {
	it("prefixes a single-segment dir so bun reads it as a path, not a name filter", () => {
		// `bun test scripts` treats "scripts" as a name filter and matches no
		// test files ("did not match any test files: scripts"); "./scripts" is
		// unambiguously a path. This is the bug that blocked scripts-only commits.
		expect(toTestPathArg("scripts")).toBe("./scripts");
	});
	it("prefixes a package dir too, for uniform path-mode invocation", () => {
		// A slash already makes bun read it as a path, but normalizing keeps the
		// invocation rule single-branch: every dir is passed as an explicit path.
		expect(toTestPathArg("packages/sandbox")).toBe("./packages/sandbox");
	});
	it("leaves an already-relative or absolute path untouched", () => {
		expect(toTestPathArg("./scripts")).toBe("./scripts");
		expect(toTestPathArg("/abs/path")).toBe("/abs/path");
	});
});

describe("test-affected: pkgDirFromGlobMatch", () => {
	it("strips the package.json suffix from a POSIX glob match", () => {
		expect(pkgDirFromGlobMatch("packages/agent/package.json")).toBe("packages/agent");
	});
	it("normalizes a Windows backslash glob match to a forward-slash dir", () => {
		// Bun.Glob.scanSync yields OS-native separators, so on Windows the match
		// is "packages\\agent\\package.json". The old forward-slash-only strip
		// left the suffix attached, so graph keys never matched git's
		// forward-slash paths and the global-file branch emitted an unmatchable
		// "bun test ./packages\\agent\\package.json". Normalizing fixes the chain.
		expect(pkgDirFromGlobMatch("packages\\agent\\package.json")).toBe("packages/agent");
	});
});

describe("test-affected: determineAffectedPackages", () => {
	const graph = fixtureGraph();

	it("returns empty when no package sources changed", () => {
		const affected = determineAffectedPackages(["docs/design/specs/foo.md", "README.md"], graph);
		expect(affected.size).toBe(0);
	});

	it("returns just the changed leaf-consumer package (no dependents)", () => {
		// web is a top consumer — nothing depends on it
		const affected = determineAffectedPackages(["packages/web/src/server.ts"], graph);
		expect([...affected].sort()).toEqual(["packages/web"]);
	});

	it("expands a mid-graph change to its transitive dependents", () => {
		// agent changed -> agent, plus cli, sync, web (all depend on agent;
		// web also via sync)
		const affected = determineAffectedPackages(["packages/agent/src/agent-loop.ts"], graph);
		expect([...affected].sort()).toEqual([
			"packages/agent",
			"packages/cli",
			"packages/sync",
			"packages/web",
		]);
	});

	it("expands a deep leaf-dep change across the whole consumer graph", () => {
		// shared changed -> everything that transitively depends on shared
		const affected = determineAffectedPackages(["packages/shared/src/types.ts"], graph);
		expect([...affected].sort()).toEqual([
			"packages/agent",
			"packages/cli",
			"packages/core",
			"packages/llm",
			"packages/shared",
			"packages/sync",
			"packages/web",
		]);
	});

	it("returns ALL packages when a global file changed", () => {
		const affected = determineAffectedPackages(
			["bunfig.toml", "packages/web/src/server.ts"],
			graph,
		);
		expect(affected.size).toBe(graph.deps.size);
	});

	it("unions multiple independently-changed packages", () => {
		// core changed (-> agent, cli, sync, web) and llm changed (-> agent)
		const affected = determineAffectedPackages(
			["packages/core/src/x.ts", "packages/llm/src/y.ts"],
			graph,
		);
		expect([...affected].sort()).toEqual([
			"packages/agent",
			"packages/cli",
			"packages/core",
			"packages/llm",
			"packages/sync",
			"packages/web",
		]);
	});
});

describe("test-affected: buildWorkspaceGraph (against the real repo)", () => {
	const root = resolve(import.meta.dir, "..", "..");
	const graph = buildWorkspaceGraph(root);

	it("discovers all 13 workspace packages", () => {
		expect(graph.deps.size).toBe(13);
		expect(graph.nameToDir.get("@bound/agent")).toBe("packages/agent");
	});

	it("a change to @bound/shared fans out to every package that depends on it", () => {
		const affected = determineAffectedPackages(["packages/shared/src/index.ts"], graph);
		// shared is depended on (transitively) by every package except docs
		expect(affected.size).toBe(graph.deps.size - 1);
	});

	it("a leaf-consumer change (cli) affects only cli", () => {
		const affected = determineAffectedPackages(["packages/cli/src/main.ts"], graph);
		expect([...affected]).toEqual(["packages/cli"]);
	});
});

describe("test-affected: hasTestFiles", () => {
	const root = resolve(import.meta.dir, "..", "..");

	it("returns true for a package with test files", () => {
		expect(hasTestFiles("packages/agent", root)).toBe(true);
		expect(hasTestFiles("packages/core", root)).toBe(true);
	});

	it("returns false for a package without test files", () => {
		expect(hasTestFiles("packages/docs", root)).toBe(false);
	});

	function fixture() {
		const root = mkdtempSync(join(tmpdir(), "bound-test-affected-"));
		const pkg = "packages/demo";
		const env = sanitizedTestEnv();
		mkdirSync(join(root, pkg, "src"), { recursive: true });
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		git("init", "--quiet");
		return { root, pkg, env, git };
	}

	it("keeps scanning while a generated sibling directory is deleted and recreated", async () => {
		const { root, pkg, env } = fixture();
		const src = join(root, pkg, "src");
		writeFileSync(join(root, ".gitignore"), `/${pkg}/src/_generated*/\n`);
		const churn = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { mkdirSync, rmSync, writeFileSync } from "node:fs";
				import { join } from "node:path";
				const dirs = Array.from({ length: 32 }, (_, i) => join(process.cwd(), "_generated" + i));
				for (const dir of dirs) mkdirSync(dir);
				writeFileSync("ready", "");
				while (true) for (const dir of dirs) {
					rmSync(dir, { recursive: true });
					mkdirSync(dir);
				}`,
			],
			{ cwd: src, env },
		);
		try {
			const ready = Bun.file(join(src, "ready"));
			for (let i = 0; i < 400 && !(await ready.exists()); i++) await Bun.sleep(5);
			expect(await ready.exists()).toBe(true);
			for (let i = 0; i < 24; i++) expect(hasTestFiles(pkg, root)).toBe(false);
			writeFileSync(join(src, "untracked.spec.ts"), "");
			expect(hasTestFiles(pkg, root)).toBe(true);
		} finally {
			churn.kill();
			await churn.exited;
			await cleanupTmpDir(root);
		}
	});

	it("ignores generated tests and a deleted index entry, but sees untracked tests", async () => {
		const { root, pkg, git } = fixture();
		try {
			const src = join(root, pkg, "src");
			writeFileSync(join(src, ".gitignore"), "_mxc/\n");
			mkdirSync(join(src, "_mxc"));
			writeFileSync(join(src, "_mxc", "generated.test.ts"), "");
			const tracked = `${pkg}/src/tracked.test.ts`;
			writeFileSync(join(root, tracked), "");
			git("add", "--", tracked);
			expect(hasTestFiles(pkg, root)).toBe(true);
			unlinkSync(join(root, tracked));
			expect(hasTestFiles(pkg, root)).toBe(false);
			writeFileSync(join(src, "untracked.spec.tsx"), "");
			expect(hasTestFiles(pkg, root)).toBe(true);
		} finally {
			await cleanupTmpDir(root);
		}
	});
});

describe("test-affected: gateIgnoreArgs", () => {
	it("excludes the Windows lowbox oracle, mirroring CI's unit-test selection", () => {
		// CI's unit-test loop always passes
		// --path-ignore-patterns='**/windows-lowbox-oracle.test.ts' because the
		// oracle runs as its own dedicated step (it needs BOUND_LOWBOX_HELPER
		// and a 30s per-test budget the gate never sets) — so locally the file
		// could only ever fail the gate, never pass it. Same selection rule
		// here keeps the local gate and CI agreeing.
		expect(gateIgnoreArgs()).toEqual(["--path-ignore-patterns=**/windows-lowbox-oracle.test.ts"]);
	});
});

describe("test-affected: sanitizedTestEnv", () => {
	it("strips GIT_DIR and GIT_INDEX_FILE exported by git commit hooks while preserving PATH", () => {
		const cleaned = sanitizedTestEnv({
			PATH: "/usr/bin",
			GIT_DIR: "/parent/.git/worktrees/bn-deps",
			GIT_INDEX_FILE: "/parent/.git/worktrees/bn-deps/index.lock",
			GIT_WORK_TREE: "/private/tmp/bn-deps",
		});
		expect(cleaned.PATH).toBe("/usr/bin");
		expect(cleaned.GIT_DIR).toBeUndefined();
		expect(cleaned.GIT_INDEX_FILE).toBeUndefined();
		expect(cleaned.GIT_WORK_TREE).toBeUndefined();
	});
});

describe("test-affected: isNonCodePackageFile", () => {
	it("excludes packages/docs files and package-root Markdown from direct package selection", () => {
		expect(isNonCodePackageFile("packages/docs/src/content/docs/guides/boundless.md")).toBe(true);
		expect(isNonCodePackageFile("packages/docs/STYLE_GUIDE.md")).toBe(true);
		// Package-local Markdown that tests read must still select its package.
		expect(
			isNonCodePackageFile("packages/agent/src/bundled-skills/bound-reference/references/tools.md"),
		).toBe(false);
		expect(isNonCodePackageFile("packages/agent/README.md")).toBe(true);
		expect(isNonCodePackageFile("packages/platforms/CLAUDE.md")).toBe(true);
		// Markdown under src/, scripts/, or test dirs still selects its package.
		expect(isNonCodePackageFile("packages/agent/src/bundled-skills/x/SKILL.md")).toBe(false);
		expect(isNonCodePackageFile("packages/agent/scripts/agent-harness/README.md")).toBe(false);
		expect(isNonCodePackageFile("packages/web/test/fixtures/a.md")).toBe(false);
		// Package-root config and code still select their package.
		expect(isNonCodePackageFile("packages/agent/package.json")).toBe(false);
		expect(isNonCodePackageFile("packages/agent/tsconfig.json")).toBe(false);
		expect(isNonCodePackageFile("packages/agent/index.ts")).toBe(false);
	});

	it("does not fan out a package-root Markdown edit to dependents", () => {
		const graph = fixtureGraph();
		expect(determineAffectedPackages(["packages/shared/CLAUDE.md"], graph).size).toBe(0);
	});

	it("drops docs-only changes from the affected set", () => {
		const graph = fixtureGraph();
		graph.deps.set("packages/docs", new Set());
		graph.dependents.set("packages/docs", new Set());
		expect(determineAffectedPackages(["packages/docs/src/x.md"], graph).size).toBe(0);
		expect([
			...determineAffectedPackages(["packages/docs/src/x.md", "packages/web/src/a.ts"], graph),
		]).toEqual(["packages/web"]);
	});
});

describe("test-affected: gateTimeoutArg / isParallelSafeDir", () => {
	it("mirrors CI's per-test timeout", () => {
		expect(gateTimeoutArg("win32")).toBe("--timeout=30000");
		expect(gateTimeoutArg("darwin")).toBe("--timeout=15000");
		expect(gateTimeoutArg("linux")).toBe("--timeout=15000");
	});

	it("mirrors CI's parallel rule", () => {
		expect(isParallelSafeDir("packages/core", "win32")).toBe(false);
		expect(isParallelSafeDir("packages/agent", "darwin")).toBe(false);
		expect(isParallelSafeDir("packages/core", "darwin")).toBe(true);
		expect(isParallelSafeDir("packages/agent", "linux")).toBe(true);
	});
});

describe("test-affected: buildTestExecutionPlan", () => {
	const ignore = gateIgnoreArgs();
	const dirs = ["packages/agent", "packages/core", "scripts"];

	describe("narrowed path (!isFull)", () => {
		it("darwin: parallel-safe dirs together, packages/agent in its own serial run", () => {
			expect(buildTestExecutionPlan(dirs, { isFull: false, platform: "darwin" })).toEqual([
				{
					dirs: ["packages/core", "scripts"],
					args: [
						"bun",
						"test",
						"./packages/core",
						"./scripts",
						"--parallel=2",
						"--timeout=15000",
						...ignore,
						"--changed=HEAD",
					],
				},
				{
					dirs: ["packages/agent"],
					args: [
						"bun",
						"--no-orphans",
						"test",
						"./packages/agent",
						"--timeout=15000",
						...ignore,
						"--changed=HEAD",
					],
				},
			]);
		});

		it("darwin: omits the serial run when packages/agent is not affected", () => {
			const plan = buildTestExecutionPlan(["packages/web"], { isFull: false, platform: "darwin" });
			expect(plan).toHaveLength(1);
			expect(plan[0].args).toContain("--parallel=2");
		});

		it("darwin: agent-only changes emit just the serial run", () => {
			const plan = buildTestExecutionPlan(["packages/agent"], {
				isFull: false,
				platform: "darwin",
			});
			expect(plan).toHaveLength(1);
			expect(plan[0].args.some((a) => a.startsWith("--parallel"))).toBe(false);
		});

		it("linux: one parallel run over every dir", () => {
			expect(buildTestExecutionPlan(dirs, { isFull: false, platform: "linux" })).toEqual([
				{
					dirs,
					args: [
						"bun",
						"test",
						"./packages/agent",
						"./packages/core",
						"./scripts",
						"--parallel=2",
						"--timeout=15000",
						...ignore,
						"--changed=HEAD",
					],
				},
			]);
		});

		it("win32: one serial run with the 30s timeout", () => {
			expect(buildTestExecutionPlan(dirs, { isFull: false, platform: "win32" })).toEqual([
				{
					dirs,
					args: [
						"bun",
						"--no-orphans",
						"test",
						"./packages/agent",
						"./packages/core",
						"./scripts",
						"--timeout=30000",
						...ignore,
						"--changed=HEAD",
					],
				},
			]);
		});

		it("emits nothing for no dirs", () => {
			expect(buildTestExecutionPlan([], { isFull: false, platform: "linux" })).toEqual([]);
		});
	});

	describe("full path (isFull)", () => {
		const full = ["packages/agent", "packages/core"];

		it("darwin: per-dir runs, parallel except packages/agent, never --changed", () => {
			expect(buildTestExecutionPlan(full, { isFull: true, platform: "darwin" })).toEqual([
				{
					dirs: ["packages/agent"],
					args: ["bun", "--no-orphans", "test", "./packages/agent", "--timeout=15000", ...ignore],
				},
				{
					dirs: ["packages/core"],
					args: ["bun", "test", "./packages/core", "--parallel=2", "--timeout=15000", ...ignore],
				},
			]);
		});

		it("linux: every per-dir run is parallel", () => {
			const plan = buildTestExecutionPlan(full, { isFull: true, platform: "linux" });
			expect(plan.map((p) => p.dirs)).toEqual([["packages/agent"], ["packages/core"]]);
			for (const p of plan) {
				expect(p.args).toContain("--parallel=2");
				expect(p.args).toContain("--timeout=15000");
				expect(p.args).not.toContain("--changed=HEAD");
			}
		});

		it("win32: every per-dir run is serial with the 30s timeout", () => {
			const plan = buildTestExecutionPlan(full, { isFull: true, platform: "win32" });
			for (const p of plan) {
				expect(p.args.some((a) => a.startsWith("--parallel"))).toBe(false);
				expect(p.args).toContain("--timeout=30000");
			}
		});
	});

	describe("source-scanning tests", () => {
		const scans = ["packages/core/src/a.test.ts", "packages/agent/src/b.test.ts"];

		it("narrowed path: appends one serial run of the scanners, never --changed", () => {
			const plan = buildTestExecutionPlan(["packages/web"], {
				isFull: false,
				platform: "linux",
				sourceScanTests: scans,
			});
			expect(plan).toHaveLength(2);
			expect(plan[1]).toEqual({
				dirs: scans,
				args: [
					"bun",
					"--no-orphans",
					"test",
					"./packages/core/src/a.test.ts",
					"./packages/agent/src/b.test.ts",
					"--timeout=15000",
					...ignore,
				],
			});
		});

		it("narrowed path: runs the scanners even when no dir is selected", () => {
			const plan = buildTestExecutionPlan([], {
				isFull: false,
				platform: "win32",
				sourceScanTests: scans,
			});
			expect(plan).toHaveLength(1);
			expect(plan[0].args).toContain("--timeout=30000");
			expect(plan[0].args).not.toContain("--changed=HEAD");
		});

		it("full path: adds nothing, every test already runs", () => {
			const full = ["packages/agent", "packages/core"];
			expect(
				buildTestExecutionPlan(full, { isFull: true, platform: "linux", sourceScanTests: scans }),
			).toEqual(buildTestExecutionPlan(full, { isFull: true, platform: "linux" }));
		});
	});
});

describe("test-affected: source-scanning tests", () => {
	it("parses a bare marker as scanning the test's own package", () => {
		expect(
			parseSourceScanMarker("packages/core/src/x.test.ts", "// @scans-sources\nimport x;"),
		).toEqual({ file: "packages/core/src/x.test.ts", scans: ["packages/core"] });
	});

	it("adds the packages named after the marker to the test's own package", () => {
		expect(
			parseSourceScanMarker(
				"packages/agent/src/x.test.ts",
				"/** @scans-sources packages/cli packages/web */",
			),
		).toEqual({
			file: "packages/agent/src/x.test.ts",
			scans: ["packages/agent", "packages/cli", "packages/web"],
		});
	});

	it("parses * as scanning every package", () => {
		expect(parseSourceScanMarker("packages/core/src/x.test.ts", "// @scans-sources *")).toEqual({
			file: "packages/core/src/x.test.ts",
			scans: "all",
		});
	});

	it("returns null without a marker", () => {
		expect(parseSourceScanMarker("packages/core/src/x.test.ts", "readFileSync(f)")).toBeNull();
	});

	it("selects a scanner when any package it scans is affected", () => {
		const tests = [
			{ file: "packages/core/src/a.test.ts", scans: ["packages/core"] },
			{ file: "packages/agent/src/b.test.ts", scans: ["packages/agent", "packages/cli"] },
			{ file: "packages/core/src/c.test.ts", scans: "all" as const },
		];
		expect(selectSourceScanTests(tests, new Set(["packages/cli"]))).toEqual([
			"packages/agent/src/b.test.ts",
			"packages/core/src/c.test.ts",
		]);
		expect(selectSourceScanTests(tests, new Set())).toEqual([]);
	});

	it("finds the marked tests in the real repo, including the repository raw-read guard", () => {
		const root = resolve(import.meta.dir, "..", "..");
		const files = findSourceScanTests(root).map((t) => t.file);
		// Each of these reads package sources from disk instead of importing
		// them, so `--changed` can never select it. Dropping the marker from any
		// of them reopens the gap that let 89e1cb85 pass the gate.
		for (const file of [
			"packages/agent/src/__tests__/bound-reference-drift.test.ts",
			"packages/agent/src/__tests__/bundled-skills-sync.test.ts",
			"packages/agent/src/tools/__tests__/yard-recipe.test.ts",
			"packages/client/src/__tests__/browser-bundle.test.ts",
			"packages/core/src/__tests__/config-keys.test.ts",
			"packages/core/src/__tests__/insert-message.test.ts",
			"packages/core/src/repositories/__tests__/query-builder-coverage.test.ts",
			"packages/less/src/tui/theme-literals.test.ts",
			"packages/shared/src/__tests__/build-info.test.ts",
			"packages/web/src/client/__tests__/lib/ws-event-parity.test.ts",
		]) {
			expect(files).toContain(file);
		}
		const known = new Set(buildWorkspaceGraph(root).deps.keys());
		for (const test of findSourceScanTests(root)) {
			if (test.scans === "all") continue;
			for (const dir of test.scans) expect(known.has(dir)).toBe(true);
		}
	});
});
