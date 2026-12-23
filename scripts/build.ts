#!/usr/bin/env bun
// Build script for Bound
// Builds web assets (with embedded SPA) and compiles all binaries.
//
// All binaries are compiled programmatically via `Bun.build` (not the CLI)
// because every binary that imports `@opentelemetry/exporter-trace-otlp-http`
// (transitively via `@bound/shared`'s telemetry init) needs the
// `otel-esnext-resolver` plugin, and `bun build --compile` does not accept
// plugin config.

import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { BunPlugin } from "bun";
import { patchMxcBwrapProbePlugin } from "./mxc-bwrap-probe-plugin";
import { assertProductionReactBundle, PRODUCTION_DEFINE } from "./production-bundle";

export function buildLowboxHelperCommand(bunExecutable = process.execPath): {
	command: string;
	args: string[];
} {
	return { command: bunExecutable, args: ["run", "scripts/build-lowbox-helper.ts"] };
}

/**
 * Many @opentelemetry packages lack an `exports` field and only declare
 * top-level `main`/`module`/`esnext` fields. Bun picks `module` (build/esm/)
 * which is ES5-downcompiled and uses `__extends` + `_super.call(this)`. When
 * the parent class comes from a package that DOES have `exports` (resolved to
 * a native ES `class` via the `esnext` condition), calling it without `new`
 * throws:
 *
 *   "Cannot call a class constructor OTLPExporterBase without |new|"
 *
 * Fix: when loading any file from an otel `build/esm/` directory, substitute
 * the contents from the equivalent `build/esnext/` file which uses native
 * class syntax throughout. Required by every binary that initializes OTel
 * (see `initTelemetry` in `@bound/shared`).
 */
function otelEsnextResolverPlugin(): BunPlugin {
	return {
		name: "otel-esnext-resolver",
		setup(build) {
			build.onLoad({ filter: /@opentelemetry\/[^/]+\/build\/esm\// }, (args) => {
				const esnextPath = args.path.replace("/build/esm/", "/build/esnext/");
				if (existsSync(esnextPath)) {
					return {
						contents: readFileSync(esnextPath, "utf8"),
						loader: "js",
					};
				}
			});
		},
	};
}

/**
 * Stub out `node-pty` so the bare `import pty from 'node-pty'` in
 * `@microsoft/mxc-sdk` resolves to a no-op module instead of the real one.
 *
 * Why this is necessary: the mxc SDK imports node-pty at module top level
 * (sandbox.js:3, state-aware.js:3). node-pty's index.js, at module-eval,
 * loads its native addon via `loadNativeModule('pty')` (lib/utils.js), which
 * does a DYNAMIC, string-concatenated `require("prebuilds/<plat>-<arch>/pty.node")`.
 * `bun build --compile` only embeds `.node` files it can resolve statically,
 * so that concatenated path is invisible to it and `pty.node` never rides into
 * the binary. At runtime the require resolves against `/$bunfs/root/` and
 * throws `Failed to load native module: pty.node` — crashing boundless at
 * startup, before any `usePty:false` runtime decision can route around it.
 *
 * Why a stub is correct (not a workaround): boundless ALWAYS spawns sandboxed
 * commands via child_process (`spawnSandboxFromConfig(config, { usePty: false })`
 * in packages/less/src/tools/sandbox.ts), so the PTY path is never taken — the
 * SDK only dereferences `pty.spawn` inside the PTY function, never at
 * module-eval. node-pty is pure dead weight in the binary; it only needs to not
 * crash on import. node-pty is reachable solely via mxc-sdk (`bun pm why`
 * confirms the single chain), so nothing else in boundless is affected. The
 * stub's `spawn` throws loudly if the PTY path is ever taken.
 */
function stubNodePtyPlugin(): BunPlugin {
	return {
		name: "stub-node-pty",
		setup(build) {
			build.onResolve({ filter: /^node-pty$/ }, () => ({
				path: "node-pty",
				namespace: "stub-node-pty",
			}));
			build.onLoad({ filter: /.*/, namespace: "stub-node-pty" }, () => ({
				contents: `
const unavailable = () => {
	throw new Error(
		"node-pty is stubbed in the boundless binary; PTY-mode sandbox spawning is unavailable. The mxc filesystem sandbox spawns via child_process (usePty:false).",
	);
};
export const spawn = unavailable;
export default { spawn: unavailable };
`,
				loader: "js",
			}));
		},
	};
}

/**
 * Patch koffi's bundled loader so it resolves its native `.node` from
 * `$MXC_FFI_DIR` first. koffi (pulled in transitively by `@microsoft/mxc-sdk`'s
 * v1 FFI path) resolves its prebuilt addon via `createRequire` over a
 * string-concatenated path (`${import.meta.dirname}/../../../@koromix/koffi-…`
 * and `resourcesPath`-rooted fallbacks). In a `bun build --compile` binary
 * `import.meta.dirname` is `/$bunfs/root` and `resourcesPath` is undefined, so
 * every candidate misses and koffi throws "Cannot find the native Koffi
 * module" — the same class of failure node-pty's `pty.node` hits.
 *
 * `scripts/build-mxc-runtime.ts` stages `koffi.node` alongside `libmxc_ffi.*`,
 * `ensureMxcRuntime` materializes both to `$MXC_FFI_DIR`, and this plugin
 * prepends `$MXC_FFI_DIR/koffi.node` to koffi's candidate list so the
 * materialized addon loads. The injection is additive: a non-compiled run with
 * `MXC_FFI_DIR` unset keeps koffi's normal node_modules resolution. The anchor
 * (`let names = [`) is asserted present so a koffi loader-shape change fails the
 * build loudly instead of silently shipping an unloadable binary.
 */
function patchKoffiLoaderPlugin(): BunPlugin {
	return {
		name: "patch-koffi-loader",
		setup(build) {
			build.onLoad({ filter: /koffi[\\/]src[\\/]koffi[\\/]index\.js$/ }, async (args) => {
				const source = readFileSync(args.path, "utf8");
				const anchor = "let names = [";
				if (!source.includes(anchor)) {
					throw new Error(
						"patch-koffi-loader: koffi loader shape changed (no `let names = [` anchor in src/koffi/index.js). The compiled boundless would ship without a loadable koffi addon. Re-verify the koffi version and update patchKoffiLoaderPlugin.",
					);
				}
				const patched = source.replace(
					anchor,
					`let names = [...(process.env.MXC_FFI_DIR ? [process.env.MXC_FFI_DIR + "/koffi.node"] : []),`,
				);
				return { contents: patched, loader: "js" };
			});
		},
	};
}

/**
 * Stub out `react-devtools-core` (ink@5's optional peer, never installed).
 * See stubReactDevtoolsPlugin for why the boundless compile needs it.
 */
function stubReactDevtoolsPlugin(): BunPlugin {
	return {
		name: "stub-react-devtools",
		setup(build) {
			build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
				path: "react-devtools-core",
				namespace: "stub-react-devtools",
			}));
			build.onLoad({ filter: /.*/, namespace: "stub-react-devtools" }, () => ({
				contents: `
const unavailable = () => {
	throw new Error(
		"react-devtools-core is stubbed in the boundless binary; DEV-mode ink devtools integration is unavailable.",
	);
};
export const connectToDevtools = unavailable;
export const initSocket = unavailable;
export default { connectToDevtools, initSocket };
`,
				loader: "js",
			}));
		},
	};
}

interface CompileBinaryOptions {
	/**
	 * Stub out `node-pty`. Only `boundless` imports it (transitively via
	 * `@microsoft/mxc-sdk`), and its native addon can't ride into a
	 * `bun build --compile` binary — see `stubNodePtyPlugin`.
	 */
	stubNodePty?: boolean;
	/**
	 * Patch koffi's loader to resolve its native `.node` from `$MXC_FFI_DIR`.
	 * Only `boundless` needs it (koffi arrives via `@microsoft/mxc-sdk`'s v1 FFI
	 * path) — see `patchKoffiLoaderPlugin`.
	 */
	patchKoffiLoader?: boolean;
	/**
	 * Stub out `react-devtools-core` (ink's optional peer, never installed).
	 * Only `boundless` bundles ink — see stubReactDevtoolsPlugin.
	 */
	stubReactDevtools?: boolean;
	/**
	 * Extra entrypoints bundled into the binary's embedded filesystem, such as a
	 * `Worker` entry. Setting any pins `root` to the repository root, so each one
	 * lands at `/$bunfs/root/<repo-relative path>` and the binary loads it with
	 * `new Worker("./<repo-relative path>")` (see `QUERY_WORKER_ENTRY`).
	 */
	extraEntrypoints?: string[];
}

/** The `query` tool's worker entry (#713), bundled into every binary that runs agent tools. */
const QUERY_WORKER_ENTRYPOINT = "packages/agent/src/tools/query-worker.ts";

/**
 * Flatten a Bun.build failure into printable text. AggregateError.message is
 * just "Bundle failed"; the per-module ResolveMessage/BuildMessage details live
 * on .errors and are the only place the actual cause (e.g. an unresolvable
 * optional peer) appears.
 */
function formatBuildError(error: unknown): string {
	if (error instanceof AggregateError) {
		return error.errors.map((e) => (e instanceof Error ? e.message : String(e))).join("\n");
	}
	return error instanceof Error ? error.message : String(error);
}

async function compileBinary(
	entrypoint: string,
	outfile: string,
	options: CompileBinaryOptions = {},
): Promise<void> {
	const plugins: BunPlugin[] = [otelEsnextResolverPlugin()];
	if (options.stubNodePty) {
		plugins.push(stubNodePtyPlugin());
	}
	if (options.patchKoffiLoader) {
		// Both patches serve the mxc sandbox in a compiled binary: koffi has to find
		// its addon, and the Linux bwrap probe has to run without the SDK's
		// on-disk worker scripts.
		plugins.push(patchKoffiLoaderPlugin());
		plugins.push(patchMxcBwrapProbePlugin());
	}
	if (options.stubReactDevtools) {
		plugins.push(stubReactDevtoolsPlugin());
	}

	const extra = options.extraEntrypoints ?? [];
	const result = await Bun.build({
		entrypoints: [resolve(entrypoint), ...extra.map((path) => resolve(path))],
		...(extra.length > 0 ? { root: resolve(".") } : {}),
		compile: {
			target: `bun-${process.platform}-${process.arch}` as `bun-${string}-${string}`,
			outfile,
			// Disable Bun's native .env / bunfig.toml autoloading: when a compiled
			// binary runs under a service account (e.g. NT SERVICE\Bound on Windows)
			// whose working directory contains a user-private .env, Bun's pre-JS
			// loader exits 1 with no output on EACCES. `bound.ts` loads .env
			// explicitly for non-supervised runs and tolerates unreadable files.
			autoloadDotenv: false,
			autoloadBunfig: false,
		},
		// Force @opentelemetry packages to resolve their "esnext" exports condition.
		// This handles packages that have an `exports` map with an "esnext" entry
		// (e.g., @opentelemetry/otlp-exporter-base).
		conditions: ["esnext"],
		// Bytecode skips per-start parse/compile; it defaults output to CJS, so force
		// ESM: the bound/boundctl entrypoints use top-level await, which CJS forbids.
		format: "esm",
		bytecode: true,
		// Compiled binaries run production React/scheduler/ink builds (#660):
		// NODE_ENV branches in their CJS entry points fold to the production
		// requires, so the development reconciler and ink's DEV-only
		// react-devtools path are dead code. Source runs stay in development.
		define: PRODUCTION_DEFINE,
		plugins,
	});

	if (!result.success) {
		const logs = result.logs.map((l) => String(l)).join("\n");
		// Also dump each log object — Bun's BuildMessage stringifies to a
		// short summary, but the .message / .position fields have the
		// detail we need when the plugin throws.
		for (const l of result.logs) console.error(l);
		throw new Error(`build failed for ${outfile}:\n${logs}`);
	}

	// On macOS, re-sign with a plain adhoc signature. Bun's linker emits an
	// `adhoc, linker-signed` signature (CodeDirectory flags 0x20002), and on
	// macOS 26+ AMFI's lazy page-by-page validation will SIGKILL processes
	// launched from a freshly-copied linker-signed binary when the kernel
	// page cache holds pages from an older instance at the same path.
	// Symptom is a bare `[1] <pid> killed boundless ...` with no other output;
	// the crash report under ~/Library/Logs/DiagnosticReports/ shows
	// `SIGKILL (Code Signature Invalid)` with `Taskgated Invalid Signature`.
	// Re-signing with `codesign --force --sign -` produces a non-linker-signed
	// adhoc signature (flags 0x2) that is robust against this race.
	if (process.platform === "darwin") {
		try {
			execSync(`codesign --force --sign - ${JSON.stringify(outfile)}`, {
				stdio: ["ignore", "ignore", "pipe"],
			});
		} catch (e) {
			throw new Error(
				`codesign --force --sign - failed for ${outfile}: ${e instanceof Error ? e.message : e}`,
			);
		}
	}
}

async function build() {
	console.log("Building Bound...\n");

	// Preflight: reconcile node_modules with the committed lockfile before we
	// compile anything. `bun run build` does NOT install dependencies, so a
	// lockfile that moved (a branch switch, a pull, a dependency bump) without a
	// follow-up `bun install` leaves node_modules stale, and the compiled binary
	// silently bundles the OLD dependency. This bit us once: a boundless build
	// picked up an older @microsoft/mxc-sdk than the lockfile pinned and shipped a
	// binary whose sandbox identity path was wired against the wrong SDK shape.
	// `--frozen-lockfile` relinks node_modules to the lockfile WITHOUT rewriting
	// it (fixing exactly that drift) and errors only if package.json and the
	// lockfile genuinely disagree.
	//
	// Failure handling is environment-aware. Under CI, deps must be clean, so any
	// failure is fatal. Elsewhere we degrade to a loud warning: `bun install`
	// writes to its global cache (~/.bun/install/cache), which sits outside the
	// working dir, so a build run inside a filesystem sandbox (e.g. boundless)
	// will hit a tempdir PermissionDenied that is not lockfile drift — and a
	// constrained shell should still be able to build.
	console.log("Preflight: reconciling dependencies with the lockfile...");
	try {
		execSync("bun install --frozen-lockfile", { stdio: "inherit" });
	} catch {
		if (process.env.CI) {
			console.error(
				"Dependency check failed under CI: node_modules could not be reconciled " +
					"with the lockfile. Resolve lockfile drift (`bun install`) before building.",
			);
			process.exit(1);
		}
		console.warn(
			"WARNING: could not reconcile dependencies with the lockfile " +
				"(`bun install --frozen-lockfile` failed). If this build is NOT sandboxed, run " +
				"`bun install` and check for lockfile drift — the binary may bundle stale deps.",
		);
	}

	// Step 0: Generate build metadata (release version, commit hash, timestamp).
	// Non-fatal for local builds, but a release build (BOUND_RELEASE_VERSION set)
	// must fail rather than ship binaries that report `dev` from --version.
	console.log("0. Generating build metadata...");
	try {
		execSync("bun run scripts/generate-build-info.ts", { stdio: "inherit" });
	} catch {
		if (process.env.BOUND_RELEASE_VERSION) {
			console.error("Failed to generate build info for release build (BOUND_RELEASE_VERSION set)");
			process.exit(1);
		}
		console.warn("Warning: Failed to generate build info (non-fatal)");
	}

	// Step 0b: Embed bundled skills (skill-authoring, bound-reference, …) so the
	// compiled binary can seed them with no FS access at runtime.
	console.log("0b. Embedding bundled skills...");
	try {
		execSync("bun run scripts/embed-bundled-skills.ts", { stdio: "inherit" });
	} catch {
		console.error("Failed to embed bundled skills");
		process.exit(1);
	}

	// Step 1: Build web assets + embed for binary
	console.log("1. Building web UI...");
	try {
		execSync("cd packages/web && bun run build", { stdio: "inherit" });
	} catch {
		console.error("Failed to build web assets");
		process.exit(1);
	}

	// Step 2b: The Windows lowbox helper is built before the boundless compile
	// (step 4b) so `packages/less/src/_lowbox/embedded.ts` exists and the helper
	// is embedded into the binary; it also lands in dist/ beside boundless.exe.
	// Non-Windows builds skip it.

	// Step 2c: Stage mxc for the remaining macOS/Linux sandbox paths.
	console.log("\n2c. Preparing mxc sandbox runtime...");
	try {
		execSync("bun run scripts/build-mxc-runtime.ts", { stdio: "inherit" });
	} catch {
		console.warn("mxc runtime staging failed; mxc filesystem sandbox will be unavailable.");
	}

	// Step 2d: Build the Windows SCM host BEFORE bound so the compile embeds it via
	// packages/cli/src/_service/embedded.ts; dist/bound-service.exe lands beside bound.exe.
	if (process.platform === "win32") {
		console.log("\n2d. Building Windows service host for embedding...");
		try {
			execSync("bun run scripts/build-service-helper.ts", { stdio: "inherit" });
		} catch (e) {
			console.error("Windows service host build failed:", formatBuildError(e));
			if (process.env.CI) process.exit(1);
		}
	}

	// Step 3: Compile bound (main agent binary).
	console.log("\n3. Compiling bound binary...");
	try {
		await compileBinary("packages/cli/src/bound.ts", "dist/bound", {
			extraEntrypoints: [QUERY_WORKER_ENTRYPOINT],
		});
	} catch (e) {
		console.error("bound compilation failed:", formatBuildError(e));
		if (process.env.CI) process.exit(1);
		console.log("Use 'bun packages/cli/src/bound.ts' to run directly");
	}

	// Step 3b: Compile an isolated native-addon probe for release-image smoke tests.
	// It imports and exercises the same parser runtime and grammars without expanding
	// the application parser API or relying on a runtime node_modules tree.
	console.log("\n3b. Compiling Tree-sitter native probe...");
	await compileBinary("scripts/tree-sitter-native-probe.ts", "dist/tree-sitter-native-probe");

	// Step 3c: Compile an isolated mxc sandbox probe for release-image smoke tests.
	// It drives checkSandboxAvailable() + a write-allowed/write-denied command
	// through the real spawnSandboxed() path, proving koffi and the embedded
	// libmxc_ffi both load and the sandbox enforces from a node_modules-free
	// binary. Uses the same node-pty stub and koffi loader patch as boundless.
	// Skipped on Windows, which never uses mxc.
	if (process.platform !== "win32") {
		console.log("\n3c. Compiling mxc sandbox probe...");
		await compileBinary("scripts/mxc-sandbox-probe.ts", "dist/mxc-sandbox-probe", {
			stubNodePty: true,
			patchKoffiLoader: true,
		});
	}

	// Step 3d: Compile an isolated unkernel executor probe on every target (the
	// executor gates only on WebAssembly JSPI; the guest CPU is emulated). It
	// boots the embedded unkernel.wasm (kernel + bundled base initramfs) through
	// createUnkernelExecutor() and checks the ClusterFs round trip, default-deny
	// network, and watchdog teardown from a node_modules-free binary. Bun.compile
	// appends ".exe" on Windows.
	console.log("\n3d. Compiling unkernel executor probe...");
	await compileBinary("scripts/unkernel-sandbox-probe.ts", "dist/unkernel-sandbox-probe");

	// Step 3e: Compile the query worker probe (#713). It loads the bundled
	// query-worker entry from the binary's embedded filesystem and checks a read,
	// read-only enforcement, timer latency during a long scan, and replacement of
	// an over-budget worker.
	console.log("\n3e. Compiling query worker probe...");
	await compileBinary("scripts/query-worker-probe.ts", "dist/query-worker-probe", {
		extraEntrypoints: [QUERY_WORKER_ENTRYPOINT],
	});

	// Step 4: Compile boundctl (management CLI)
	console.log("\n4. Compiling boundctl binary...");
	try {
		await compileBinary("packages/cli/src/boundctl.ts", "dist/boundctl");
	} catch (e) {
		console.error("boundctl compilation failed:", formatBuildError(e));
		if (process.env.CI) process.exit(1);
		console.log("Use 'bun packages/cli/src/boundctl.ts' to run directly");
	}

	// Step 4b: Build the Windows lowbox helper BEFORE boundless so the compile
	// embeds it via packages/less/src/_lowbox/embedded.ts. Also materializes
	// dist/bound-lowbox.exe beside the binary for the CI oracle.
	if (process.platform === "win32") {
		console.log("\n4b. Building Windows lowbox helper for embedding...");
		const invocation = buildLowboxHelperCommand();
		try {
			execFileSync(invocation.command, invocation.args, { stdio: "inherit" });
		} catch (error) {
			console.error(
				"Windows lowbox helper build failed:",
				error instanceof Error ? error.message : error,
			);
			process.exit(1);
		}
	}

	// Step 5: Compile boundless (terminal client)
	console.log("\n5. Compiling boundless binary...");
	try {
		await compileBinary("packages/less/src/boundless.tsx", "dist/boundless", {
			stubNodePty: true,
			stubReactDevtools: true,
			patchKoffiLoader: true,
		});
		assertProductionReactBundle(
			process.platform === "win32" ? "dist/boundless.exe" : "dist/boundless",
		);
	} catch (e) {
		console.error("boundless compilation failed:", formatBuildError(e));
		if (process.env.CI) process.exit(1);
		console.log("Use 'bun packages/less/src/boundless.tsx' to run directly");
	}

	// Summary
	console.log("\n--- Build summary ---");
	// Bun.compile appends ".exe" on Windows, so the summary check must
	// look for the platform-correct file name.
	const binaryExt = process.platform === "win32" ? ".exe" : "";
	for (const binary of [
		"dist/bound",
		"dist/boundctl",
		"dist/boundless",
		"dist/tree-sitter-native-probe",
		"dist/query-worker-probe",
	]) {
		const binaryPath = binary + binaryExt;
		if (existsSync(binaryPath)) {
			const sizeMB = (statSync(binaryPath).size / (1024 * 1024)).toFixed(2);
			console.log(`  ${binaryPath} (${sizeMB} MB)`);
		} else {
			console.log(`  ${binary} (not built)`);
		}
	}
}

build().catch((error) => {
	console.error("Build failed:", error);
	process.exit(1);
});
