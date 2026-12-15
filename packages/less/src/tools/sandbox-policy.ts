/**
 * SDK-free policy and config core for the boundless filesystem sandbox.
 *
 * This module deliberately imports NOTHING from `@microsoft/mxc-sdk`. The SDK's
 * entrypoint eagerly re-exports `sandbox.js`, whose top-level
 * `import pty from 'node-pty'` loads a native addon at module-eval. Keeping the
 * pure logic — config normalization, the deny-writes-only policy shape, the
 * spawn decision — in a separate module lets it (and its tests) load on every
 * platform regardless of whether node-pty's prebuilt is present or loadable.
 * The SDK-dependent spawn path lives in `./sandbox`, which lazy-loads the SDK so
 * node-pty is only touched when a command is actually sandboxed.
 *
 * The policy shape mirrors an empirically-verified probe: reads anywhere
 * succeed, writes outside the writable set are denied, network is open.
 */
import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * v1 does not take a schema version. The `@microsoft/mxc-sdk/v1` entrypoint
 * pins `SDK_CONTRACT_VERSION` itself and {@link ContainerRequest} carries no
 * `version` field, so the old `POLICY_VERSION` pin is gone. {@link buildPolicy}
 * returns the cross-backend restriction shape (`filesystem` + directional
 * `network`) consumed directly by `run()` / `spawn()`.
 */
/**
 * opendirectoryd Mach services that back user/group identity resolution on
 * macOS. `getpwuid(3)`/`getgrgid(3)` (and everything layered on them —
 * `whoami`, `id`, `ssh`'s `~/.ssh/config` lookup, `sudo`, git's committer
 * fallback) resolve through libinfo → opendirectoryd over these Mach names.
 *
 * mxc's baseline seatbelt profile does NOT allow them, so inside the sandbox
 * `getpwuid(geteuid())` returns no record: `whoami` prints the bare uid and
 * `ssh` aborts with "No user exists for uid N" before it can read its config,
 * which breaks `git push` over SSH. Identity lookup is a READ with no write or
 * filesystem-escape capability — opendirectoryd enforces its own auth on the
 * privileged (write) APIs, and the libinfo/membership endpoints are read-only
 * name resolution — so allowing it is consistent with deny-writes-only. mxc's
 * `SeatbeltConfig.extraMachLookups` escape hatch is the supported way to add
 * them; applied unconditionally whenever the (seatbelt) sandbox is enabled.
 */
export const IDENTITY_MACH_LOOKUPS: readonly string[] = [
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.system.DirectoryService.libinfo",
	"com.apple.system.DirectoryService.membership",
];

/**
 * Mach services macOS name resolution goes through. `getaddrinfo(3)` asks
 * mDNSResponder (`com.apple.dnssd.service`) and reads resolver configuration
 * from configd; mxc 1.1.0's seatbelt profile allows neither, so with network
 * "open" every hostname lookup still failed (`ssh: Could not resolve hostname`,
 * curl exit 6) while connections by IP worked. Granted only when the network
 * is open, since resolving names is part of reaching the network.
 */
export const DNS_MACH_LOOKUPS: readonly string[] = [
	"com.apple.dnssd.service",
	"com.apple.SystemConfiguration.DNSConfiguration",
];

/**
 * Mach services Security.framework certificate-trust evaluation reaches.
 * `SecTrustEvaluateWithError` makes an XPC call to trustd: `com.apple.trustd.agent`
 * is the per-user evaluator (user trust settings), `com.apple.trustd` the system
 * anchor/revocation daemon. Apple's own `system.sb` and `XPCTimeStampingService.sb`
 * profiles grant exactly these two for certificate validation. mxc 1.1.0's
 * seatbelt profile allows neither, so Go binaries (`gh`, `kubectl`, `terraform`),
 * whose darwin `crypto/x509` verifies chains through Security.framework, failed
 * every TLS handshake with `x509: OSStatus -26276` while `curl`, which checks a
 * CA bundle file, succeeded. Both are lookups only and grant no filesystem
 * access. mxc's `keychainAccess` switch would also allow them, but it grants
 * read+write on the user keychain, so it stays off. Granted only when the
 * network is open, since verifying a peer certificate is part of reaching it.
 */
export const TLS_TRUST_MACH_LOOKUPS: readonly string[] = [
	"com.apple.trustd.agent",
	"com.apple.trustd",
];

/**
 * The `SeatbeltConfig.extraMachLookups` list for a sandboxed spawn: identity
 * lookups always, plus name resolution and TLS trust evaluation when the
 * network is open.
 */
export function seatbeltMachLookups(network: SandboxNetwork): string[] {
	return [
		...IDENTITY_MACH_LOOKUPS,
		...(network === "open" ? [...DNS_MACH_LOOKUPS, ...TLS_TRUST_MACH_LOOKUPS] : []),
	];
}

/**
 * Unix sockets macOS name resolution connects to. libinfo's `getaddrinfo(3)`
 * talks to mDNSResponder over this socket; mxc's seatbelt profile grants
 * `network-outbound` to a path only through `readwritePaths`, so the socket is
 * listed there when the network is open. It is a socket node, so the grant
 * cannot create or modify files.
 */
export function dnsSocketPaths(platform: NodeJS.Platform, network: SandboxNetwork): string[] {
	return platform === "darwin" && network === "open" ? ["/private/var/run/mDNSResponder"] : [];
}

export type SandboxNetwork = "open" | "blocked";
type SandboxOnUnavailable = "passthrough" | "error";

/**
 * Read posture of the sandbox. `default` keeps the whole filesystem readable
 * (deny-writes-only) on macOS and Linux; the Windows lowbox reads only granted
 * roots (see `buildLowboxArgs`). `strict` additionally hides the host credential
 * stores in {@link STRICT_DENY_READ_PATHS} from sandboxed commands and the file tools.
 */
export type SandboxProfile = "default" | "strict";

/**
 * Bound's sensitive per-host key files, by basename, inside `<data_dir>`.
 */
export const BOUND_KEY_FILES: readonly string[] = ["vault.key", "host.ml-dsa-87.key", "host.psk"];

/** Home-relative Bound data dirs the `strict` profile treats as conventional. */
export const BOUND_DATA_DIRS: readonly string[] = ["bound/data", ".bound/data"];

function boundKeyFilePaths(): string[] {
	return BOUND_DATA_DIRS.flatMap((dir) => BOUND_KEY_FILES.map((file) => `${dir}/${file}`));
}

/**
 * Home-relative credential locations the `strict` profile hides. Each entry is
 * denied (read, metadata, and write) at the OS sandbox boundary and refused by
 * the in-process file-tool read guard. Entries that do not exist when a command
 * spawns are skipped: there is nothing to read, and bubblewrap refuses to start
 * with a missing deny target.
 */
export const STRICT_DENY_READ_PATHS: readonly string[] = [
	".ssh",
	".aws",
	".azure",
	".gnupg",
	".kube",
	".docker/config.json",
	".config/gh",
	// Windows gh stores hosts.yml (OAuth tokens) under %APPDATA%.
	"AppData/Roaming/GitHub CLI",
	".config/hub",
	".config/gcloud",
	".config/op",
	".config/doctl",
	".netrc",
	".npmrc",
	".yarnrc.yml",
	".pypirc",
	".git-credentials",
	".cargo/credentials",
	".cargo/credentials.toml",
	".terraform.d/credentials.tfrc.json",
	".vault-token",
	".password-store",
	".bash_history",
	".zsh_history",
	".python_history",
	".psql_history",
	".mysql_history",
	".node_repl_history",
	// Bound's own key material (R-CS5): the vault key that seals replicated
	// credentials, the ML-DSA-87 sync identity key, and the sync pre-shared key.
	// Each file is denied individually so the rest of the data dir (logs,
	// service.env, bound.db) keeps the default read posture. Covers the
	// conventional init roots `~/bound` and `~/.bound`; a data dir elsewhere
	// (`--data-dir`) needs an operator `denyRead` entry.
	...boundKeyFilePaths(),
];

/**
 * Git worktree metadata captured while Boundless initializes the session, before
 * the model receives a filesystem-writing tool. It is deliberately not derived
 * from `.git` at tool-execution time: that file is workspace-controlled.
 */
export interface GitWorktreeMetadata {
	gitdir: string;
	commondir: string;
	/** Existing Git execution surfaces resolved by Git before tool exposure. */
	protectedPaths: string[];
	/** Un-resolved `core.hooksPath` (Windows lowbox rejects it when it is a reparse point). */
	hooksPathLexical?: string;
}

/** Normalized sandbox settings, resolved from the `sandbox` config field. */
export interface ResolvedSandboxConfig {
	enabled: boolean;
	/** Absolute paths granted write access beyond cwd + tmpdir. */
	writablePaths: string[];
	network: SandboxNetwork;
	onUnavailable: SandboxOnUnavailable;
	/** Captured once at session startup; never recompute from a tool-mutated workspace. */
	gitWorktreeMetadata?: GitWorktreeMetadata;
	/**
	 * @internal Test-only override of the Windows lowbox read-only roots (the oracle pins an
	 * exact set). Not part of the config schema; operators never set it.
	 */
	lowboxReadonlyRoots?: string[];
	/** Read posture; absent means `default`. */
	profile?: SandboxProfile;
	/**
	 * Absolute (lexical) paths hidden from sandboxed reads: the `strict` profile's
	 * {@link STRICT_DENY_READ_PATHS} plus any operator `denyRead` entries.
	 */
	denyRead?: string[];
	/** Absolute extra read-only paths granted to sandboxed commands (`sandbox.readPaths`). */
	readPaths?: string[];
	/** Extra environment variables injected into sandboxed commands (`sandbox.env`). */
	env?: Record<string, string>;
}

/**
 * The raw `sandbox` config value as parsed by the Zod schema: `boolean` for the
 * shorthand, or the object form for finer control.
 */
export type SandboxSetting =
	| boolean
	| {
			enabled?: boolean;
			writablePaths?: string[];
			network?: SandboxNetwork;
			onUnavailable?: SandboxOnUnavailable;
			profile?: SandboxProfile;
			denyRead?: string[];
			readPaths?: string[];
			env?: Record<string, string>;
	  };

/**
 * Expand one `denyRead` entry to an absolute path: `~` and `~/…` are relative to
 * the home directory, absolute paths pass through, and any other relative entry
 * is taken as home-relative (the shape of {@link STRICT_DENY_READ_PATHS}).
 */
export function expandDenyReadEntry(entry: string, home: string = homedir()): string {
	if (entry === "~") return home;
	if (entry.startsWith("~/") || entry.startsWith("~\\")) return join(home, entry.slice(2));
	if (isAbsolute(entry)) return entry;
	return join(home, entry);
}

/**
 * The effective lexical deny-read list for a profile plus operator extras,
 * de-duplicated in first-seen order.
 */
export function resolveDenyRead(
	profile: SandboxProfile,
	extras: readonly string[] = [],
	home: string = homedir(),
): string[] {
	const entries = [...(profile === "strict" ? STRICT_DENY_READ_PATHS : []), ...extras];
	return [...new Set(entries.map((entry) => expandDenyReadEntry(entry, home)))];
}

/** A disabled sandbox — the explicit "run commands unsandboxed" posture. */
export const DISABLED_SANDBOX: ResolvedSandboxConfig = {
	enabled: false,
	writablePaths: [],
	network: "open",
	onUnavailable: "passthrough",
};

/**
 * Environment for spawned shell commands. The boundless shell tool attaches a
 * TTY but has NO interactive input channel, so any program that pages its
 * output (git, man, systemctl) or prompts for input (git credential helpers)
 * blocks forever waiting for a keypress that can never arrive. Force pagers to
 * passthrough and disable git's terminal prompt so those programs stream to
 * stdout and exit instead of hanging.
 *
 * These override inherited values (e.g. a host `PAGER=less`) on purpose: an
 * interactive pager cannot function in this context regardless of preference.
 *
 * `confineInstallCaches` (set by the SANDBOXED spawn paths only) points the
 * two package-install caches that default to the home directory at
 * tmpdir-local paths, because the home directory sits outside the sandbox's
 * writable roots (cwd + tmpdir + /tmp):
 *
 * - `BUN_INSTALL_CACHE_DIR` → `<tmpdir>/bound-bun-install-cache`. bun stages
 *   every download in its global cache (`~/.bun/install/cache`) before
 *   linking into node_modules; without the override `bun add` / `bun install`
 *   die with the misleading "unable to write files to tempdir:
 *   PermissionDenied" (the write that fails is the cache dir's, not TMPDIR's).
 * - `npm_config_devdir` → `<tmpdir>/bound-node-gyp`. node-gyp downloads Node
 *   headers into its devdir (`~/Library/Caches/node-gyp` on macOS,
 *   `~/.cache/node-gyp` on Linux) before compiling a native addon, so a
 *   lifecycle script that runs `node-gyp rebuild` fails with EPERM.
 *
 * Installed packages are ordinary files (hardlink count 1), so a cleared tmp
 * cache never breaks an existing node_modules. An operator-set value for
 * either variable is honored — they may have deliberately pointed it
 * somewhere writable. Unsandboxed spawns keep the warm home-directory caches.
 */
export function nonInteractiveEnv(
	opts: { confineInstallCaches?: boolean } = {},
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		GIT_PAGER: "cat",
		PAGER: "cat",
		GIT_TERMINAL_PROMPT: "0",
	};
	if (opts.confineInstallCaches) {
		if (!process.env.BUN_INSTALL_CACHE_DIR) {
			env.BUN_INSTALL_CACHE_DIR = confinedBunInstallCacheDir();
		}
		// npm-style config env is case-insensitive; either spelling means the
		// operator already chose a devdir.
		if (!process.env.npm_config_devdir && !process.env.NPM_CONFIG_DEVDIR) {
			env.npm_config_devdir = join(tmpdir(), "bound-node-gyp");
		}
	}
	return env;
}

/** The tmpdir-local bun install cache the sandboxed spawn paths own. */
function confinedBunInstallCacheDir(): string {
	return join(tmpdir(), "bound-bun-install-cache");
}

/** True when `dir` holds at least one non-directory entry anywhere beneath it. */
function containsAnyFile(dir: string): boolean {
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		// Unreadable: treat as populated so we never delete what we can't inspect.
		return true;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) return true;
		if (containsAnyFile(join(dir, entry.name))) return true;
	}
	return false;
}

/**
 * Remove patched-package entries (`<name>@<version>@@@1_patch_hash=<hash>`) that
 * are directory skeletons with zero files from a bun install cache, and return
 * the removed paths.
 *
 * An install interrupted between bun creating the patched entry's directory
 * tree and copying the patched files into it (a sandbox-killed command, a
 * timeout) leaves such a skeleton. bun treats the directory's existence as a
 * cache hit and never re-validates it, so every later install links the
 * patched dependency as empty directories with no `package.json`. A fresh
 * cache populates patched entries cleanly under seatbelt, so deleting the
 * skeleton is enough: the next install re-extracts and re-patches it.
 * Scoped packages (`@scope/<entry>`) are covered; unpatched entries and any
 * entry that holds even one file are left alone. Entries modified within
 * `minAgeMs` are skipped too: a concurrent install in another worktree may be
 * between creating the tree and copying files into it right now.
 */
export function pruneSkeletonPatchedCacheEntries(
	cacheDir: string,
	minAgeMs = SKELETON_MIN_AGE_MS,
	nowMs = Date.now(),
): string[] {
	const removed: string[] = [];
	const visit = (dir: string, allowScopes: boolean): void => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const path = join(dir, entry.name);
			if (allowScopes && entry.name.startsWith("@")) {
				visit(path, false);
				continue;
			}
			if (!entry.name.includes("_patch_hash=")) continue;
			if (containsAnyFile(path)) continue;
			if (minAgeMs > 0 && nowMs - newestMtimeMs(path) < minAgeMs) continue;
			try {
				rmSync(path, { recursive: true, force: true });
				removed.push(path);
			} catch {
				// Leave it; the postinstall skeleton check names it if it bites.
			}
		}
	};
	visit(cacheDir, true);
	return removed;
}

/** A skeleton younger than this may still be mid-population by a concurrent install. */
const SKELETON_MIN_AGE_MS = 10 * 60_000;

/** Newest mtime across `dir` and its subdirectories (directories only). */
function newestMtimeMs(dir: string): number {
	let newest = 0;
	try {
		newest = statSync(dir).mtimeMs;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(join(dir, entry.name)));
		}
	} catch {
		// Unreadable: report "now" so the caller treats it as too fresh to prune.
		return Number.POSITIVE_INFINITY;
	}
	return newest;
}

/**
 * Prune skeleton patched entries from the confined bun cache before a
 * sandboxed command runs, so an earlier interrupted install cannot poison
 * later installs. Runs only when the effective cache is the confined default;
 * an operator-chosen `BUN_INSTALL_CACHE_DIR` elsewhere is never touched.
 */
export function prepareConfinedInstallCaches(
	env: Record<string, string | undefined> = nonInteractiveEnv({ confineInstallCaches: true }),
): string[] {
	const confined = confinedBunInstallCacheDir();
	const effective = env.BUN_INSTALL_CACHE_DIR;
	if (!effective || resolve(effective) !== resolve(confined)) return [];
	return pruneSkeletonPatchedCacheEntries(confined);
}

/**
 * The subset of `Bun.Subprocess` the bash streaming loop consumes: a web
 * `ReadableStream` per pipe, an `exited` promise resolving to the exit code,
 * a pid for process-group signalling, and a `kill`. The mxc adapter produces
 * this shape from a Node `ChildProcess` so the two spawn paths are
 * interchangeable downstream.
 */
export interface SandboxSpawnResult {
	stdout: ReadableStream<Uint8Array> | null;
	stderr: ReadableStream<Uint8Array> | null;
	exited: Promise<number>;
	pid: number;
	kill(signal?: number | NodeJS.Signals): void;
}

/** Normalize the raw config `sandbox` value into {@link ResolvedSandboxConfig}. */
export function resolveSandboxConfig(
	setting: SandboxSetting | undefined,
	cwd: string = process.cwd(),
	home: string = homedir(),
): ResolvedSandboxConfig {
	const options = typeof setting === "object" ? setting : {};
	const profile = options.profile ?? "default";
	const denyRead = resolveDenyRead(profile, options.denyRead ?? [], home);
	const base: ResolvedSandboxConfig =
		setting === false
			? DISABLED_SANDBOX
			: {
					enabled: options.enabled ?? true,
					writablePaths: options.writablePaths ?? [],
					network: options.network ?? "open",
					onUnavailable: options.onUnavailable ?? "error",
					profile,
					...(denyRead.length > 0 ? { denyRead } : {}),
					...((options.readPaths ?? []).length > 0
						? {
								readPaths: [
									...new Set(
										(options.readPaths ?? []).map((entry) => expandDenyReadEntry(entry, home)),
									),
								],
							}
						: {}),
					...(options.env && Object.keys(options.env).length > 0
						? { env: { ...options.env } }
						: {}),
				};
	// This runs while Boundless creates its tool session, before the model can
	// create or rewrite cwd/.git. Failure is intentionally fail-closed: linked
	// worktree git writes lose their external grants rather than widening them.
	const gitWorktreeMetadata = captureGitWorktreeMetadata(cwd);
	return gitWorktreeMetadata ? { ...base, gitWorktreeMetadata } : base;
}

/**
 * The OS-level deny targets for {@link ResolvedSandboxConfig.denyRead}: every
 * entry that exists right now, canonicalized. Missing entries are dropped —
 * bubblewrap aborts on a missing deny target, and an absent file holds nothing
 * to read. Seatbelt and the Windows guard also receive the lexical spelling when
 * it differs (a symlinked home), so either name is denied; bubblewrap gets only
 * the canonical target because it refuses a deny entry that aliases another.
 */
export function computeDeniedReadPaths(
	cfg: ResolvedSandboxConfig,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const out = new Set<string>();
	for (const entry of cfg.denyRead ?? []) {
		let canonical: string;
		try {
			canonical = realpathSync(entry);
		} catch {
			continue;
		}
		out.add(canonical);
		if (platform !== "linux" && canonical !== entry) out.add(entry);
	}
	return [...out];
}

/**
 * The spawn path chosen for a command given the resolved config and current
 * platform availability. `passthrough` and `error` only arise when the sandbox
 * is enabled but mxc can't contain on this platform — the common case on a CI
 * runner with no staged binary. `reason` carries the availability diagnostic
 * for the warning ("passthrough") or the thrown error ("error").
 */
export type SandboxSpawnDecision =
	| { mode: "unsandboxed" }
	| { mode: "sandboxed" }
	| { mode: "passthrough"; reason: string }
	| { mode: "error"; reason: string };

/**
 * Pure decision for how to spawn a command: the four-way branch on
 * enabled/available/onUnavailable, separated from the spawn I/O so it can be
 * exercised on every platform without a real sandbox binary. `spawnForBash`
 * dispatches on the result.
 */
export function decideSandboxSpawn(
	sandbox: ResolvedSandboxConfig,
	availability: { supported: boolean; reason?: string },
): SandboxSpawnDecision {
	if (!sandbox.enabled) return { mode: "unsandboxed" };
	if (availability.supported) return { mode: "sandboxed" };
	const reason = availability.reason ?? "platform not supported";
	if (sandbox.onUnavailable === "error") return { mode: "error", reason };
	return { mode: "passthrough", reason };
}

/**
 * Build the mxc policy from resolved config: every path in the writable set
 * (cwd + tmpdir + extras, resolved through symlinks) gets read-write, the
 * whole tree ("/") is read-only, so reads are unrestricted and writes are
 * confined. Network is open unless explicitly blocked.
 *
 * Exported for cross-platform policy-shape tests: the deny-writes-only contract
 * (cwd + tmpdir read-write, "/" read-only, network gated) is the security heart
 * of the feature and must hold regardless of whether the binary can run here.
 */
export function buildPolicy(
	cwd: string,
	cfg: ResolvedSandboxConfig,
	platform: NodeJS.Platform = process.platform,
) {
	const readwritePaths = [
		...computeWritableRoots(cwd, cfg),
		...writableDevices(platform),
		...dnsSocketPaths(platform, cfg.network),
	];
	// mxc resolves a path listed as both readonly and readwrite to readonly, so a
	// top-level root that is itself writable (Linux /tmp) stays out of the read set.
	const writable = new Set(readwritePaths);
	// Strict profile: credential stores are carved out of the read-everywhere
	// grant. mxc applies deniedPaths over broader allows on both backends
	// (seatbelt emits `deny file-read* file-read-metadata file-write*`, bubblewrap
	// masks the mount), resolving any overlap with a readonly/readwrite grant to
	// the most restrictive intent.
	const deniedPaths = computeDeniedReadPaths(cfg, platform);
	return {
		filesystem: {
			readwritePaths,
			// Deny-writes-only: the entire filesystem is readable; only the
			// writable set above can be written. Anything not under a
			// readwritePath inherits read-only from this root grant.
			//
			// The `.git` exec-surface paths (hooks + config, including a linked
			// worktree's common dir) carve a read-only hole out of the otherwise-
			// writable cwd / gitdir / commondir grants. Both POSIX backends resolve
			// the three lists into a shallow-to-deep plan so the deepest intent wins
			// [microsoft/mxc src/mxc-sdk/src/core/mxc_common/filesystem_resolve.rs]:
			// bubblewrap emits the readonly bind after the readwrite parent ("later
			// mounts win"), and seatbelt emits `(allow file-read* …)` plus an explicit
			// `(deny file-write* network-bind network-outbound …)` per readonly path,
			// which last-match-wins applies over the shallower write grant
			// [backends/seatbelt/common/profile_builder.rs, mxc 1.1.0]. Live-tested in
			// sandbox-git-carveout.test.ts. On Windows the lowbox helper enforces the
			// same set through DACLs; the in-process checkWritePath guard enforces it
			// for the TS file tools everywhere.
			readonlyPaths: [
				...readableRoots(platform).filter((root) => !writable.has(root)),
				...computeGitProtectedPaths(cwd, undefined, cfg.gitWorktreeMetadata),
			],
			...(deniedPaths.length > 0 ? { deniedPaths } : {}),
		},
		// v1 directional network. All egress/ingress defaults are 'deny' when
		// omitted, so "blocked" is the empty object (a full block). "open" must be
		// genuinely open: egress.default 'allow' covers all outbound, and the
		// ingress pair lets the sandboxed process bind()+listen() on local IP
		// listeners and accept host-loopback — without which `listen()` is EPERM'd,
		// silently breaking tests and dev servers under the shell. Seatbelt rejects
		// hostLoopback='allow' with ingress.default='deny' (an omitted hostLoopback
		// is 'deny', not an inherit of default), so BOTH ingress fields are 'allow'.
		network: cfg.network === "open" ? openNetwork(platform) : {},
	};
}

/**
 * Device nodes a shell needs to write even under write confinement. mxc 1.1.0's
 * seatbelt profile denies writes to `/dev/null`, which breaks every `>/dev/null`
 * redirect and `git status` ("could not open '/dev/null' for reading and
 * writing"); `/dev/fd` backs `/dev/stdout` and `/dev/stderr`. These grant no
 * persistent storage. Bubblewrap's private `/dev` is already writable as long
 * as no readonly bind covers it (see {@link readableRoots}), so Linux needs none.
 */
function writableDevices(platform: NodeJS.Platform): string[] {
	return platform === "darwin" ? ["/dev/null", "/dev/zero", "/dev/fd"] : [];
}

/**
 * Top-level directories a readonly bind can cover: real (non-symlink) entries
 * the caller can traverse. Symlinks such as Ubuntu's `/bin -> usr/bin` resolve
 * into a directory already in the list, and unreadable ones such as
 * `/lost+found` grant nothing.
 */
function listBindableRootEntries(): string[] {
	return readdirSync("/").filter((name) => {
		const path = `/${name}`;
		try {
			if (!lstatSync(path).isDirectory()) return false;
			accessSync(path, fsConstants.R_OK | fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

/** Kernel pseudo-filesystems bubblewrap sets up itself (step 4 of its launch). */
const BWRAP_OWNED_ROOTS = new Set(["dev", "proc", "sys"]);

/**
 * The read-everywhere grant. Seatbelt takes "/" directly. Bubblewrap turns a
 * readonly path into a bind mount inside a user namespace, where the kernel
 * forces `nodev`; binding "/" lays a nodev copy of the host `/dev` over the
 * private `/dev` bwrap builds, so opening `/dev/null` fails with EACCES. On
 * Linux the grant is every top-level entry except `/dev`, `/proc` and `/sys`,
 * which bwrap supplies itself.
 */
export function readableRoots(
	platform: NodeJS.Platform,
	listRoot: () => string[] = listBindableRootEntries,
): string[] {
	if (platform !== "linux") return ["/"];
	return listRoot()
		.filter((name) => !BWRAP_OWNED_ROOTS.has(name))
		.sort()
		.map((name) => `/${name}`);
}

/**
 * The "open" directional network posture for the host's mxc backend.
 *
 * Seatbelt (macOS) rejects hostLoopback='allow' with ingress.default='deny', so
 * both ingress fields are 'allow'. Bubblewrap (Linux) rejects both as 'allow':
 * the sandbox runs in its own network namespace behind slirp, with no inbound
 * route from the LAN and a loopback that isn't the host's, so both must be
 * 'deny' there. Listeners inside the sandbox stay reachable from inside it on
 * either backend.
 */
function openNetwork(platform: NodeJS.Platform) {
	return platform === "linux"
		? {
				egress: { default: "allow" as const },
				ingress: { default: "deny" as const, hostLoopback: "deny" as const },
			}
		: {
				egress: { default: "allow" as const },
				ingress: { default: "allow" as const, hostLoopback: "allow" as const },
			};
}

/**
 * The realpath-resolved set of directories writable under the deny-writes-only
 * policy: cwd + tmpdir + any explicit extras. Shared by {@link buildPolicy}
 * (the mxc kernel guard) and {@link checkWritePath} (the in-process guard for
 * the TS file tools) so both enforce the identical writable set. Symlinks are
 * resolved so two names for the same directory compare equal.
 */
export function computeWritableRoots(cwd: string, cfg: ResolvedSandboxConfig): string[] {
	const writable = new Set<string>();
	const addPath = (p: string) => {
		try {
			writable.add(realpathSync(p));
		} catch {
			writable.add(p);
		}
	};
	addPath(cwd);
	addPath(tmpdir());
	// README contract: "writes are confined to the working directory and /tmp".
	// On Linux os.tmpdir() IS /tmp so the line above already covers it, but on
	// macOS os.tmpdir() is /var/folders/<user>/T — the literal /tmp (realpath
	// /private/tmp) was never in the set, so portable shell idioms like
	// `cat > /tmp/x` died with EPERM. Guarded by existence so Windows (no
	// /tmp) is unaffected.
	try {
		if (statSync("/tmp").isDirectory()) addPath("/tmp");
	} catch {
		// no /tmp on this platform — nothing to grant
	}
	for (const dir of cfg.gitWorktreeMetadata
		? [cfg.gitWorktreeMetadata.gitdir, cfg.gitWorktreeMetadata.commondir]
		: [])
		addPath(dir);
	for (const extra of cfg.writablePaths) addPath(extra);
	return [...writable];
}

/** `.git` entries git executes as the operator; kept read-only inside the sandbox. */
const GIT_CONTROL_ENTRIES = ["hooks", "config", "config.worktree"] as const;

/**
 * Paths under the working repo's `.git` that hold code git later runs *as the
 * operator*, outside the sandbox: the hook scripts in the repo's `.git/hooks`
 * directory and the
 * `core.hooksPath` / `core.fsmonitor` / `core.sshCommand` / `core.pager` /
 * `alias.* = "!cmd"` directives in `.git/config`. The agent never legitimately
 * writes these — its own git runs through the shell and only ever *reads*
 * config — so confining them read-only closes the "plant a payload now, fire it
 * on the human's next `git` in the repo" vector without touching the writable
 * parts of `.git` (index, refs, logs, objects) that ordinary git operations
 * need. Carved out of the otherwise-writable cwd by {@link buildPolicy} (the mxc
 * kernel guard) and {@link checkWritePath} (the in-process file-tool guard).
 *
 * Returns existing canonical paths on POSIX: a bubblewrap `--ro-bind` of a
 * missing source aborts the sandbox, and a non-repo cwd (or a worktree/submodule
 * whose `.git` is a file, not a dir) simply has nothing to bind. Windows also
 * retains existing lexical control-surface paths alongside their canonical targets
 * so lowbox can reject a hooks-root reparse point before it follows that point.
 *
 * POSIX shell confinement consumes canonical paths as read-only binds. The
 * bound-owned Windows lowbox helper enforces the same carve-out through scoped
 * DACLs, using both lexical and canonical paths. Keeping it here also makes the
 * in-process file tools refuse writes consistently on every platform.
 */
export function computeGitProtectedPaths(
	cwd: string,
	_platform?: NodeJS.Platform,
	metadata?: GitWorktreeMetadata,
): string[] {
	if (metadata) {
		if (_platform !== "win32") return metadata.protectedPaths;
		const protectedPaths = new Set(metadata.protectedPaths);
		// Session metadata retains canonical paths for POSIX readonly binds. On
		// Windows add the un-resolved Git control-surface names back before handing
		// them to lowbox, so its native reparse-point check sees the junction itself.
		for (const base of new Set([join(cwd, ".git"), metadata.gitdir, metadata.commondir])) {
			for (const rel of GIT_CONTROL_ENTRIES) {
				const lexicalPath = join(base, rel);
				try {
					realpathSync(lexicalPath);
					protectedPaths.add(lexicalPath);
				} catch {
					// Lowbox must not receive a missing protected path.
				}
			}
		}
		for (const pointer of worktreePointerFiles(cwd, metadata.gitdir)) protectedPaths.add(pointer);
		if (metadata.hooksPathLexical) protectedPaths.add(metadata.hooksPathLexical);
		return [...protectedPaths];
	}
	ensureGitControlSurfaces(cwd, join(cwd, ".git"), gitDiscoveryEnv());
	const protectedPaths: string[] = [];
	for (const rel of GIT_CONTROL_ENTRIES) {
		const lexicalPath = join(cwd, ".git", rel);
		try {
			const resolvedPath = realpathSync(lexicalPath);
			// Lowbox receives DACL targets, not POSIX-style bind mounts. Keep its
			// lexical root too: resolving a hooks-root reparse point first would
			// otherwise hand the native helper only its target, bypassing the root
			// it must reject. POSIX continues to consume the canonical bind target.
			if (_platform === "win32") protectedPaths.push(lexicalPath);
			protectedPaths.push(resolvedPath);
		} catch {
			// Missing paths are never bound: a missing readonly bind aborts mxc.
		}
	}
	// A configured core.hooksPath (e.g. `.githooks`) runs as the operator exactly like
	// `.git/hooks`, so a normal checkout protects it too. On Windows the lexical path goes
	// along so lowbox rejects a `.githooks` junction instead of pinning only its target.
	if (protectedPaths.length > 0) {
		const hooks = effectiveHooksPath(cwd, gitDiscoveryEnv());
		if (hooks) {
			if (_platform === "win32") protectedPaths.push(hooks.lexical);
			protectedPaths.push(hooks.canonical);
		}
	}
	return [...new Set(protectedPaths)];
}

/**
 * Files that select which repository a linked worktree belongs to: `<worktree>/.git`
 * (a `gitdir:` pointer), `<gitdir>/gitdir`, and `<gitdir>/commondir`. Rewriting any
 * of them redirects the operator's git to attacker-controlled config, so they are
 * protected alongside the control surface. Only existing regular files are returned.
 */
function worktreePointerFiles(cwd: string, gitdir: string): string[] {
	const out: string[] = [];
	for (const candidate of [join(cwd, ".git"), join(gitdir, "gitdir"), join(gitdir, "commondir")]) {
		try {
			if (statSync(candidate).isFile()) out.push(candidate);
		} catch {
			// Absent pointer: nothing to protect.
		}
	}
	return out;
}

/**
 * Pre-creates Git control surfaces that Git would honour if the sandbox planted them: an
 * empty `hooks` directory, and `config.worktree` when `extensions.worktreeConfig` is on.
 * Protection covers only existing entries, so an absent one would otherwise be writable.
 */
function ensureGitControlSurfaces(cwd: string, gitdir: string, env: NodeJS.ProcessEnv): void {
	try {
		if (!statSync(gitdir).isDirectory()) return;
	} catch {
		return;
	}
	try {
		mkdirSync(join(gitdir, "hooks"));
	} catch {
		// Exists already (or the gitdir is not ours to write): nothing to plant into.
	}
	const worktreeConfig = spawnSync(
		"git",
		["-C", cwd, "config", "--bool", "--get", "extensions.worktreeConfig"],
		{ encoding: "utf8", env },
	);
	if (worktreeConfig.status === 0 && worktreeConfig.stdout.trim() === "true") {
		try {
			writeFileSync(join(gitdir, "config.worktree"), "", { flag: "wx" });
		} catch {
			// Already present.
		}
	}
}

/** Effective `core.hooksPath` (lexical and canonical), or undefined when unset or missing. */
function effectiveHooksPath(
	cwd: string,
	env: NodeJS.ProcessEnv,
): { lexical: string; canonical: string } | undefined {
	// Let Git parse its effective config (includes, quotes, escape sequences, and
	// config.worktree overrides) and normalize the path before tools run.
	const hooksPath = spawnSync("git", ["-C", cwd, "config", "--path", "--get", "core.hooksPath"], {
		encoding: "utf8",
		env,
	});
	const configured = hooksPath.status === 0 ? hooksPath.stdout.trim() : "";
	if (!configured) return undefined;
	const lexical = isAbsolute(configured) ? configured : resolve(cwd, configured);
	try {
		return { lexical, canonical: realpathSync(lexical) };
	} catch {
		// A missing hooks path is harmless: no bind is possible yet.
		return undefined;
	}
}

/**
 * Extra writable directories a git WORKTREE needs that live OUTSIDE cwd. In a
 * normal checkout `cwd/.git` is a directory nested under cwd, already covered by
 * the cwd root. In a worktree it is instead a FILE — `gitdir: <abs path>` —
 * pointing at the main repo's `.git/worktrees/<name>`, and that gitdir's
 * `commondir` file points back at the shared `.git` (where `objects/`,
 * `packed-refs`, etc. live). Both sit outside cwd, so without granting them the
 * worktree's index.lock, loose-object writes, and ref updates all EPERM and
 * `git commit` dies at the first commit. We return BOTH the per-worktree gitdir
 * and the shared commondir.
 *
 * Resolved by spawning `git -C <cwd> rev-parse --git-dir --git-common-dir` and
 * canonicalizing both paths. Returns `undefined` when git fails or when cwd is
 * not a linked worktree (a normal checkout, or no repository at all).
 */
/**
 * Repository-selecting variables a parent git (e.g. a hook running this process)
 * exports. Inherited, they make `git -C <cwd>` describe the parent's repository
 * instead of cwd's.
 */
const GIT_REPO_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
];

function gitDiscoveryEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of GIT_REPO_ENV) delete env[key];
	return env;
}

function captureGitWorktreeMetadata(cwd: string): GitWorktreeMetadata | undefined {
	try {
		const env = gitDiscoveryEnv();
		const discovery = spawnSync("git", ["-C", cwd, "rev-parse", "--git-dir", "--git-common-dir"], {
			encoding: "utf8",
			env,
		});
		if (discovery.status !== 0) return undefined;
		const [rawGitdir, rawCommonDir] = discovery.stdout.trim().split(/\r?\n/);
		if (!rawGitdir || !rawCommonDir) return undefined;
		const gitdir = realpathSync(resolve(cwd, rawGitdir));
		const commondir = realpathSync(resolve(cwd, rawCommonDir));
		// Git itself creates linked-worktree administrative directories beneath
		// <commondir>/worktrees. A normal checkout uses the common directory itself.
		if (gitdir !== commondir && !isWithin(gitdir, join(commondir, "worktrees"))) return undefined;

		ensureGitControlSurfaces(cwd, gitdir, env);
		if (commondir !== gitdir) ensureGitControlSurfaces(cwd, commondir, env);
		const protectedPaths: string[] = [];
		for (const base of new Set([gitdir, commondir])) {
			for (const rel of GIT_CONTROL_ENTRIES) {
				try {
					protectedPaths.push(realpathSync(join(base, rel)));
				} catch {
					// A missing path cannot be a sandbox bind and remains absent.
				}
			}
		}
		const hooks = effectiveHooksPath(cwd, env);
		if (hooks) protectedPaths.push(hooks.canonical);
		if (gitdir !== commondir) protectedPaths.push(...worktreePointerFiles(cwd, gitdir));
		return {
			gitdir,
			commondir,
			protectedPaths: [...new Set(protectedPaths)],
			...(hooks ? { hooksPathLexical: hooks.lexical } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Resolve symlinks along the deepest *existing* ancestor of a path that may not
 * exist yet (a write creates it). Walks up until a component resolves, realpaths
 * that, then re-appends the not-yet-existing tail — so a symlinked directory in
 * the chain (e.g. `repo/escape -> /etc`) can't smuggle a write outside the set.
 */
function resolveThroughExisting(absPath: string): string {
	let existing = absPath;
	const tail: string[] = [];
	for (;;) {
		try {
			let out = realpathSync(existing);
			for (let i = tail.length - 1; i >= 0; i--) out = resolve(out, tail[i]);
			return out;
		} catch {
			const parent = dirname(existing);
			if (parent === existing) return absPath; // hit filesystem root, nothing resolvable
			tail.push(basename(existing));
			existing = parent;
		}
	}
}

/** True when `target` is `root` itself or nested beneath it. */
function isWithin(target: string, root: string): boolean {
	if (target === root) return true;
	const rel = relative(root, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Result of a {@link checkWritePath} validation against the writable set. */
export interface WritePathCheck {
	allowed: boolean;
	/** The target after cwd-resolution and symlink-through-existing-ancestor. */
	resolvedTarget: string;
	/** The writable roots the target was checked against. */
	writableRoots: string[];
	/**
	 * True when the target sits inside a writable root but was denied because it
	 * falls under a `.git` exec-surface carve-out (see
	 * {@link computeGitProtectedPaths}). Distinguishes the "git-protected" denial
	 * (a deliberate read-only hole in the writable cwd) from the ordinary
	 * "outside the writable set" denial, so {@link formatWriteDenied} can explain it.
	 */
	gitProtected?: boolean;
	/** True when the target falls under a deny-read path (strict profile / `denyRead`). */
	readDenied?: boolean;
}

/**
 * In-process mirror of the sandbox's deny-writes-only filesystem policy, for the
 * TS file tools (write/edit/copy) that call `fs` directly and never pass through
 * mxc's kernel guard. Pure path math — no mxc, no native binary, no platform
 * dependency — so it holds even where the sandbox can't run (the `passthrough`
 * case), and it only ever gates *write targets*: reads stay unrestricted, exactly
 * like the kernel policy. Callers enforce only when `cfg.enabled`.
 */
export function checkWritePath(
	targetPath: string,
	cwd: string,
	cfg: ResolvedSandboxConfig,
): WritePathCheck {
	const writableRoots = computeWritableRoots(cwd, cfg);
	const protectedRoots = computeGitProtectedPaths(cwd, undefined, cfg.gitWorktreeMetadata);
	const absTarget = isAbsolute(targetPath) ? targetPath : resolve(cwd, targetPath);
	const resolvedTarget = resolveThroughExisting(absTarget);
	const withinWritable = writableRoots.some((root) => isWithin(resolvedTarget, root));
	// A `.git` exec-surface path sits inside the writable cwd but is carved out
	// read-only (see computeGitProtectedPaths), so the protected check must win
	// over the writable check.
	const gitProtected = protectedRoots.some((root) => isWithin(resolvedTarget, root));
	// A deny-read path is also unwritable: mxc's deniedPaths blocks writes too, so
	// the in-process guard matches it even where an extra writable root covers it.
	const readDenied = deniedReadRootFor(absTarget, resolvedTarget, cfg) !== undefined;
	return {
		allowed: withinWritable && !gitProtected && !readDenied,
		resolvedTarget,
		writableRoots,
		gitProtected,
		...(readDenied ? { readDenied } : {}),
	};
}

/**
 * The deny-read root covering a path, checked against both the lexical target
 * and its symlink-resolved form, and against both spellings of each root.
 */
function deniedReadRootFor(
	absTarget: string,
	resolvedTarget: string,
	cfg: ResolvedSandboxConfig,
): string | undefined {
	for (const entry of cfg.denyRead ?? []) {
		const roots = [entry];
		try {
			const canonical = realpathSync(entry);
			if (canonical !== entry) roots.push(canonical);
		} catch {
			// Missing root: the lexical spelling still guards a later creation.
		}
		if (roots.some((root) => isWithin(absTarget, root) || isWithin(resolvedTarget, root))) {
			return entry;
		}
	}
	return undefined;
}

/** Result of a {@link checkReadPath} validation against the deny-read list. */
export interface ReadPathCheck {
	allowed: boolean;
	resolvedTarget: string;
	/** The configured deny-read entry that covers the target, when denied. */
	deniedRoot?: string;
}

/**
 * In-process mirror of the sandbox's deny-read carve-out for the TS file tools
 * (read, search, read_structure, find_symbol, ast_query, copy), which read with
 * `fs` directly and never pass through the OS sandbox. Symlinks are resolved
 * through the deepest existing ancestor, so a workspace link into `~/.ssh` is
 * refused like the direct path. Callers enforce only when `cfg.enabled`.
 */
export function checkReadPath(
	targetPath: string,
	cwd: string,
	cfg: ResolvedSandboxConfig,
): ReadPathCheck {
	const absTarget = isAbsolute(targetPath) ? targetPath : resolve(cwd, targetPath);
	const resolvedTarget = resolveThroughExisting(absTarget);
	const deniedRoot = deniedReadRootFor(absTarget, resolvedTarget, cfg);
	return deniedRoot === undefined
		? { allowed: true, resolvedTarget }
		: { allowed: false, resolvedTarget, deniedRoot };
}

/**
 * In-process read guard for the TS file tools. Returns the denial text, or null
 * when the read is allowed, nothing is denied, or the sandbox is disabled.
 */
export function guardReadTarget(
	toolName: string,
	targetPath: string,
	cwd: string,
	cfg: ResolvedSandboxConfig,
): string | null {
	if (!cfg.enabled || !cfg.denyRead || cfg.denyRead.length === 0) return null;
	const check = checkReadPath(targetPath, cwd, cfg);
	if (check.allowed) return null;
	return [
		`Error: ${toolName} refused — "${targetPath}" resolves to ${check.resolvedTarget}, which is under the sandbox deny-read path ${check.deniedRoot}.`,
		"",
		`The ${cfg.profile === "strict" ? "strict sandbox profile" : "sandbox.denyRead setting"} hides host credential stores from sandboxed commands and file tools. Only the operator can change this, in the boundless config or with /sandbox.`,
	].join("\n");
}

/**
 * Predicate form of {@link checkReadPath} for directory walks (search, code
 * intel): true when `absPath` must be skipped. Always false when the sandbox is
 * disabled or nothing is denied, so the walk costs nothing in the default profile.
 */
export function isReadDenied(absPath: string, cfg: ResolvedSandboxConfig | undefined): boolean {
	if (!cfg?.enabled || !cfg.denyRead || cfg.denyRead.length === 0) return false;
	return deniedReadRootFor(absPath, resolveThroughExisting(absPath), cfg) !== undefined;
}

/**
 * In-process write guard for the TS file tools, which call fs directly and so
 * never pass through the mxc kernel guard. Returns the denial text, or null
 * when the write is allowed or the sandbox is disabled.
 */
export function guardWriteTarget(
	toolName: string,
	targetPath: string,
	cwd: string,
	cfg: ResolvedSandboxConfig,
): string | null {
	if (!cfg.enabled) return null;
	const check = checkWritePath(targetPath, cwd, cfg);
	return check.allowed ? null : formatWriteDenied(toolName, targetPath, check);
}

/**
 * Rich, actionable denial message for a write blocked by {@link checkWritePath}.
 * Names the resolved target, lists the writable roots, and points at both
 * escape hatches (widen `sandbox.writablePaths`, or disable the sandbox).
 */
export function formatWriteDenied(
	toolName: string,
	targetPath: string,
	check: WritePathCheck,
): string {
	if (check.readDenied) {
		return `Error: ${toolName} refused — "${targetPath}" resolves to ${check.resolvedTarget}, which is under a sandbox deny-read path (strict profile / sandbox.denyRead); it is neither readable nor writable inside the sandbox.`;
	}
	if (check.gitProtected) {
		return [
			`Error: ${toolName} refused — "${targetPath}" resolves to ${check.resolvedTarget}, a Git exec-surface path (.git/hooks or .git/config) the sandbox keeps read-only.`,
			"",
			"These hold code Git later runs as the operator outside the sandbox (hook scripts; config directives like core.hooksPath, core.fsmonitor, core.sshCommand, aliases), so they stay read-only even though the rest of the working tree is writable. Git's normal operations only ever read them.",
			"",
			'To allow this write, set "sandbox": false in your boundless config to disable the guard entirely.',
		].join("\n");
	}
	const roots = check.writableRoots.map((r) => `  - ${r}`).join("\n");
	return [
		`Error: ${toolName} refused — "${targetPath}" resolves to ${check.resolvedTarget}, which is outside the sandbox writable set.`,
		"",
		"The filesystem sandbox is enabled (deny-writes-only); writes are confined to:",
		roots,
		"",
		'To allow this write, add the path to "sandbox.writablePaths" in your boundless config, or set "sandbox": false to disable the guard entirely.',
	].join("\n");
}
