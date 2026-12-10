import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
	buildPolicy,
	checkReadPath,
	checkWritePath,
	computeGitProtectedPaths,
	computeWritableRoots,
	DNS_MACH_LOOKUPS,
	decideSandboxSpawn,
	dnsSocketPaths,
	formatWriteDenied,
	IDENTITY_MACH_LOOKUPS,
	nonInteractiveEnv,
	prepareConfinedInstallCaches,
	pruneSkeletonPatchedCacheEntries,
	type ResolvedSandboxConfig,
	readableRoots,
	resolveSandboxConfig,
	seatbeltMachLookups,
	TLS_TRUST_MACH_LOOKUPS,
} from "../tools/sandbox-policy";

/**
 * Cross-platform coverage for the mxc filesystem-sandbox PURE logic. Everything
 * here imports only `../tools/sandbox-policy`, which pulls in NO `@microsoft/
 * mxc-sdk` (and therefore no transitive node-pty native addon). So this file
 * loads and runs identically on every CI runner — Linux, macOS, Windows —
 * regardless of whether a sandbox binary or node-pty prebuilt is present.
 *
 * It covers the security heart of the feature: config→policy normalization, the
 * deny-writes-only policy shape, and the enabled/available/onUnavailable spawn
 * decision. Real end-to-end write-denial (which needs a live binary) lives in
 * `sandbox.test.ts`, gated to platforms where mxc can actually contain.
 */
describe("resolveSandboxConfig", () => {
	it("defaults to ON when the setting is absent (opt-out)", () => {
		expect(resolveSandboxConfig(undefined)).toMatchObject({
			enabled: true,
			writablePaths: [],
			network: "open",
			onUnavailable: "error",
		});
	});

	it("treats `true` as the same enabled default", () => {
		expect(resolveSandboxConfig(true)).toMatchObject({
			enabled: true,
			writablePaths: [],
			network: "open",
			onUnavailable: "error",
		});
	});

	it("treats `false` as fully disabled", () => {
		expect(resolveSandboxConfig(false)).toMatchObject({
			enabled: false,
			writablePaths: [],
			network: "open",
			onUnavailable: "passthrough",
		});
	});

	it("fills per-field defaults for a partial object", () => {
		expect(resolveSandboxConfig({ writablePaths: ["/opt/extra"] })).toMatchObject({
			enabled: true,
			writablePaths: ["/opt/extra"],
			network: "open",
			onUnavailable: "error",
		});
	});

	it("carries every explicit object field through", () => {
		expect(
			resolveSandboxConfig({
				enabled: true,
				writablePaths: ["/a", "/b"],
				network: "blocked",
				onUnavailable: "error",
			}),
		).toMatchObject({
			enabled: true,
			writablePaths: ["/a", "/b"],
			network: "blocked",
			onUnavailable: "error",
		});
	});

	it("honors `enabled: false` in object form", () => {
		expect(resolveSandboxConfig({ enabled: false }).enabled).toBe(false);
	});
});

describe("buildPolicy (deny-writes-only contract)", () => {
	const enabled: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	it("grants the whole tree read-only so reads are unrestricted", () => {
		const policy = buildPolicy(process.cwd(), enabled, "darwin");
		// The whole tree is granted read-only so reads stay unrestricted. The set
		// may also carry the `.git` exec-surface carve-out when cwd is a real repo
		// (see the ".git exec-surface protection" block) — assert membership of the
		// root grant rather than an exact set so this stays checkout-layout-agnostic.
		expect(policy.filesystem.readonlyPaths).toContain("/");
	});

	it("puts cwd and tmpdir in the writable set", () => {
		const policy = buildPolicy(process.cwd(), enabled);
		// realpathSync may rewrite either path (e.g. macOS /tmp symlink), so
		// assert the resolved forms are present rather than the raw inputs.
		expect(policy.filesystem.readwritePaths.length).toBeGreaterThanOrEqual(2);
		const hasCwd = policy.filesystem.readwritePaths.some(
			(p) => process.cwd().startsWith(p) || p === process.cwd(),
		);
		expect(hasCwd).toBe(true);
	});

	it("puts literal /tmp in the writable set on POSIX (README contract)", () => {
		// README: "writes are confined to the working directory and /tmp". On
		// Linux os.tmpdir() IS /tmp so the promise held incidentally; on macOS
		// os.tmpdir() is /var/folders/<user>/T, leaving the literal /tmp
		// (realpath /private/tmp) outside the writable set — shell idioms like
		// `cat > /tmp/x` died with EPERM.
		if (process.platform === "win32") return;
		const policy = buildPolicy(process.cwd(), enabled);
		expect(policy.filesystem.readwritePaths).toContain(realpathSync("/tmp"));
	});

	it("adds operator-listed extra writable paths", () => {
		const extra = join(tmpdir(), `sandbox-policy-extra-${randomBytes(4).toString("hex")}`);
		mkdirSync(extra, { recursive: true });
		try {
			const policy = buildPolicy(process.cwd(), { ...enabled, writablePaths: [extra] });
			// buildPolicy resolves through symlinks, so the stored form is the
			// realpath (e.g. macOS /var -> /private/var), not the raw input.
			expect(policy.filesystem.readwritePaths).toContain(realpathSync(extra));
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	});

	it("opens the mDNSResponder socket on macOS only when the network is open", () => {
		expect(dnsSocketPaths("darwin", "open")).toEqual(["/private/var/run/mDNSResponder"]);
		expect(dnsSocketPaths("darwin", "blocked")).toEqual([]);
		expect(dnsSocketPaths("linux", "open")).toEqual([]);
		const rw = buildPolicy(process.cwd(), enabled, "darwin").filesystem.readwritePaths;
		expect(rw).toContain("/private/var/run/mDNSResponder");
	});

	it("grants writable device nodes on macOS only", () => {
		const mac = buildPolicy(process.cwd(), enabled, "darwin").filesystem.readwritePaths;
		expect(mac).toEqual(expect.arrayContaining(["/dev/null", "/dev/zero", "/dev/fd"]));
		const linux = buildPolicy(process.cwd(), enabled, "linux").filesystem.readwritePaths;
		expect(linux).not.toContain("/dev/null");
	});

	// POSIX-only: the collision is a writable /tmp also listed as a readable root.
	it.skipIf(process.platform === "win32")(
		"keeps a writable top-level root out of the Linux read set",
		() => {
			const policy = buildPolicy(process.cwd(), { ...enabled, writablePaths: ["/tmp"] }, "linux");
			expect(policy.filesystem.readwritePaths).toContain(realpathSync("/tmp"));
			for (const rw of policy.filesystem.readwritePaths) {
				expect(policy.filesystem.readonlyPaths).not.toContain(rw);
			}
		},
	);

	it("grants read on / directly except under bubblewrap, which keeps its own /dev /proc /sys", () => {
		expect(readableRoots("darwin")).toEqual(["/"]);
		const linux = readableRoots("linux", () => ["usr", "dev", "home", "proc", "sys", "etc"]);
		expect(linux).toEqual(["/etc", "/home", "/usr"]);
	});

	it("denies both ingress fields on Linux, which bubblewrap requires", () => {
		const policy = buildPolicy(process.cwd(), enabled, "linux");
		expect(policy.network).toEqual({
			egress: { default: "allow" },
			ingress: { default: "deny", hostLoopback: "deny" },
		});
	});

	it("opens egress and host-loopback ingress when network is 'open'", () => {
		const policy = buildPolicy(process.cwd(), enabled, "darwin");
		// v1 DirectionalNetworkConfig: "open" allows all outbound (egress.default)
		// and permits inbound/host-loopback (ingress.default + hostLoopback).
		// Seatbelt rejects hostLoopback='allow' with ingress.default='deny', and an
		// omitted hostLoopback is 'deny' not an inherit, so BOTH must be 'allow'.
		expect(policy.network).toEqual({
			egress: { default: "allow" },
			ingress: { default: "allow", hostLoopback: "allow" },
		});
	});

	it("denies all network when network is 'blocked'", () => {
		const policy = buildPolicy(process.cwd(), { ...enabled, network: "blocked" });
		// Omitted egress/ingress defaults are 'deny' in v1, so the empty object is
		// a full block — matching the old `{}` flat-config semantics.
		expect(policy.network).toEqual({});
	});
});

describe("computeWritableRoots (git worktree gitdir resolution)", () => {
	const cfg: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "wt-")));
	});

	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	it("does not grant paths named by a workspace-created .git pointer without startup metadata", () => {
		const worktree = join(root, "workspace");
		const operatorSsh = join(root, "operator-home", ".ssh");
		mkdirSync(worktree, { recursive: true });
		mkdirSync(operatorSsh, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${operatorSsh}\n`);

		const roots = computeWritableRoots(worktree, cfg);
		expect(roots).toContain(realpathSync(worktree));
		expect(roots).not.toContain(realpathSync(operatorSsh));
	});

	it("preserves real linked-worktree git writes from metadata captured before tools run", () => {
		// Mirror git's linked-worktree layout. The trust boundary is the metadata
		// captured at session startup, not the workspace-controlled .git file read
		// later by an untrusted tool invocation.
		const mainGit = join(root, "repo", ".git");
		const wtGitdir = join(mainGit, "worktrees", "wt1");
		const worktree = join(root, "repo", ".worktrees", "wt1");
		mkdirSync(wtGitdir, { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitdir}\n`);
		writeFileSync(join(wtGitdir, "commondir"), "../..\n");

		const metadata = { gitdir: wtGitdir, commondir: mainGit, protectedPaths: [] };
		const roots = computeWritableRoots(worktree, { ...cfg, gitWorktreeMetadata: metadata });
		expect(roots).toContain(realpathSync(worktree));
		expect(roots).toContain(realpathSync(wtGitdir));
		expect(roots).toContain(realpathSync(mainGit));
	});

	it("resolves an absolute commondir as-is when it was captured at startup", () => {
		const mainGit = join(root, "repo", ".git");
		const wtGitdir = join(mainGit, "worktrees", "wt1");
		const worktree = join(root, "elsewhere", "wt1");
		mkdirSync(wtGitdir, { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitdir}\n`);
		writeFileSync(join(wtGitdir, "commondir"), `${mainGit}\n`);

		const metadata = { gitdir: wtGitdir, commondir: mainGit, protectedPaths: [] };
		const roots = computeWritableRoots(worktree, { ...cfg, gitWorktreeMetadata: metadata });
		expect(roots).toContain(realpathSync(wtGitdir));
		expect(roots).toContain(realpathSync(mainGit));
	});

	it("fails closed for a linked worktree when no trusted startup metadata was captured", () => {
		const wtGitdir = join(root, "bare-gitdir");
		const worktree = join(root, "wt");
		mkdirSync(wtGitdir, { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitdir}\n`);

		const roots = computeWritableRoots(worktree, cfg);
		expect(roots).not.toContain(realpathSync(wtGitdir));
	});

	it("protects linked-worktree shared config, hooks, configured hooks, and per-worktree config", () => {
		const mainGit = join(root, "repo", ".git");
		const wtGitdir = join(mainGit, "worktrees", "wt1");
		const worktree = join(root, "repo", ".worktrees", "wt1");
		const configuredHooks = join(worktree, ".hooks");
		mkdirSync(join(mainGit, "hooks"), { recursive: true });
		mkdirSync(configuredHooks, { recursive: true });
		mkdirSync(wtGitdir, { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitdir}\n`);
		writeFileSync(join(wtGitdir, "commondir"), "../..\n");
		writeFileSync(join(mainGit, "config"), "[core]\n\thooksPath = .hooks\n");
		writeFileSync(join(wtGitdir, "config.worktree"), "[core]\n\tbare = false\n");

		const metadata = {
			gitdir: wtGitdir,
			commondir: mainGit,
			protectedPaths: [
				realpathSync(join(mainGit, "config")),
				realpathSync(join(mainGit, "hooks")),
				realpathSync(configuredHooks),
				realpathSync(join(wtGitdir, "config.worktree")),
			],
		};
		const paths = computeGitProtectedPaths(worktree, "linux", metadata);
		expect(paths).toContain(realpathSync(join(mainGit, "config")));
		expect(paths).toContain(realpathSync(join(mainGit, "hooks")));
		expect(paths).toContain(realpathSync(configuredHooks));
		expect(paths).toContain(realpathSync(join(wtGitdir, "config.worktree")));
	});

	it("pins session metadata before a later .git replacement and honors quoted effective hooksPath", () => {
		const repo = join(root, "repo");
		const worktree = join(root, "linked");
		const gitHome = join(root, "git-home");
		mkdirSync(gitHome);
		const gitEnv = {
			...process.env,
			HOME: gitHome,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
		};
		for (const key of [
			"GIT_DIR",
			"GIT_WORK_TREE",
			"GIT_INDEX_FILE",
			"GIT_COMMON_DIR",
			"GIT_OBJECT_DIRECTORY",
			"GIT_NAMESPACE",
			"GIT_PREFIX",
		]) {
			delete gitEnv[key];
		}
		const runGit = (args: string[], encoding?: "utf8") =>
			execFileSync("git", args, { env: gitEnv, ...(encoding ? { encoding } : {}) });

		runGit(["init", repo]);
		runGit(["-C", repo, "config", "user.email", "test@example.invalid"]);
		runGit(["-C", repo, "config", "user.name", "Test"]);
		writeFileSync(join(repo, "tracked"), "x");
		runGit(["-C", repo, "add", "tracked"]);
		runGit(["-C", repo, "commit", "-m", "init"]);
		runGit(["-C", repo, "worktree", "add", worktree]);
		const hooks = join(worktree, ".hooks with spaces");
		mkdirSync(hooks);
		// config.worktree takes precedence here; Git (rather than a local regex)
		// must parse the quotes and resolve the relative value before session startup.
		runGit(["-C", repo, "config", "extensions.worktreeConfig", "true"]);
		writeFileSync(join(worktree, ".git"), readFileSync(join(worktree, ".git"), "utf8"));
		const gitdir = String(runGit(["-C", worktree, "rev-parse", "--git-dir"], "utf8")).trim();
		writeFileSync(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
		writeFileSync(join(gitdir, "config.worktree"), '[core]\n\thooksPath = ".hooks with spaces"\n');

		const session = resolveSandboxConfig(undefined, worktree);
		const original = session.gitWorktreeMetadata;
		if (!original) throw new Error("expected startup git worktree metadata");
		expect(original.protectedPaths).toContain(realpathSync(hooks));
		const attacker = join(root, "operator-home", ".ssh");
		mkdirSync(attacker, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${attacker}\n`);

		const roots = computeWritableRoots(worktree, session);
		expect(roots).toContain(original.gitdir);
		expect(roots).toContain(original.commondir);
		expect(roots).not.toContain(realpathSync(attacker));
		expect(computeGitProtectedPaths(worktree, undefined, original)).toContain(realpathSync(hooks));
	});

	it("leaves a normal checkout unaffected (.git is a directory, already under cwd)", () => {
		const repo = join(root, "normal");
		mkdirSync(join(repo, ".git"), { recursive: true });

		const roots = computeWritableRoots(repo, cfg);
		expect(roots).toContain(realpathSync(repo));
		// The .git dir is nested under cwd, already writable via the cwd root — it
		// must NOT be added as a separate root.
		expect(roots).not.toContain(realpathSync(join(repo, ".git")));
	});

	it("no-ops when cwd has no .git at all", () => {
		const bare = join(root, "plain");
		mkdirSync(bare, { recursive: true });

		const roots = computeWritableRoots(bare, cfg);
		// cwd + tmpdir + literal /tmp — no git-derived roots. /tmp dedupes
		// against tmpdir() where they resolve to the same directory (Linux),
		// so compute the expected set instead of hardcoding a count.
		expect(roots).toContain(realpathSync(bare));
		expect(roots).toContain(realpathSync(tmpdir()));
		const expected = new Set([realpathSync(bare), realpathSync(tmpdir())]);
		try {
			expected.add(realpathSync("/tmp"));
		} catch {
			// no /tmp on this platform
		}
		expect(roots.length).toBe(expected.size);
	});
});

describe("decideSandboxSpawn (enabled/available/onUnavailable branching)", () => {
	const base: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	it("runs unsandboxed when the sandbox is disabled, regardless of availability", () => {
		expect(decideSandboxSpawn({ ...base, enabled: false }, { supported: true })).toEqual({
			mode: "unsandboxed",
		});
	});

	it("sandboxes when enabled and the platform supports mxc", () => {
		expect(decideSandboxSpawn(base, { supported: true })).toEqual({ mode: "sandboxed" });
	});

	it("passes through with the reason when unavailable and onUnavailable='passthrough'", () => {
		expect(decideSandboxSpawn(base, { supported: false, reason: "no bubblewrap" })).toEqual({
			mode: "passthrough",
			reason: "no bubblewrap",
		});
	});

	it("errors with the reason when unavailable and onUnavailable='error'", () => {
		expect(
			decideSandboxSpawn(
				{ ...base, onUnavailable: "error" },
				{ supported: false, reason: "no bubblewrap" },
			),
		).toEqual({ mode: "error", reason: "no bubblewrap" });
	});

	it("supplies a fallback reason when availability omits one", () => {
		const decision = decideSandboxSpawn(base, { supported: false });
		expect(decision.mode).toBe("passthrough");
		if (decision.mode === "passthrough") expect(decision.reason).toBeTruthy();
	});
});

describe("checkWritePath (in-process write guard)", () => {
	const cfg: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	// A real temp dir as the cwd stand-in: realpathSync resolves it (on macOS
	// /tmp -> /private/tmp), so the test mirrors what the guard actually does.
	let repo: string;

	beforeEach(() => {
		repo = realpathSync(
			(() => {
				const d = join(tmpdir(), `writeguard-${randomBytes(4).toString("hex")}`);
				mkdirSync(d, { recursive: true });
				return d;
			})(),
		);
	});

	afterEach(() => {
		if (repo) rmSync(repo, { recursive: true, force: true });
	});

	it("allows a write inside cwd", () => {
		const check = checkWritePath("src/file.ts", repo, cfg);
		expect(check.allowed).toBe(true);
		expect(check.resolvedTarget).toBe(join(repo, "src/file.ts"));
	});

	it("allows a write to cwd itself and to a not-yet-existing nested path", () => {
		expect(checkWritePath(".", repo, cfg).allowed).toBe(true);
		expect(checkWritePath("a/b/c/deep.txt", repo, cfg).allowed).toBe(true);
	});

	it("allows a write into tmpdir (always in the writable set)", () => {
		const target = join(tmpdir(), `scratch-${randomBytes(4).toString("hex")}.txt`);
		expect(checkWritePath(target, repo, cfg).allowed).toBe(true);
	});

	it("denies a write outside cwd and tmpdir (absolute escape)", () => {
		const check = checkWritePath("/etc/passwd", repo, cfg);
		expect(check.allowed).toBe(false);
		expect(check.writableRoots).toContain(repo);
	});

	it("denies a relative path that climbs out of cwd with ..", () => {
		const check = checkWritePath("../../../etc/hosts", repo, cfg);
		expect(check.allowed).toBe(false);
	});

	it("does NOT confuse a sibling dir with a writable-root prefix-match", () => {
		// `/srv/app` is a writable root; `/srv/application` string-prefixes it but
		// is not nested. Neither lives under tmpdir, so the only thing that could
		// allow it is a naive startsWith — which isWithin must reject. (Both paths
		// are non-existent; computeWritableRoots falls back to the raw path.)
		const widened = { ...cfg, writablePaths: ["/srv/app"] };
		expect(checkWritePath("/srv/app/ok.txt", repo, widened).allowed).toBe(true);
		expect(checkWritePath("/srv/application/evil.txt", repo, widened).allowed).toBe(false);
	});

	it("honors an explicit extra writablePath (and denies without it)", () => {
		// A path outside cwd AND tmpdir, so the ONLY thing that can allow it is the
		// explicit extra. Non-existent → exercises the raw-path fallback too.
		const extra = "/srv/custom-data";
		const target = `${extra}/ok.txt`;
		expect(checkWritePath(target, repo, { ...cfg, writablePaths: [extra] }).allowed).toBe(true);
		expect(checkWritePath(target, repo, cfg).allowed).toBe(false);
	});

	// POSIX-only: creating a directory symlink on Windows needs reparse-point
	// privilege (developer mode or admin), and the resolveThroughExisting logic
	// being exercised here is platform-agnostic path math already covered on the
	// Windows lane by the integration suite. Skip the fixture, not the property.
	it.skipIf(process.platform === "win32")("resists a symlinked-directory escape inside cwd", () => {
		// repo/escape -> /etc ; a write to repo/escape/x must resolve THROUGH the
		// symlink (out of cwd) and be denied, not allowed by its cwd-prefixed name.
		const link = join(repo, "escape");
		symlinkSync("/etc", link);
		const check = checkWritePath("escape/evil.conf", repo, cfg);
		expect(check.allowed).toBe(false);
		// The symlink was followed: the target no longer sits under repo. (On macOS
		// /etc itself is a symlink to /private/etc, so don't assert a literal /etc.)
		expect(check.resolvedTarget.startsWith(repo)).toBe(false);
		expect(check.resolvedTarget).toContain("etc");
	});
});

// The `.git` exec-surface carve-out: hooks + config are kept read-only even
// though they live inside the otherwise-writable cwd. POSIX shell confinement
// consumes these paths through buildPolicy; the Windows lowbox helper enforces
// the same boundary through scoped DACLs. The in-process file tools use this
// platform-independent list directly.
describe(".git exec-surface protection", () => {
	const cfg: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	let repo: string;

	beforeEach(() => {
		repo = realpathSync(
			(() => {
				const d = join(tmpdir(), `gitguard-${randomBytes(4).toString("hex")}`);
				mkdirSync(join(d, ".git", "hooks"), { recursive: true });
				writeFileSync(join(d, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
				return d;
			})(),
		);
	});

	afterEach(() => {
		if (repo) rmSync(repo, { recursive: true, force: true });
	});

	it("denies a write to a hook script even though it is inside cwd", () => {
		const check = checkWritePath(".git/hooks/post-checkout", repo, cfg);
		expect(check.allowed).toBe(false);
		expect(check.gitProtected).toBe(true);
	});

	it("denies overwriting .git/config", () => {
		const check = checkWritePath(".git/config", repo, cfg);
		expect(check.allowed).toBe(false);
		expect(check.gitProtected).toBe(true);
	});

	it("still allows ordinary writes inside cwd and the rest of .git", () => {
		expect(checkWritePath("src/index.ts", repo, cfg).allowed).toBe(true);
		// index / refs / logs / objects must stay writable or git itself breaks.
		expect(checkWritePath(".git/index", repo, cfg).allowed).toBe(true);
		expect(checkWritePath(".git/refs/heads/main", repo, cfg).allowed).toBe(true);
	});

	it("does not over-block a sibling that string-prefixes a protected file", () => {
		// `.git/configuration` prefixes `.git/config` but is not it nor under it.
		expect(checkWritePath(".git/configuration", repo, cfg).allowed).toBe(true);
	});

	it("computeGitProtectedPaths resolves the existing hooks dir and config file", () => {
		const paths = computeGitProtectedPaths(repo, "linux");
		expect(paths).toContain(realpathSync(join(repo, ".git", "hooks")));
		expect(paths).toContain(realpathSync(join(repo, ".git", "config")));
	});

	it("protects hooks and config on Windows too", () => {
		const winProtected = computeGitProtectedPaths(repo, "win32");
		expect(winProtected).toContain(realpathSync(join(repo, ".git", "hooks")));
		expect(winProtected).toContain(realpathSync(join(repo, ".git", "config")));
	});

	it("retains the lexical hooks root for Windows when it is a reparse point", () => {
		const redirectedHooks = join(repo, "redirected-hooks");
		const hooks = join(repo, ".git", "hooks");
		mkdirSync(redirectedHooks);
		rmSync(hooks, { recursive: true, force: true });
		symlinkSync(redirectedHooks, hooks, process.platform === "win32" ? "junction" : "dir");

		const metadata = {
			gitdir: join(repo, ".git"),
			commondir: join(repo, ".git"),
			protectedPaths: [realpathSync(hooks)],
		};
		const winProtected = computeGitProtectedPaths(repo, "win32", metadata);
		expect(winProtected).toContain(hooks);
		expect(winProtected).toContain(realpathSync(hooks));
		expect(computeGitProtectedPaths(repo, "linux", metadata)).not.toContain(hooks);
	});

	it("returns [] for a non-repo cwd — nothing to protect, no broken bind", () => {
		const bare = realpathSync(
			(() => {
				const d = join(tmpdir(), `norepo-${randomBytes(4).toString("hex")}`);
				mkdirSync(d, { recursive: true });
				return d;
			})(),
		);
		try {
			expect(computeGitProtectedPaths(bare, "linux")).toEqual([]);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"buildPolicy layers the protected paths into readonlyPaths after the cwd grant (non-win32)",
		() => {
			const policy = buildPolicy(repo, cfg, "darwin");
			const ro = policy.filesystem.readonlyPaths;
			expect(ro[0]).toBe("/");
			expect(ro).toContain(realpathSync(join(repo, ".git", "hooks")));
			expect(ro).toContain(realpathSync(join(repo, ".git", "config")));
			// cwd stays in the writable set — the carve-out is a hole, not a lockout.
			expect(policy.filesystem.readwritePaths).toContain(repo);
		},
	);
});

describe("formatWriteDenied", () => {
	it("names the tool, the resolved target, the roots, and both escape hatches", () => {
		const msg = formatWriteDenied("boundless_write", "/etc/passwd", {
			allowed: false,
			resolvedTarget: "/etc/passwd",
			writableRoots: ["/repo", "/tmp"],
		});
		expect(msg).toContain("boundless_write refused");
		expect(msg).toContain("/etc/passwd");
		expect(msg).toContain("/repo");
		expect(msg).toContain("/tmp");
		expect(msg).toContain("sandbox.writablePaths");
		expect(msg).toContain('"sandbox": false');
	});

	it("explains the git exec-surface case distinctly and offers the right escape hatch", () => {
		const msg = formatWriteDenied("boundless_write", ".git/hooks/post-checkout", {
			allowed: false,
			resolvedTarget: "/repo/.git/hooks/post-checkout",
			writableRoots: ["/repo", "/tmp"],
			gitProtected: true,
		});
		expect(msg).toContain("boundless_write refused");
		expect(msg).toContain("Git exec-surface");
		expect(msg).toContain(".git/hooks");
		expect(msg).toContain(".git/config");
		// The writablePaths hatch does NOT apply here (the path IS inside cwd), so
		// only the disable-the-guard hatch is offered.
		expect(msg).toContain('"sandbox": false');
		expect(msg).not.toContain("sandbox.writablePaths");
	});
});

describe("nonInteractiveEnv (install cache confinement)", () => {
	// This suite may itself run inside a sandboxed boundless shell, where the
	// deployed confinement has ALREADY set these variables in the ambient
	// environment — which nonInteractiveEnv() faithfully spreads. Clear them
	// around each test and restore the ambient values after, so the assertions
	// exercise the function's own behavior, not the host it happens to run on.
	const CONFINED_KEYS = ["BUN_INSTALL_CACHE_DIR", "npm_config_devdir", "NPM_CONFIG_DEVDIR"];
	let ambient: Record<string, string | undefined> = {};

	beforeEach(() => {
		ambient = {};
		for (const key of CONFINED_KEYS) {
			ambient[key] = process.env[key];
			Reflect.deleteProperty(process.env, key);
		}
	});

	afterEach(() => {
		// NOT `= undefined`: assigning undefined to a process.env key coerces
		// to the string "undefined". Reflect.deleteProperty removes the key
		// without the delete operator biome's noDelete rejects.
		for (const key of CONFINED_KEYS) {
			Reflect.deleteProperty(process.env, key);
			const value = ambient[key];
			if (value !== undefined) process.env[key] = value;
		}
	});

	it("does not touch the install caches by default (unsandboxed spawns keep the warm home caches)", () => {
		const env = nonInteractiveEnv();
		expect(env.BUN_INSTALL_CACHE_DIR).toBeUndefined();
		expect(env.npm_config_devdir).toBeUndefined();
		// The non-interactive pager/prompt contract is unchanged.
		expect(env.GIT_PAGER).toBe("cat");
		expect(env.PAGER).toBe("cat");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
	});

	it("confineInstallCaches points bun's install cache at a tmpdir-local path", () => {
		const env = nonInteractiveEnv({ confineInstallCaches: true });
		expect(env.BUN_INSTALL_CACHE_DIR).toBe(join(tmpdir(), "bound-bun-install-cache"));
	});

	it("confineInstallCaches points node-gyp's header devdir at a tmpdir-local path", () => {
		const env = nonInteractiveEnv({ confineInstallCaches: true });
		expect(env.npm_config_devdir).toBe(join(tmpdir(), "bound-node-gyp"));
	});

	it("honors an operator-set BUN_INSTALL_CACHE_DIR over the confinement default", () => {
		process.env.BUN_INSTALL_CACHE_DIR = "/opt/custom-bun-cache";
		const env = nonInteractiveEnv({ confineInstallCaches: true });
		expect(env.BUN_INSTALL_CACHE_DIR).toBe("/opt/custom-bun-cache");
	});

	it("honors an operator-set node-gyp devdir in either case spelling", () => {
		process.env.npm_config_devdir = "/opt/gyp-lower";
		expect(nonInteractiveEnv({ confineInstallCaches: true }).npm_config_devdir).toBe(
			"/opt/gyp-lower",
		);
		Reflect.deleteProperty(process.env, "npm_config_devdir");
		process.env.NPM_CONFIG_DEVDIR = "/opt/gyp-upper";
		const env = nonInteractiveEnv({ confineInstallCaches: true });
		expect(env.NPM_CONFIG_DEVDIR).toBe("/opt/gyp-upper");
		expect(env.npm_config_devdir).toBeUndefined();
	});
});

describe("seatbeltMachLookups (Mach-lookup escape hatch)", () => {
	const open: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	it("pins the trustd services Security.framework trust evaluation calls", () => {
		expect([...TLS_TRUST_MACH_LOOKUPS]).toEqual(["com.apple.trustd.agent", "com.apple.trustd"]);
	});

	it("grants identity, DNS and TLS trust lookups when the network is open", () => {
		expect(seatbeltMachLookups("open")).toEqual([
			...IDENTITY_MACH_LOOKUPS,
			...DNS_MACH_LOOKUPS,
			...TLS_TRUST_MACH_LOOKUPS,
		]);
		for (const name of TLS_TRUST_MACH_LOOKUPS) {
			expect(seatbeltMachLookups("open")).toContain(name);
		}
	});

	it("grants identity lookups only when the network is blocked", () => {
		expect(seatbeltMachLookups("blocked")).toEqual([...IDENTITY_MACH_LOOKUPS]);
		for (const name of [...DNS_MACH_LOOKUPS, ...TLS_TRUST_MACH_LOOKUPS]) {
			expect(seatbeltMachLookups("blocked")).not.toContain(name);
		}
	});

	it("emits plain Apple service names with no duplicates or reserved markers", () => {
		for (const network of ["open", "blocked"] as const) {
			const names = seatbeltMachLookups(network);
			expect(new Set(names).size).toBe(names.length);
			// mxc rejects names carrying its reserved run-marker prefix; every entry
			// must be a bare reverse-DNS Apple service name.
			for (const name of names) expect(name).toMatch(/^com\.apple\.[A-Za-z0-9.]+$/);
		}
	});

	it("returns a fresh array so callers cannot mutate the shared constants", () => {
		const first = seatbeltMachLookups("open");
		first.push("com.apple.mutated");
		expect(seatbeltMachLookups("open")).not.toContain("com.apple.mutated");
	});

	it("does not change the filesystem write grant", () => {
		// TLS trust is a Mach lookup only: the writable set for an open network is
		// the blocked-network set plus the mDNSResponder socket, nothing else.
		const openRw = buildPolicy(process.cwd(), open, "darwin").filesystem.readwritePaths;
		const blockedRw = buildPolicy(process.cwd(), { ...open, network: "blocked" }, "darwin")
			.filesystem.readwritePaths;
		expect(openRw.filter((p) => !blockedRw.includes(p))).toEqual(dnsSocketPaths("darwin", "open"));
		for (const p of openRw) expect(p).not.toMatch(/trustd|Keychains|\/var\/db\/mds/);
	});
});

describe("pruneSkeletonPatchedCacheEntries (#447)", () => {
	let cache: string;

	beforeEach(() => {
		cache = mkdtempSync(join(tmpdir(), "bun-cache-skeleton-"));
	});

	afterEach(() => {
		rmSync(cache, { recursive: true, force: true });
	});

	const populated = (path: string): void => {
		mkdirSync(join(path, "src"), { recursive: true });
		writeFileSync(join(path, "package.json"), "{}");
	};

	it("removes zero-file patched skeletons, top-level and scoped, and keeps everything else", () => {
		const skeleton = join(cache, "tree-sitter-swift@0.7.1@@@1_patch_hash=c9532b391eb09a9f");
		mkdirSync(join(skeleton, "src", "tree_sitter"), { recursive: true });
		mkdirSync(join(skeleton, "bindings", "node"), { recursive: true });
		const scopedSkeleton = join(
			cache,
			"@microsoft",
			"mxc-sdk@1.1.0@@@1_patch_hash=d20cd4f2bdf9bc24",
		);
		mkdirSync(join(scopedSkeleton, "dist", "v1"), { recursive: true });
		const goodPatched = join(cache, "tree-sitter-swift@0.7.1@@@1_patch_hash=8daf93c3ddbde751");
		populated(goodPatched);
		// A single file anywhere below means the entry is not a skeleton.
		const deepFile = join(cache, "tree-sitter-kotlin@0.3.8@@@1_patch_hash=687d799ee25bff44");
		mkdirSync(join(deepFile, "a", "b"), { recursive: true });
		writeFileSync(join(deepFile, "a", "b", "grammar.js"), "");
		// Unpatched empty dirs are not ours to judge.
		const unpatchedEmpty = join(cache, "@microsoft", "mxc-sdk");
		mkdirSync(unpatchedEmpty, { recursive: true });
		const unpatched = join(cache, "@microsoft", "mxc-sdk@1.1.0@@@1");
		populated(unpatched);

		const removed = pruneSkeletonPatchedCacheEntries(cache, 0).sort();

		expect(removed).toEqual([scopedSkeleton, skeleton].sort());
		expect(existsSync(skeleton)).toBe(false);
		expect(existsSync(scopedSkeleton)).toBe(false);
		for (const kept of [goodPatched, deepFile, unpatchedEmpty, unpatched]) {
			expect(existsSync(kept)).toBe(true);
		}
		// Idempotent.
		expect(pruneSkeletonPatchedCacheEntries(cache, 0)).toEqual([]);
	});

	it("skips a fresh skeleton a concurrent install may still be populating", () => {
		const fresh = join(cache, "tree-sitter-kotlin@0.3.8@@@1_patch_hash=61e3b9a7ac6e14ba");
		mkdirSync(join(fresh, "src"), { recursive: true });
		expect(pruneSkeletonPatchedCacheEntries(cache)).toEqual([]);
		expect(existsSync(fresh)).toBe(true);
		// Eleven minutes later it is a stale skeleton and goes.
		expect(pruneSkeletonPatchedCacheEntries(cache, 10 * 60_000, Date.now() + 11 * 60_000)).toEqual([
			fresh,
		]);
		expect(existsSync(fresh)).toBe(false);
	});

	it("tolerates a missing cache directory", () => {
		expect(pruneSkeletonPatchedCacheEntries(join(cache, "absent"), 0)).toEqual([]);
	});

	it("prepareConfinedInstallCaches leaves an operator-chosen cache untouched", () => {
		const skeleton = join(cache, "just-bash@2.14.4@@@1_patch_hash=bb3d460913d6428c");
		mkdirSync(join(skeleton, "dist"), { recursive: true });
		expect(prepareConfinedInstallCaches({ BUN_INSTALL_CACHE_DIR: cache })).toEqual([]);
		expect(prepareConfinedInstallCaches({})).toEqual([]);
		expect(existsSync(skeleton)).toBe(true);
	});
});

it("treats a dot-dot-prefixed filename as a child of its configured sandbox root", () => {
	const cwd = tmpdir();
	const root = join(cwd, "denied-fixture");
	const target = join(root, "..notes");
	const cfg: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		denyRead: [root],
		network: "blocked",
		onUnavailable: "error",
	};
	expect(checkReadPath(target, cwd, cfg).allowed).toBe(false);
	expect(checkWritePath(target, cwd, cfg).allowed).toBe(false);
});

// #544: seatbelt enforces readonlyPaths nested inside a readwrite grant (mxc
// emits an explicit deny-write per readonly path, shallow-to-deep), so the macOS
// shell receives the same control-surface carve-out as bubblewrap — including a
// linked worktree's common git dir, which sits under a writable commondir root.
describe("buildPolicy .git carve-out on darwin (#544)", () => {
	const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	let base: string;

	beforeEach(() => {
		// Long-path canonical form: on Windows, tmpdir() can be an 8.3 short name
		// (RUNNER~1) that JS realpathSync keeps, while git reports and the policy
		// carries the long name (runneradmin).
		base = realpathSync.native(mkdtempSync(join(tmpdir(), "carveout-policy-")));
	});

	afterEach(() => {
		rmSync(base, { recursive: true, force: true });
	});

	function isUnder(path: string, roots: string[]): boolean {
		return roots.some(
			(r) => path === r || path.startsWith(`${r}/`) || path.startsWith(`${r}${sep}`),
		);
	}

	it("nests the linked worktree's common config and hooks under a writable root as read-only", () => {
		const repo = join(base, "repo");
		const worktree = join(base, "wt");
		const run = (args: string[]) => execFileSync("git", args, { env: gitEnv });
		run(["init", "-q", repo]);
		run([
			"-C",
			repo,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@e",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"x",
		]);
		run(["-C", repo, "worktree", "add", "-q", "-b", "wt", worktree]);
		const common = realpathSync.native(join(repo, ".git"));

		const cfg = resolveSandboxConfig(undefined, worktree);
		const { readonlyPaths, readwritePaths } = buildPolicy(worktree, cfg, "darwin").filesystem;
		for (const surface of [join(common, "config"), join(common, "hooks")]) {
			expect(readonlyPaths).toContain(surface);
			// Deeper than a writable grant: the deny-write must subtract from it.
			expect(isUnder(surface, readwritePaths)).toBe(true);
			expect(readwritePaths).not.toContain(surface);
		}
	});
});
