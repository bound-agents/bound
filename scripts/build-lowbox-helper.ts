import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export interface CompilerCandidate {
	command: string;
	argsPrefix: string[];
	env?: Record<string, string>;
}

interface CompilerDiscoveryOptions {
	platform: NodeJS.Platform;
	env: Record<string, string | undefined>;
	visualStudioRoots?: string[];
	windowsKitsRoot?: string;
}

function existingVisualStudioRoots(env: Record<string, string | undefined>): string[] {
	const base = join(env.ProgramFiles ?? "C:\\Program Files", "Microsoft Visual Studio");
	if (!existsSync(base)) return [];
	const roots: string[] = [];
	for (const year of readdirSync(base, { withFileTypes: true })) {
		if (!year.isDirectory()) continue;
		const yearRoot = join(base, year.name);
		for (const edition of readdirSync(yearRoot, { withFileTypes: true })) {
			if (edition.isDirectory()) roots.push(join(yearRoot, edition.name));
		}
	}
	return roots;
}

export function compilerCandidates(options: CompilerDiscoveryOptions): CompilerCandidate[] {
	const candidates: CompilerCandidate[] = [{ command: "cl.exe", argsPrefix: [] }];
	if (options.platform === "win32") {
		for (const root of options.visualStudioRoots ?? existingVisualStudioRoots(options.env)) {
			const toolsets = join(root, "VC", "Tools", "MSVC");
			if (!existsSync(toolsets)) continue;
			for (const version of readdirSync(toolsets, { withFileTypes: true })) {
				if (!version.isDirectory()) continue;
				const executable = join(toolsets, version.name, "bin", "Hostx64", "x64", "cl.exe");
				if (!existsSync(executable)) continue;
				const windowsKits =
					options.windowsKitsRoot ??
					join(options.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10");
				const includeRoot = join(windowsKits, "Include");
				const libRoot = join(windowsKits, "Lib");
				if (!existsSync(includeRoot) || !existsSync(libRoot)) continue;
				const sdkVersion = readdirSync(includeRoot, { withFileTypes: true })
					.filter((entry) => entry.isDirectory() && existsSync(join(libRoot, entry.name)))
					.map((entry) => entry.name)
					.sort()
					.at(-1);
				if (!sdkVersion) continue;
				const msvcRoot = join(toolsets, version.name);
				candidates.push({
					command: executable,
					argsPrefix: [],
					env: {
						INCLUDE: [
							join(msvcRoot, "include"),
							join(includeRoot, sdkVersion, "ucrt"),
							join(includeRoot, sdkVersion, "um"),
							join(includeRoot, sdkVersion, "shared"),
						].join(";"),
						LIB: [
							join(msvcRoot, "lib", "x64"),
							join(libRoot, sdkVersion, "ucrt", "x64"),
							join(libRoot, sdkVersion, "um", "x64"),
						].join(";"),
					},
				});
			}
		}
	}
	// Try clang-cl after Visual Studio's cl.exe: standalone LLVM on PATH is often
	// older than the installed MSVC STL's minimum Clang version, so probing it
	// first produces spurious STL1000 compile errors before falling back to MSVC.
	candidates.push({ command: "clang-cl.exe", argsPrefix: [] });
	return candidates;
}

export interface CompilerRunResult {
	status: number | null;
	stdout?: string | null;
	stderr?: string | null;
	error?: Error;
}

export interface CompileWithCandidatesOptions {
	targetLabel: string;
	args: string[];
	cwd: string;
	candidates?: CompilerCandidate[];
	env?: Record<string, string | undefined>;
	run?: (
		command: string,
		args: string[],
		options: { cwd: string; env: Record<string, string | undefined> },
	) => CompilerRunResult;
	writeStdout?: (text: string) => void;
	writeStderr?: (text: string) => void;
}

function defaultCompilerRunner(
	command: string,
	args: string[],
	options: { cwd: string; env: Record<string, string | undefined> },
): CompilerRunResult {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: options.env,
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		error: result.error,
	};
}

/**
 * Compile with the first succeeding candidate compiler, buffering failed
 * candidates' output so fallback errors do not pollute the terminal unless
 * every candidate fails.
 */
export function compileWithCandidates(options: CompileWithCandidatesOptions): void {
	const baseEnv = options.env ?? process.env;
	const candidates =
		options.candidates ?? compilerCandidates({ platform: process.platform, env: baseEnv });
	const run = options.run ?? defaultCompilerRunner;
	const writeStdout = options.writeStdout ?? ((text: string) => process.stdout.write(text));
	const writeStderr = options.writeStderr ?? ((text: string) => process.stderr.write(text));

	const failures: Array<{
		command: string;
		enoent: boolean;
		summary: string;
	}> = [];

	for (const candidate of candidates) {
		const result = run(candidate.command, [...candidate.argsPrefix, ...options.args], {
			cwd: options.cwd,
			env: { ...baseEnv, ...candidate.env },
		});
		if (!result.error && result.status === 0) {
			if (result.stdout) writeStdout(result.stdout);
			if (result.stderr) writeStderr(result.stderr);
			return;
		}
		const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
		const output = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join("\n");
		const reason = result.error
			? String(result.error)
			: `exited with status ${String(result.status)}`;
		failures.push({
			command: candidate.command,
			enoent: code === "ENOENT",
			summary: output
				? `${candidate.command} (${reason}):\n${output}`
				: `${candidate.command}: ${reason}`,
		});
	}

	const meaningful = failures.filter((failure) => !failure.enoent);
	const reported = meaningful.length > 0 ? meaningful : failures;
	const detail =
		reported.length > 0 ? reported.map((failure) => failure.summary).join("\n") : "no candidates";
	throw new Error(
		`No supported Windows C++ compiler could build ${options.targetLabel}: ${detail}`,
	);
}

const STAGE_DIR = join(import.meta.dir, "..", "packages", "less", "src", "_lowbox");

/**
 * Compile `bound-lowbox.exe` from `packages/less/src/native/bound-lowbox.cpp`
 * into `dist/bound-lowbox.exe`. Returns the output path, or null on non-Windows
 * hosts (nothing to build there). Throws when no compiler can be found.
 */
export function compileLowboxHelper(): string | null {
	const root = join(import.meta.dir, "..");
	const source = join(root, "packages", "less", "src", "native", "bound-lowbox.cpp");
	const outputDir = join(root, "dist");
	const output = join(outputDir, "bound-lowbox.exe");

	if (process.platform !== "win32") {
		console.log("[build-lowbox-helper] Skipping native Windows helper on non-Windows host.");
		return null;
	}
	if (!existsSync(source)) throw new Error(`Missing lowbox helper source: ${source}`);
	mkdirSync(outputDir, { recursive: true });

	const compilerArgs = [
		"/nologo",
		"/utf-8",
		"/std:c++17",
		"/EHsc",
		"/O2",
		source,
		`/Fe:${output}`,
		"userenv.lib",
		"advapi32.lib",
		"bcrypt.lib",
	];
	compileWithCandidates({
		targetLabel: "bound-lowbox.exe",
		args: compilerArgs,
		cwd: outputDir,
	});
	return output;
}

type StageRemovalDeps = {
	platform?: NodeJS.Platform;
	unlink?: (path: string) => void;
	sleep?: (ms: number) => void;
	attempts?: number;
};

/**
 * Remove one stale file from the lowbox stage dir.
 *
 * Windows CI observed `rmSync` failing with EFAULT while removing a staged
 * file; the cause was not established. `rmSync`'s own `maxRetries` does not
 * retry EFAULT, so that one failure killed the build. Files go through
 * `unlinkSync` and get a bounded linear-backoff retry on the contention codes
 * (EFAULT included on Windows): up to 8 unlink attempts with 7 sleeps of
 * 100 ms ÃÂ attempt, 2,800 ms in total. Once the budget is spent the last error
 * is rethrown, so a file that is genuinely stuck still fails the build.
 */
export function removeStagedFile(path: string, deps: StageRemovalDeps = {}): void {
	const platform = deps.platform ?? process.platform;
	const unlink = deps.unlink ?? unlinkSync;
	const sleep = deps.sleep ?? Bun.sleepSync;
	const attempts = deps.attempts ?? 8;
	const retryable = new Set(
		platform === "win32" ? ["EBUSY", "EPERM", "EACCES", "EFAULT"] : ["EBUSY"],
	);
	for (let attempt = 1; ; attempt++) {
		try {
			unlink(path);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			if (attempt >= attempts || !code || !retryable.has(code)) throw error;
			sleep(100 * attempt);
		}
	}
}

/**
 * Regenerate `packages/less/src/_lowbox/embedded.ts` Ã¢ÂÂ the importer
 * `bun build --compile` reads to embed the helper into the compiled boundless
 * (mirrors scripts/build-mxc-runtime.ts). With no staged helper (non-Windows,
 * or a Windows host with no compiler), the importer exports a null manifest so
 * the runtime loader cleanly no-ops. Every existing stage entry is removed
 * first so a stale helper from an earlier run can't leak into a build.
 */
export function writeEmbeddedLowboxModule(
	stagedExe: string | null,
	stageDir: string = STAGE_DIR,
	removalDeps: StageRemovalDeps = {},
): void {
	mkdirSync(stageDir, { recursive: true });
	for (const entry of readdirSync(stageDir, { withFileTypes: true })) {
		const path = join(stageDir, entry.name);
		if (entry.isDirectory()) rmSync(path, { recursive: true, force: true });
		else removeStagedFile(path, removalDeps);
	}
	const lines = [
		"// AUTO-GENERATED by scripts/build-lowbox-helper.ts Ã¢ÂÂ do not edit.",
		"// Staged Windows AppContainer lowbox helper, embedded into the compiled",
		'// boundless via `with { type: "file" }`. Regenerated on postinstall and build.',
		"",
	];
	let helperDecl = "export const LOWBOX_EMBEDDED_HELPER: { path: string } | null = null;";
	let hash = "none";
	if (stagedExe) {
		const stagedBin = join(stageDir, "bound-lowbox.exe.lowboxbin");
		copyFileSync(stagedExe, stagedBin);
		helperDecl =
			'import bin0 from "./bound-lowbox.exe.lowboxbin" with { type: "file" };\n\n' +
			"export const LOWBOX_EMBEDDED_HELPER: { path: string } | null = { path: bin0 };";
		hash = createHash("sha256").update(readFileSync(stagedBin)).digest("hex").slice(0, 16);
	}
	lines.push(helperDecl, "", `export const LOWBOX_HELPER_HASH = ${JSON.stringify(hash)};`, "");
	writeFileSync(join(stageDir, "embedded.ts"), lines.join("\n"));
}

function buildLowboxHelper(): void {
	const output =
		process.platform === "win32" && process.env.BOUND_WINDOWS_CI_RUNTIME === "restore"
			? join(import.meta.dir, "..", "dist", "bound-lowbox.exe")
			: compileLowboxHelper();
	if (output && !existsSync(output)) throw new Error(`Missing lowbox helper: ${output}`);

	// Regenerate the embedded importer on every platform so a stale staged
	// helper from a previous Windows checkout can't leak into a build.
	writeEmbeddedLowboxModule(output);

	if (!output) return;

	if (process.env.BOUND_LOWBOX_STAGE_BESIDE) {
		const destination = join(dirname(process.env.BOUND_LOWBOX_STAGE_BESIDE), "bound-lowbox.exe");
		if (destination !== output) copyFileSync(output, destination);
	}
	console.log(`[build-lowbox-helper] Built ${output} and staged it for embedding.`);
}

if (import.meta.main || import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const optional = process.argv.includes("--optional");
	try {
		buildLowboxHelper();
	} catch (error) {
		// Optional mode (postinstall): a host without a C++ toolchain still
		// installs cleanly with a null importer Ã¢ÂÂ the compiled binary falls back
		// to sibling/env resolution or the onUnavailable posture.
		if (!optional || process.env.BOUND_WINDOWS_CI_RUNTIME) throw error;
		console.warn(
			`[build-lowbox-helper] ${error instanceof Error ? error.message : String(error)} Ã¢ÂÂ continuing without an embedded helper.`,
		);
		writeEmbeddedLowboxModule(null);
	}
}
