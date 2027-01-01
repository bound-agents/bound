/// <reference path="./lowbox-embedded.d.ts" />
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { LOWBOX_EMBEDDED_HELPER, LOWBOX_HELPER_HASH } from "../_lowbox/embedded";
import {
	type CredentialBroker,
	protectedGitConfigPath,
	resolveAllowedHosts,
	startCredentialBroker,
} from "./git-credential-broker";
import { buildLowboxEnv } from "./git-credential-env";
import {
	computeGitProtectedPaths,
	prepareConfinedInstallCaches,
	type ResolvedSandboxConfig,
	type SandboxSpawnResult,
} from "./sandbox-policy";
import type { ResolvedShell } from "./shell";

class LowboxUnavailableError extends Error {
	readonly code = "LOWBOX_HELPER_UNAVAILABLE";

	constructor(message: string) {
		super(`LOWBOX_HELPER_UNAVAILABLE: ${message}`);
		this.name = "LowboxUnavailableError";
	}
}

export interface LowboxFailure {
	ok: false;
	code: string;
	operation: string;
	win32?: number;
	message: string;
}

let materializedHelperPath: string | null = null;
let missingGrantsWarned = false;

/**
 * Logs one warning per boundless session when the helper reports host grants
 * it could not add (unelevated NUL / MountPointManager device DACLs, or an
 * ancestor directory the user cannot WRITE_DAC). Git inside the lowbox fails
 * opaquely without them, so name what is missing and how to fix it. The helper
 * reports an ancestor once per granted path beneath it, so repeats are dropped
 * here: same category and same Windows path, keeping the first spelling.
 */
export function warnMissingGrantsOnce(
	missing: unknown,
	warn: (line: string) => void = (line) => console.error(line),
): boolean {
	if (missingGrantsWarned || !Array.isArray(missing) || missing.length === 0) return false;
	missingGrantsWarned = true;
	const unique = new Map<string, string>();
	for (const entry of missing.map(String)) {
		const key = normalizeKey(entry);
		if (!unique.has(key)) unique.set(key, entry);
	}
	warn(
		`[boundless] lowbox sandbox is missing host grants (${[...unique.values()].join(", ")}); git may fail inside the sandbox. Run \`boundless --setup-sandbox\` from an elevated terminal once.`,
	);
	return true;
}

/** Test seam: re-arm the once-per-session warning. */
export function resetMissingGrantsWarningForTest(): void {
	missingGrantsWarned = false;
}

/**
 * Write the embedded helper bytes (carried into the compiled boundless via
 * `with { type: "file" }`, mirroring the mxc runtime) out to a stable
 * per-content-hash path under `~/.bound/less/lowbox-runtime/` and return it.
 * In a dev / source run the importer is null (non-Windows) or points at the
 * on-disk staged file ÃÂ¢ÃÂÃÂ either way the caller treats a non-existent result as
 * "not bundled".
 */
export function materializeLowboxHelper(
	hash: string,
	embeddedPath: string,
	baseDir: string = join(homedir(), ".bound", "less", "lowbox-runtime"),
): string {
	const root = join(baseDir, hash);
	const dest = join(root, "bound-lowbox.exe");
	if (!existsSync(dest)) {
		mkdirSync(root, { recursive: true });
		writeFileSync(dest, readFileSync(embeddedPath));
		try {
			chmodSync(dest, 0o755);
		} catch {
			// Best effort; Windows ignores the mode anyway.
		}
	}
	return dest;
}

interface ResolveLowboxHelperOptions {
	platform?: NodeJS.Platform;
	executablePath?: string;
	helperPath?: string;
	/** Consult the helper embedded in this binary (default true). Tests disable it. */
	allowEmbedded?: boolean;
	/** Test seam: substitute the embedded helper descriptor (null = none bundled). */
	embeddedHelper?: { path: string } | null;
	/** Test seam: content hash used for the materialization directory. */
	embeddedHash?: string;
	/** Test seam: base directory for materialization. */
	materializeDir?: string;
}

export function resolveLowboxHelperPath(options: ResolveLowboxHelperOptions = {}): string {
	const platform = options.platform ?? process.platform;
	if (platform !== "win32") throw new LowboxUnavailableError(`unsupported platform ${platform}`);
	const sibling = join(dirname(options.executablePath ?? process.execPath), "bound-lowbox.exe");
	// Resolution order: explicit helperPath (tests, operator override) Ã¢ÂÂ
	// BOUND_LOWBOX_HELPER env (CI oracle contract) Ã¢ÂÂ helper embedded in this
	// binary, materialized under ~/.bound/less/lowbox-runtime/<hash>/ Ã¢ÂÂ sibling
	// of the running exe (dev / dist layout). Embedded wins over the sibling so
	// a stale ~/.local/bin/bound-lowbox.exe cannot shadow a fresh build.
	if ("helperPath" in options) {
		const explicit = options.helperPath ?? sibling;
		if (existsSync(explicit)) return explicit;
	} else if (process.env.BOUND_LOWBOX_HELPER && existsSync(process.env.BOUND_LOWBOX_HELPER)) {
		return process.env.BOUND_LOWBOX_HELPER;
	}
	if (options.allowEmbedded ?? true) {
		const embedded =
			options.embeddedHelper === undefined ? LOWBOX_EMBEDDED_HELPER : options.embeddedHelper;
		if (embedded) {
			if (!materializedHelperPath || !existsSync(materializedHelperPath)) {
				const materialized = materializeLowboxHelper(
					options.embeddedHash ?? LOWBOX_HELPER_HASH,
					embedded.path,
					...(options.materializeDir ? [options.materializeDir] : []),
				);
				materializedHelperPath = existsSync(materialized) ? materialized : null;
			}
			if (materializedHelperPath) return materializedHelperPath;
		}
	}
	if (!("helperPath" in options) && existsSync(sibling)) return sibling;
	throw new LowboxUnavailableError(
		`native helper not found at ${sibling} and no embedded helper is bundled`,
	);
}

/**
 * Reports whether Bound's native Windows AppContainer lowbox helper is
 * resolvable on this host, without importing `@microsoft/mxc-sdk`.
 */
export function checkLowboxAvailable(options: ResolveLowboxHelperOptions = {}): {
	supported: boolean;
	reason?: string;
} {
	try {
		resolveLowboxHelperPath(options);
		return { supported: true };
	} catch (err) {
		return { supported: false, reason: err instanceof Error ? err.message : String(err) };
	}
}

/** Test seam: forget the cached materialized helper path. */
export function resetMaterializedHelperForTest(): void {
	materializedHelperPath = null;
}

export function buildLowboxArgs(
	command: string,
	cwd: string,
	policyCwd: string,
	shell: ResolvedShell,
	cfg: ResolvedSandboxConfig,
	tempRoot: string,
	controlHandle: string,
	testNamespace?: string,
	readonlyRoots?: string[],
): string[] {
	// Test namespaces mint a fresh capability SID per run, so walking the host's
	// PATH toolchains there would restamp tens of thousands of files per test.
	const roots = filterDeniedReadonlyRoots(
		[
			...(readonlyRoots ??
				(testNamespace
					? []
					: [...defaultUserPathReadonlyRoots(), ...userToolchainReadonlyRoots()])),
			...(cfg.readPaths ?? []),
		].filter(
			(path, index, all) => all.findIndex((p) => normalizeKey(p) === normalizeKey(path)) === index,
		),
		cfg.denyRead ?? [],
	);
	return [
		"spawn",
		"--control-handle",
		controlHandle,
		"--cwd",
		cwd,
		"--shell",
		shell.command,
		"--shell-flag",
		shell.execFlag,
		"--command",
		command,
		"--network",
		cfg.network,
		...(testNamespace ? ["--test-namespace", testNamespace] : []),
		// Grant the policy cwd, the per-call spawn cwd, the temp root, and the
		// operator's writablePaths verbatim. Linked worktrees keep index/refs/logs
		// under an external gitdir/commondir, so those are granted too. The
		// config/hooks --git-protected DACLs below still apply after these grants.
		...[
			policyCwd,
			cwd,
			tempRoot,
			...(cfg.gitWorktreeMetadata
				? [cfg.gitWorktreeMetadata.gitdir, cfg.gitWorktreeMetadata.commondir]
				: []),
			...cfg.writablePaths,
		].flatMap((root) => ["--writable", root]),
		...computeGitProtectedPaths(policyCwd, "win32", cfg.gitWorktreeMetadata).flatMap((path) => [
			"--git-protected",
			path,
		]),
		// User-profile PATH entries (bun, cargo, npm globals, ÃÂ¢ÃÂÃÂ¦) are not readable by
		// AppContainers by default; grant them read/execute so tools resolve.
		...roots.flatMap((path) => ["--readonly", path]),
		// #489: the helper gives each existing deny-read target a protected DACL with every
		// app-package ACE stripped, applied after all grants so it overrides inherited ones.
		...lowboxDenyReadTargets(cfg.denyRead ?? []).flatMap((path) => ["--deny-read", path]),
		// PowerShell would otherwise load $PROFILE from Documents, which the
		// sandbox cannot read, and print an error before every command.
		...(isPowerShell(shell) ? ["--shell-arg", "-NoProfile"] : []),
	];
}

function isPowerShell(shell: ResolvedShell): boolean {
	return /(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(shell.command);
}

/** True when `key` equals `root` or sits beneath it (both {@link normalizeKey}ed). */
function keyWithin(key: string, root: string): boolean {
	return key === root || key.startsWith(`${root}\\`);
}

/**
 * Strict profile on Windows. An AppContainer reads nothing in the user profile
 * unless the helper stamps an ACE for it, so hiding a credential store means
 * never granting it: a readonly root that is, contains, or sits inside a
 * deny-read path is dropped from the grant list (the tool it carried stops
 * resolving rather than the credential leaking). Comparison is
 * case-insensitive and separator-agnostic, against both the lexical and the
 * resolved spelling of each side.
 */
export function filterDeniedReadonlyRoots(roots: string[], denyRead: readonly string[]): string[] {
	if (denyRead.length === 0) return roots;
	const denied = denyRead.flatMap((path) => [normalizeKey(path), normalizeKey(realOrSelf(path))]);
	return roots.filter((root) => {
		const keys = [normalizeKey(root), normalizeKey(realOrSelf(root))];
		return !keys.some((key) => denied.some((d) => keyWithin(key, d) || keyWithin(d, key)));
	});
}

/**
 * Existing deny-read targets, resolved through reparse points to their real
 * path (the helper refuses a reparse-point target) and deduplicated
 * case-insensitively. Missing paths are dropped: there is nothing to read.
 */
export function lowboxDenyReadTargets(denyRead: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const path of denyRead) {
		let real: string;
		try {
			real = realpathSync.native(path);
		} catch {
			continue;
		}
		const key = normalizeKey(real);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(real);
	}
	return out;
}

const BROAD_PROFILE_CHILDREN = [
	"appdata",
	"appdata\\local",
	"appdata\\roaming",
	"appdata\\locallow",
	"documents",
	"desktop",
	"downloads",
];

function normalizeKey(path: string): string {
	return path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function realOrSelf(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/**
 * Non-system directories on PATH (bun, cargo, npm globals, nvm-windows node,
 * hostedtoolcache, chocolatey shims). Each entry is resolved through
 * junctions/symlinks first, so `C:\Program Files\nodejs` pointing into
 * `%APPDATA%\nvm\vX` yields the real target. Small bin directories are also
 * scanned for file symlinks (`~\.bun\bin\bun.exe -> C:\hostedtoolcache\...`)
 * and the link targets' directories are included. Broad containers (drive
 * roots, the profile and its AppData/Documents/Desktop/Downloads children,
 * `\Users`, `\ProgramData`, `%LOCALAPPDATA%\bound`) and system trees
 * (SystemRoot, Program Files) are never returned.
 */
let defaultPathRootsCache: { key: string; roots: string[] } | undefined;

/** {@link userPathReadonlyRoots} for the current process env, memoized per PATH/profile. */
function defaultUserPathReadonlyRoots(): string[] {
	const pathValue = process.env.PATH ?? process.env.Path ?? "";
	const profile = process.env.USERPROFILE ?? homedir();
	const key = `${profile}\0${pathValue}`;
	if (defaultPathRootsCache?.key !== key) {
		defaultPathRootsCache = { key, roots: userPathReadonlyRoots(pathValue, profile) };
	}
	return defaultPathRootsCache.roots;
}

/**
 * Standard user-profile toolchain cache directories (#474) that exist on disk. Only the
 * cache/registry subdirectories are listed, never credential-bearing parents (`.cargo`,
 * `.gradle`, `.m2`, `.ssh`, `.aws`). Results pass through the same broad-container and
 * other-user rejection as {@link userPathReadonlyRoots}.
 */
export function userToolchainReadonlyRoots(
	profile: string = process.env.USERPROFILE ?? homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	if (!profile) return [];
	const local = env.LOCALAPPDATA ?? join(profile, "AppData", "Local");
	const roaming = env.APPDATA ?? join(profile, "AppData", "Roaming");
	const cargo = env.CARGO_HOME ?? join(profile, ".cargo");
	const gradle = env.GRADLE_USER_HOME ?? join(profile, ".gradle");
	const gopath = env.GOPATH ?? join(profile, "go");
	const candidates = [
		join(profile, ".nuget", "packages"),
		env.NUGET_PACKAGES,
		join(local, "NuGet", "v3-cache"),
		join(local, "NuGet", "plugins-cache"),
		join(profile, ".dotnet", "tools"),
		env.DOTNET_ROOT && normalizeKey(env.DOTNET_ROOT).startsWith(`${normalizeKey(profile)}\\`)
			? env.DOTNET_ROOT
			: undefined,
		join(cargo, "registry"),
		join(cargo, "git"),
		join(cargo, "bin"),
		env.RUSTUP_HOME ?? join(profile, ".rustup"),
		env.GOMODCACHE,
		join(gopath, "pkg"),
		join(profile, ".bun", "install", "cache"),
		env.NPM_CONFIG_CACHE ?? env.npm_config_cache,
		join(local, "npm-cache"),
		join(roaming, "npm-cache"),
		join(local, "pnpm"),
		join(local, "Yarn"),
		join(gradle, "caches"),
		join(gradle, "wrapper"),
		join(profile, ".m2", "repository"),
		join(local, "pip"),
		join(local, "uv"),
		join(profile, ".cache", "pip"),
		join(profile, ".cache", "uv"),
	].filter((path): path is string => typeof path === "string" && path.length > 0);
	const existing = candidates.filter((path) => {
		try {
			return statSync(path).isDirectory();
		} catch {
			return false;
		}
	});
	// Reuse PATH-root rejection: feed the candidates as a synthetic PATH. Link discovery inside
	// large cache dirs is skipped by SMALL_BIN_DIR_LIMIT.
	return userPathReadonlyRoots(existing.join(";"), profile, env);
}

const SMALL_BIN_DIR_LIMIT = 64;

export function userPathReadonlyRoots(
	pathValue: string = process.env.PATH ?? process.env.Path ?? "",
	profile: string = process.env.USERPROFILE ?? homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	if (!profile) return [];
	const base = normalizeKey(realOrSelf(profile));
	const drive = /^[a-z]:/.exec(base)?.[0] ?? "c:";
	const sysDrive = normalizeKey(env.SystemDrive ?? "c:");
	const systemRoots = [
		env.SystemRoot ?? `${drive}\\windows`,
		env.ProgramFiles ?? `${drive}\\program files`,
		env.ProgramW6432 ?? `${drive}\\program files`,
		env["ProgramFiles(x86)"] ?? `${drive}\\program files (x86)`,
		...[drive, sysDrive].flatMap((d) => [
			`${d}\\windows`,
			`${d}\\program files`,
			`${d}\\program files (x86)`,
		]),
	].map(normalizeKey);
	const usersRoots = [...new Set([`${drive}\\users`, `${sysDrive}\\users`])];
	const broad = new Set([
		base,
		...BROAD_PROFILE_CHILDREN.map((child) => `${base}\\${child}`),
		...[drive, sysDrive].flatMap((d) =>
			["users", "windows", "program files", "program files (x86)", "programdata"].map(
				(dir) => `${d}\\${dir}`,
			),
		),
		...systemRoots,
	]);
	const localAppData = env.LOCALAPPDATA ? normalizeKey(realOrSelf(env.LOCALAPPDATA)) : undefined;
	if (localAppData) broad.add(`${localAppData}\\bound`);
	// A redirected %APPDATA%/%LOCALAPPDATA% (folder redirection, roaming profile
	// on another volume) is just as broad as the in-profile default.
	for (const dir of [env.APPDATA, env.LOCALAPPDATA]) {
		if (dir) broad.add(normalizeKey(realOrSelf(dir)));
	}
	const rejected = (key: string) =>
		/^[a-z]:$/.test(key) ||
		broad.has(key) ||
		// Other users' profiles and Public: only this user's profile subtree is eligible.
		usersRoots.some(
			(root) => key === root || (key.startsWith(`${root}\\`) && !key.startsWith(`${base}\\`)),
		) ||
		systemRoots.some((root) => key === root || key.startsWith(`${root}\\`)) ||
		(localAppData !== undefined && key.startsWith(`${localAppData}\\bound\\`));
	const seen = new Set<string>();
	const out: string[] = [];
	const add = (real: string): boolean => {
		const key = normalizeKey(real);
		if (rejected(key) || seen.has(key)) return false;
		seen.add(key);
		out.push(real);
		return true;
	};
	for (const raw of pathValue.split(";")) {
		const entry = raw.trim().replace(/^"|"$/g, "");
		if (!entry || !existsSync(entry)) continue;
		const real = realOrSelf(entry).replace(/[\\/]+$/, "");
		if (!add(real)) continue;
		try {
			const entries = readdirSync(real, { withFileTypes: true });
			if (entries.length > SMALL_BIN_DIR_LIMIT) continue;
			for (const dirent of entries) {
				if (!dirent.isSymbolicLink()) continue;
				try {
					const target = realpathSync.native(join(real, dirent.name));
					const st = statSync(target);
					// A directory link grants the directory itself, never its parent.
					if (st.isDirectory()) add(target);
					else if (st.isFile()) add(dirname(target));
				} catch {
					// Dangling link: nothing to grant.
				}
			}
		} catch {
			// Unreadable PATH dir: keep the dir grant, skip link discovery.
		}
	}
	return out;
}

export function parseLowboxFailure(line: string): LowboxFailure | null {
	try {
		const value = JSON.parse(line) as Partial<LowboxFailure>;
		if (
			value.ok === false &&
			typeof value.code === "string" &&
			typeof value.operation === "string" &&
			typeof value.message === "string"
		) {
			return value as LowboxFailure;
		}
	} catch {
		// Native diagnostics remain ordinary stderr when they are not protocol JSON.
	}
	return null;
}

type SpawnLowboxOptions = {
	spawn?: typeof spawn;
	/** Test seam: allowed https credential hosts read from the pinned repo config file. */
	resolveCredentialHosts?: (configPath: string) => Promise<ReadonlySet<string>>;
	/** Test seam: start the host-side credential broker. */
	startBroker?: typeof startCredentialBroker;
	/** Receives each stale-authority diagnostic the helper reports before readiness (#779). */
	onStaleAuthority?: (description: string, diagnostic: LowboxStaleAuthority) => void;
};

/** Informational fd 3 report about a journal the helper skipped before continuing to spawn (#779). */
export interface LowboxStaleAuthority {
	code: string;
	operation: string;
	owner_pid: number;
	owner_created: string | null;
	owner_status: "alive" | "dead" | "unknown";
	watcher_pid: number;
	watcher_created: string | null;
	/** Absent from helpers older than the dead-owner-and-watcher reclaim (#779). */
	watcher_status: "alive" | "dead" | "unknown";
	/** LOWBOX_STALE_AUTHORITY_UNRECOVERED only: the step that failed and its Win32 error. */
	stage?: string;
	win32?: number;
}

function identityStatus(created: string | null, status: unknown): "alive" | "dead" | "unknown" {
	return created !== null && (status === "alive" || status === "dead") ? status : "unknown";
}

function exactFileTime(value: unknown): string | null {
	if (typeof value === "string" && /^\d+$/.test(value)) return value;
	// Older helpers sent numbers. Never display a rounded FILETIME as an exact identity.
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? String(value)
		: null;
}

export function parseStaleAuthorityDiagnostic(line: string): LowboxStaleAuthority | null {
	try {
		const value = JSON.parse(line) as Partial<LowboxStaleAuthority> & { ok?: unknown };
		if (
			value.ok === false &&
			typeof value.code === "string" &&
			value.code.startsWith("LOWBOX_STALE_AUTHORITY_") &&
			typeof value.operation === "string" &&
			typeof value.owner_pid === "number" &&
			typeof value.watcher_pid === "number"
		) {
			const ownerCreated = exactFileTime(value.owner_created);
			const watcherCreated = exactFileTime(value.watcher_created);
			return {
				code: value.code,
				operation: value.operation,
				owner_pid: value.owner_pid,
				owner_created: ownerCreated,
				owner_status: identityStatus(ownerCreated, value.owner_status),
				watcher_pid: value.watcher_pid,
				watcher_created: watcherCreated,
				watcher_status: identityStatus(watcherCreated, value.watcher_status),
				...(typeof value.stage === "string" ? { stage: value.stage } : {}),
				...(typeof value.win32 === "number" ? { win32: value.win32 } : {}),
			};
		}
	} catch {
		// Not protocol JSON.
	}
	return null;
}

function describeStaleAuthority(diagnostic: LowboxStaleAuthority): string {
	const {
		code,
		operation,
		owner_pid,
		owner_created,
		owner_status,
		watcher_pid,
		watcher_created,
		watcher_status,
	} = diagnostic;
	if (diagnostic.stage !== undefined) {
		return `${code}: journal ${operation} could not be ${diagnostic.stage === "read" ? "read" : "reclaimed"} (win32 ${diagnostic.win32 ?? "unknown"}; recorded owner PID ${owner_pid}, watcher PID ${watcher_pid}); this command runs under a fresh profile`;
	}
	const reason = {
		alive: "live sibling session",
		dead: "dead owner",
		unknown: "owner liveness unknown",
	}[owner_status];
	const watcher = {
		alive: "watcher alive",
		dead: "watcher dead",
		unknown: "watcher liveness unknown",
	}[watcher_status];
	return `${code}: journal ${operation} (recorded owner PID ${owner_pid}, creation ${owner_created ?? "unknown"}: ${reason}; recorded watcher PID ${watcher_pid}, creation ${watcher_created ?? "unknown"}: ${watcher})`;
}

const CREDENTIAL_HOSTS_TTL_MS = 10_000;
const credentialHostsCache = new Map<string, { at: number; hosts: Promise<ReadonlySet<string>> }>();

/** Allowed https remote hosts from `configPath`, cached briefly so back-to-back commands skip host git. */
function cachedCredentialHosts(configPath: string): Promise<ReadonlySet<string>> {
	const hit = credentialHostsCache.get(configPath);
	if (hit && Date.now() - hit.at < CREDENTIAL_HOSTS_TTL_MS) return hit.hosts;
	const hosts = resolveAllowedHosts(configPath).catch(() => new Set<string>());
	credentialHostsCache.set(configPath, { at: Date.now(), hosts });
	return hosts;
}

function isWindowsPowerShell51(shell: ResolvedShell): boolean {
	return /(^|[\\/])powershell(\.exe)?$/i.test(shell.command);
}

const POWERSHELL_STARTUP_PREFIX_CAP = 256;

// Windows PowerShell 5.1 inside the lowbox cannot query mapped network drives
// (WNetGetConnectionW ÃÂ¢ÃÂÃÂ ERROR_ACCESS_DENIED), so FileSystemProvider.InitializeDefaultDrives
// writes one startup error line to stderr even though the command succeeds (#359). Only the
// first stderr line is inspected; every later byte passes through untouched.
export function filterPowerShellStartupStderr(
	stream: ReadableStream<Uint8Array> | null,
): ReadableStream<Uint8Array> | null {
	if (!stream) return null;
	let pending: Uint8Array | null = new Uint8Array(0);
	const decide = (
		buffer: Uint8Array,
		controller: TransformStreamDefaultController<Uint8Array>,
		final: boolean,
	): boolean => {
		const newline = buffer.indexOf(0x0a);
		if (newline < 0 && buffer.length <= POWERSHELL_STARTUP_PREFIX_CAP && !final) return false;
		const lineEnd = newline < 0 ? buffer.length : newline + 1;
		const line = new TextDecoder().decode(buffer.subarray(0, lineEnd));
		const matches =
			newline >= 0 &&
			lineEnd <= POWERSHELL_STARTUP_PREFIX_CAP + 1 &&
			line.includes("InitializeDefaultDrives") &&
			line.includes("'FileSystem'");
		const rest = matches ? buffer.subarray(lineEnd) : buffer;
		if (rest.length > 0) controller.enqueue(rest);
		return true;
	};
	return stream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				if (!pending) {
					controller.enqueue(chunk);
					return;
				}
				const merged = new Uint8Array(pending.length + chunk.length);
				merged.set(pending);
				merged.set(chunk, pending.length);
				if (decide(merged, controller, false)) pending = null;
				else pending = merged;
			},
			flush(controller) {
				if (pending && pending.length > 0) decide(pending, controller, true);
				pending = null;
			},
		}),
	);
}

export async function spawnLowbox(
	command: string,
	cwd: string,
	policyCwd: string,
	shell: ResolvedShell,
	cfg: ResolvedSandboxConfig,
	testNamespace?: string,
	options: SpawnLowboxOptions = {},
): Promise<SandboxSpawnResult & { staleAuthorityNotes: readonly string[] }> {
	const helper = resolveLowboxHelperPath();
	const controlFd = 3;
	// #414: git inside the lowbox gets credentials only through the get-only host broker,
	// scoped to the https remotes in the pinned repo config (session-start commondir, read
	// with --file/--no-includes so a sandbox-written .git/commondir cannot redirect it).
	const allowedHosts = await (options.resolveCredentialHosts ?? cachedCredentialHosts)(
		protectedGitConfigPath(policyCwd, cfg.gitWorktreeMetadata?.commondir),
	);
	let broker: CredentialBroker | undefined;
	if (allowedHosts.size > 0) {
		try {
			broker = await (options.startBroker ?? startCredentialBroker)({ allowed: allowedHosts });
		} catch (error) {
			console.error(
				`[boundless] git credential broker unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	let brokerClosed = false;
	const closeBroker = () => {
		if (brokerClosed || !broker) return;
		brokerClosed = true;
		void broker.close();
	};
	const args = buildLowboxArgs(
		command,
		cwd,
		policyCwd,
		shell,
		cfg,
		process.env.TEMP ?? cwd,
		String(controlFd),
		testNamespace,
		cfg.lowboxReadonlyRoots,
	);
	if (broker) args.push("--credential-broker", broker.pipeName);
	// Git runs the credential-helper client (this helper exe) inside the lowbox.
	args.push("--readonly", dirname(helper));
	let child: ReturnType<typeof spawn>;
	// #447: drop zero-file patched entries an interrupted install left in the
	// confined bun cache before this command can link from them.
	prepareConfinedInstallCaches();
	try {
		child = (options.spawn ?? spawn)(helper, args, {
			cwd,
			env: buildLowboxEnv(undefined, { helperPath: helper, extraEnv: cfg.env }),
			stdio: ["ignore", "pipe", "pipe", "pipe"],
			windowsHide: true,
		});
	} catch (error) {
		closeBroker();
		throw error;
	}
	child.once("close", closeBroker);
	child.once("error", closeBroker);
	// Bun on Windows (last verified on 1.4.5) starts a 4-fd stdio child synchronously (pid is set on
	// return) and never emits 'spawn' under `bun test`; only wait for the event
	// when no pid exists yet. See docs/gotchas.md.
	const spawned = new Promise<void>((resolve, reject) => {
		child.once("error", (error) =>
			reject(new LowboxUnavailableError(`native helper failed to launch: ${error.message}`)),
		);
		if (typeof child.pid === "number") resolve();
		else child.once("spawn", resolve);
	});
	const exited = new Promise<number>((resolve) => {
		child.once("close", (code) => resolve(code ?? -1));
	});
	await spawned;
	const control = child.stdio[controlFd] as import("node:stream").Readable | null;
	if (!control) {
		child.kill();
		throw new LowboxUnavailableError("native helper control pipe is unavailable");
	}
	let controlPending = "";
	let readySettled = false;
	let resolveReady!: (value: { pid: number }) => void;
	let rejectReady!: (reason: Error) => void;
	const ready = new Promise<{ pid: number }>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	const staleAuthorityNotes: string[] = [];
	const withStaleNotes = (message: string) =>
		staleAuthorityNotes.length > 0 ? `${message}; ${staleAuthorityNotes.join("; ")}` : message;
	const terminalWatcherDiagnostics: string[] = [];
	const reportTerminalWatcherDiagnostic = (line: string) => {
		terminalWatcherDiagnostics.push(line);
		console.error(`[boundless] lowbox watcher: ${line}`);
	};
	const consumeControlLines = () => {
		for (;;) {
			const newline = controlPending.indexOf("\n");
			if (newline < 0) return;
			const line = controlPending.slice(0, newline);
			controlPending = controlPending.slice(newline + 1);
			if (!line) continue;
			if (readySettled) {
				reportTerminalWatcherDiagnostic(line);
				continue;
			}
			// The helper skips the journal and keeps spawning; this is not the readiness reply.
			const stale = parseStaleAuthorityDiagnostic(line);
			if (stale) {
				const description = describeStaleAuthority(stale);
				staleAuthorityNotes.push(description);
				if (options.onStaleAuthority) options.onStaleAuthority(description, stale);
				else console.error(`[boundless] lowbox: ${description}`);
				continue;
			}
			try {
				const value = JSON.parse(line) as { ok?: boolean; pid?: number; missingGrants?: unknown };
				readySettled = true;
				if (value.ok === true && typeof value.pid === "number") {
					warnMissingGrantsOnce(value.missingGrants);
					resolveReady({ pid: value.pid });
				} else {
					const failure = parseLowboxFailure(line);
					rejectReady(
						new LowboxUnavailableError(
							withStaleNotes(
								failure
									? `${failure.code} (${failure.operation}): ${failure.message}`
									: `invalid native helper response: ${line}`,
							),
						),
					);
				}
			} catch {
				readySettled = true;
				rejectReady(
					new LowboxUnavailableError(withStaleNotes(`invalid native helper response: ${line}`)),
				);
			}
		}
	};
	control.setEncoding("utf8");
	control.on("data", (chunk: string) => {
		controlPending += chunk;
		consumeControlLines();
	});
	const flushControl = () => {
		if (!controlPending) return;
		if (readySettled) reportTerminalWatcherDiagnostic(controlPending);
		else {
			readySettled = true;
			rejectReady(
				new LowboxUnavailableError(
					withStaleNotes(`invalid native helper response: ${controlPending}`),
				),
			);
		}
		controlPending = "";
	};
	control.once("end", flushControl);
	control.once("error", (error) => {
		if (readySettled) return;
		readySettled = true;
		rejectReady(
			new LowboxUnavailableError(
				withStaleNotes(`native helper control pipe failed: ${error.message}`),
			),
		);
	});
	child.once("error", (error) => {
		if (!readySettled) {
			readySettled = true;
			rejectReady(new LowboxUnavailableError(`native helper failed: ${error.message}`));
		}
	});
	// `exit` can precede bytes already written to fd 3. `close` follows the stdio drain.
	void exited.then((code) => {
		flushControl();
		if (!readySettled) {
			readySettled = true;
			rejectReady(
				new LowboxUnavailableError(
					withStaleNotes(`native helper exited before readiness (${code})`),
				),
			);
		}
	});
	const readyResult = await ready.catch((error: unknown) => {
		closeBroker();
		throw error;
	});
	const toWeb = (stream: NodeJS.ReadableStream | null): ReadableStream<Uint8Array> | null =>
		stream ? (Readable.toWeb(stream as Readable) as unknown as ReadableStream<Uint8Array>) : null;
	return {
		stdout: toWeb(child.stdout),
		stderr: isWindowsPowerShell51(shell)
			? filterPowerShellStartupStderr(toWeb(child.stderr))
			: toWeb(child.stderr),
		staleAuthorityNotes,
		exited,
		pid: readyResult.pid,
		kill: () => {
			child.kill();
			closeBroker();
		},
	};
}
