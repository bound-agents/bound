import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkSandboxAvailable, spawnSandboxed } from "../tools/sandbox";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";

/**
 * Live mxc enforcement. Unlike `sandbox-policy.test.ts` (pure, SDK-free, runs
 * everywhere), this file imports `../tools/sandbox`, which lazy-loads
 * `@microsoft/mxc-sdk` on first call. The import itself is cheap â node-pty is
 * only touched when `checkSandboxAvailable`/`spawnSandboxed` actually run, and a
 * failed native-addon load surfaces as `{ supported: false }` rather than a
 * module-eval crash. So this file loads safely on every runner; the real
 * enforcement block below only RUNS where mxc can contain.
 */
describe("checkSandboxAvailable", () => {
	it("returns a well-formed result without throwing on any platform", async () => {
		const result = await checkSandboxAvailable();
		expect(typeof result.supported).toBe("boolean");
		if (!result.supported) expect(typeof result.reason).toBe("string");
		if (process.platform === "win32") {
			expect(result.supported).toBe(false);
			expect(result.reason).toContain("AppContainer lowbox");
		}
	});
});

/**
 * End-to-end write denial. Only runs where mxc can actually contain (a staged
 * binary + supported backend); skipped on runners without one so the suite
 * stays green cross-platform while still proving real enforcement where it can.
 * The skip gate uses a top-level await of `checkSandboxAvailable()` â the SDK is
 * lazy-loaded, so availability can only be known asynchronously.
 *
 * NOTE on cwd: the sandbox is spawned with `process.cwd()` as the working
 * directory, exactly as production does (the boundless bash tool's cwd is the
 * launch directory). mxc's backend fails to exec (exit 255, no output) when the
 * working directory differs from the spawning process's cwd, so tests must not
 * invent a fresh workdir to pass as cwd. Write targets are absolute paths
 * instead: tmpdir() (always in the writable set â allowed) and a home-dir path
 * (outside it â denied).
 */
const sandboxAvailability = await checkSandboxAvailable();
const sandboxLive = sandboxAvailability.supported;
if (!sandboxLive) {
	// Say why in CI logs: a silent skip hides a runner that can't contain at all.
	console.warn(`[sandbox.test] real enforcement skipped: ${sandboxAvailability.reason}`);
}

/**
 * Detect a NESTED runner â i.e. this test process is itself running inside a
 * filesystem sandbox (the boundless shell's own mxc sandbox). When nested, the
 * outer sandbox denies the inner mxc backend's child-spawn for any spawn that
 * carries non-empty `experimental.seatbelt` content (the identity mach-lookups
 * we always inject land there), so every live spawn exits 255 regardless of the
 * policy under test. That is a containment artifact of the test environment, not
 * a product failure: un-nested runners (CI macOS, a developer's shell) spawn
 * cleanly and exercise the real enforcement, including getpwuid resolution.
 *
 * The probe writes outside the repo and tmpdir (home dir). A non-sandboxed
 * runner succeeds; a nested one gets EPERM. We clean up on success.
 */
const nestedRunner = (() => {
	const probe = join(homedir(), `.boundless-nesting-probe-${randomBytes(4).toString("hex")}`);
	try {
		writeFileSync(probe, "probe");
		rmSync(probe, { force: true });
		return false;
	} catch (e) {
		// Only a permission error means "nested"; anything else is a test bug.
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== "EPERM" && code !== "EACCES") throw e;
		console.warn(`[sandbox.test] real enforcement skipped: nested sandbox (${code})`);
		return true;
	}
})();

describe.skipIf(!sandboxLive || nestedRunner)("spawnSandboxed (real enforcement)", () => {
	const enabled: ResolvedSandboxConfig = {
		enabled: true,
		writablePaths: [],
		network: "open",
		onUnavailable: "passthrough",
	};

	it("allows a write to a path in the writable set (tmpdir)", async () => {
		const target = join(tmpdir(), `sandbox-live-allow-${randomBytes(4).toString("hex")}.txt`);
		try {
			const proc = await spawnSandboxed(`echo hello > "${target}"`, process.cwd(), enabled);
			const code = await proc.exited;
			expect(code).toBe(0);
			expect(readFileSync(target, "utf-8").trim()).toBe("hello");
		} finally {
			rmSync(target, { force: true });
		}
	});

	it("denies a write to a path outside the writable set (home dir)", async () => {
		const target = join(homedir(), `.sandbox-live-deny-${randomBytes(4).toString("hex")}`);
		const proc = await spawnSandboxed(`echo secret > "${target}"`, process.cwd(), enabled);
		const code = await proc.exited;
		// The shell redirect fails when the open() is denied: non-zero exit.
		expect(code).not.toBe(0);
		// And nothing is written to disk.
		let created = false;
		try {
			readFileSync(target, "utf-8");
			created = true;
			rmSync(target, { force: true });
		} catch {
			created = false;
		}
		expect(created).toBe(false);
	});

	// Identity resolution: getpwuid(3) must work inside the sandbox, or `ssh`
	// (hence `git push`) aborts with "No user exists for uid N" before reading
	// its config. mxc's baseline seatbelt profile blocks the opendirectoryd Mach
	// lookups that back it; we re-allow them via IDENTITY_MACH_LOOKUPS. The
	// regression signature is precise: `whoami` prints the bare numeric uid
	// instead of the username when the lookup is denied.
	// stdout must stream back (mxc 1.1.0's Socket-wrapped pipes delivered
	// nothing under Bun), and /dev/null must be writable (1.1.0's seatbelt
	// profile denies it, which breaks `git status` and every redirect).
	it("streams stdout and allows writes to /dev/null", async () => {
		const proc = await spawnSandboxed(
			"echo out; echo discard > /dev/null && echo null-ok; git status --short >/dev/null && echo git-ok",
			process.cwd(),
			enabled,
		);
		const [out, err, code] = await Promise.all([
			proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
			proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
			proc.exited,
		]);
		// Carry stderr into the assertion so a CI failure says what was denied.
		expect({ code, err }).toEqual({ code: 0, err: "" });
		expect(out).toContain("out");
		expect(out).toContain("null-ok");
		expect(out).toContain("git-ok");
	});

	// Hostname resolution must work with network "open". mxc 1.1.0's seatbelt
	// profile blocks the mDNSResponder Mach lookup, so getaddrinfo failed while
	// connections by IP still worked; `git push` over SSH broke first.
	it("resolves hostnames when the network is open", async () => {
		const proc = await spawnSandboxed(
			`python3 -c "import socket; socket.getaddrinfo('github.com', 443); print('dns-ok')"`,
			process.cwd(),
			enabled,
		);
		const [out, err, code] = await Promise.all([
			proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
			proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
			proc.exited,
		]);
		expect({ code, err: err.trim() }).toEqual({ code: 0, err: "" });
		expect(out).toContain("dns-ok");
	});

	// `bun install` and node-gyp write to home-directory caches by default, which
	// write confinement denies. spawnSandboxed points both at tmpdir-local paths;
	// this proves the env reaches the contained shell and that the backend
	// (seatbelt on macOS, bubblewrap on Linux) lets the command write there.
	it("points the install caches under tmpdir and lets the sandbox write them", async () => {
		const keys = ["BUN_INSTALL_CACHE_DIR", "npm_config_devdir", "NPM_CONFIG_DEVDIR"] as const;
		const saved = keys.map((k) => [k, process.env[k]] as const);
		for (const k of keys) Reflect.deleteProperty(process.env, k);
		try {
			const script = [
				'for d in "$npm_config_devdir" "$BUN_INSTALL_CACHE_DIR"; do',
				'  echo "dir=$d"',
				'  mkdir -p "$d" && f="$d/.sandbox-probe-$$" && : > "$f" && rm "$f" && echo "wrote=$d" || exit 3',
				"done",
			].join("\n");
			const proc = await spawnSandboxed(script, process.cwd(), enabled);
			const [out, err, code] = await Promise.all([
				proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
				proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
				proc.exited,
			]);
			expect(code, `sandboxed cache write failed: ${err}`).toBe(0);
			const dirs = [...out.matchAll(/^dir=(.*)$/gm)].map((m) => m[1]);
			expect(dirs).toEqual([
				join(tmpdir(), "bound-node-gyp"),
				join(tmpdir(), "bound-bun-install-cache"),
			]);
			for (const d of dirs) expect(out).toContain(`wrote=${d}`);
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
		}
	});

	it("resolves the current user via getpwuid (whoami is not a bare uid)", async () => {
		const proc = await spawnSandboxed("whoami", process.cwd(), enabled);
		const [out, code] = await Promise.all([
			proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
			proc.exited,
		]);
		const who = out.trim();
		expect(code).toBe(0);
		// The bug surfaces as a purely-numeric uid; a resolved name is not.
		expect(who).not.toMatch(/^\d+$/);
		expect(who.length).toBeGreaterThan(0);
	});
});
